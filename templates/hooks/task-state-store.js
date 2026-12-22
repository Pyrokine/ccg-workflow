'use strict';

const {
  validateRuntimePath,
  readFileBounded,
  fsyncDirectory,
  readPendingTransaction,
  validateTaskTransaction,
  atomicWriteJson,
  getBindingPath,
  isValidTaskId,
  atomicWriteFile,
  TRANSACTION_FILE_LIMIT,
  TASK_FILE_LIMIT,
} = require('./task-utils.js');
const { fail, TaskStateError } = require('./task-state-core.js');
const path = require('path');
const fs = require('fs');
const { randomUUID } = require('crypto');

const LOCK_TIMEOUT_MS = 500;
const LIVE_OWNER_TIMEOUT_MS = 2000;
const GUARD_QUEUE_TIMEOUT_MS = 4000;
const LOCK_STALE_MS = 30000;
const LOCK_RETRY_MS = 25;
const heldStateLocks = new Set();

function waitForLock(lockPath, deadline) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    fail('LOCK_TIMEOUT', `Task state is locked: ${lockPath}`, null, 3);
  }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(remaining, LOCK_RETRY_MS));
}

function assertRuntimePath(projectRoot, relativePath, options) {
  const result = validateRuntimePath(projectRoot, relativePath, options);
  if (!result.ok) {
    fail('PATH_INVALID', result.message, null, 3);
  }
  return result;
}

function ensureRuntimeDirectory(projectRoot, relativePath) {
  const before = assertRuntimePath(projectRoot, `${relativePath}/.probe`, { allowMissing: true });
  const directory = path.dirname(before.path);
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  } catch (error) {
    fail(
      'IO_ERROR',
      `Cannot create runtime directory ${relativePath}: ${error instanceof Error ? error.message : String(error)}`,
      null,
      3
    );
  }
  const after = assertRuntimePath(projectRoot, relativePath, { kind: 'directory' });
  return after.path;
}

function processExists(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === 'EPERM');
  }
}

function readLockOwner(lockPath) {
  const source = readFileBounded(lockPath, 4096);
  if (!source.ok || source.truncated) {
    return null;
  }
  try {
    const value = JSON.parse(source.content);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

function removeStaleLock(lockPath) {
  try {
    const stat = fs.lstatSync(lockPath);
    if (!stat.isFile() || stat.isSymbolicLink() || Date.now() - stat.mtimeMs < LOCK_STALE_MS) {
      return false;
    }
    const owner = readLockOwner(lockPath);
    if (owner && processExists(owner.pid)) {
      return false;
    }
    const nonce = owner && owner.nonce;
    const current = readLockOwner(lockPath);
    if ((current && current.nonce) !== nonce) {
      return false;
    }
    fs.unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

function removeGuardOwner(guardPath, nonce) {
  try {
    fs.unlinkSync(path.join(guardPath, `${nonce}.json`));
  } catch (error) {
    if (!error || error.code !== 'ENOENT') {
      throw error;
    }
  }
  try {
    fs.rmdirSync(guardPath);
    return true;
  } catch (error) {
    if (!error || !['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) {
      throw error;
    }
    return false;
  }
}

function removeStaleGuard(guardPath) {
  try {
    const stat = fs.lstatSync(guardPath);
    if (!stat.isDirectory() || stat.isSymbolicLink() || Date.now() - stat.mtimeMs < LOCK_STALE_MS) {
      return false;
    }
    const entries = fs.readdirSync(guardPath);
    if (entries.length === 0) {
      fs.rmdirSync(guardPath);
      return true;
    }
    if (entries.length !== 1 || !/^[a-f0-9-]{36}\.json$/.test(entries[0])) {
      return false;
    }
    const owner = readLockOwner(path.join(guardPath, entries[0]));
    if (!owner || entries[0] !== `${owner.nonce}.json` || processExists(owner.pid)) {
      return false;
    }
    return removeGuardOwner(guardPath, owner.nonce);
  } catch (error) {
    if (!error || !['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) {
      fail('IO_ERROR', `Cannot reclaim task state guard: ${guardPath}`, null, 3);
    }
    return false;
  }
}

function acquireStateGuard(projectRoot, ccgDir) {
  let observedOwner = null;
  const guardPath = assertRuntimePath(projectRoot, '.ccg/state.guard', {
    allowMissing: true,
    kind: 'directory',
  }).path;
  const nonce = randomUUID();
  const stagedPath = path.join(ccgDir, `.state-guard-${nonce}`);
  fs.mkdirSync(stagedPath, { mode: 0o700 });
  let published = false;
  let acquired = false;
  try {
    atomicWriteJson(path.join(stagedPath, `${nonce}.json`), {
      pid: process.pid,
      nonce,
      createdAt: new Date().toISOString(),
    });
    const start = Date.now();
    let deadline = start + LOCK_TIMEOUT_MS;
    for (;;) {
      try {
        // Publish an already populated directory so stale cleanup cannot remove a new owner.
        fs.renameSync(stagedPath, guardPath);
      } catch (error) {
        const occupied =
          error &&
          (['EEXIST', 'ENOTEMPTY'].includes(error.code) ||
            (['EPERM', 'EACCES'].includes(error.code) && fs.existsSync(guardPath)));
        if (!occupied) {
          fail('IO_ERROR', `Cannot acquire task state guard: ${guardPath}`, null, 3);
        }
        if (!removeStaleGuard(guardPath)) {
          try {
            const owners = fs.readdirSync(guardPath);
            if (owners.length === 1 && /^[a-f0-9-]{36}\.json$/.test(owners[0]) && owners[0] !== observedOwner) {
              const owner = readLockOwner(path.join(guardPath, owners[0]));
              if (owner && owners[0] === `${owner.nonce}.json` && processExists(owner.pid)) {
                deadline = Math.min(start + GUARD_QUEUE_TIMEOUT_MS, Date.now() + LIVE_OWNER_TIMEOUT_MS);
                observedOwner = owners[0];
              }
            }
          } catch (ownerError) {
            if (ownerError.code !== 'ENOENT') {
              fail('IO_ERROR', `Cannot inspect task state guard: ${guardPath}`, null, 3);
            }
          }
          waitForLock(guardPath, deadline);
        }
        continue;
      }
      published = true;
      fsyncDirectory(ccgDir);
      acquired = true;
      return { guardPath, nonce };
    }
  } finally {
    if (!acquired) {
      removeGuardOwner(published ? guardPath : stagedPath, nonce);
    }
  }
}

function acquireLock(projectRoot) {
  const ccgDir = ensureRuntimeDirectory(projectRoot, '.ccg');
  const lockPath = assertRuntimePath(projectRoot, '.ccg/state.lock', { allowMissing: true, kind: 'file' }).path;
  const guard = acquireStateGuard(projectRoot, ccgDir);
  try {
    return acquireStateLock(lockPath, ccgDir, Date.now() + LOCK_TIMEOUT_MS, guard);
  } catch (error) {
    removeGuardOwner(guard.guardPath, guard.nonce);
    throw error;
  }
}

function acquireStateLock(lockPath, ccgDir, deadline, guard) {
  for (;;) {
    const nonce = randomUUID();
    let fd;
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeFileSync(
        fd,
        `${JSON.stringify({ pid: process.pid, nonce, createdAt: new Date().toISOString() })}\n`,
        'utf-8'
      );
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fsyncDirectory(ccgDir);
      return { lockPath, nonce, guard };
    } catch (error) {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // The lock acquisition error remains authoritative.
        }
      }
      if (!error || error.code !== 'EEXIST') {
        fail('IO_ERROR', `Cannot create task state lock: ${lockPath}`, null, 3);
      }
      if (!removeStaleLock(lockPath)) {
        waitForLock(lockPath, deadline);
      }
    }
  }
}

function releaseLock(lock) {
  try {
    const owner = readLockOwner(lock.lockPath);
    if (owner && owner.nonce === lock.nonce) {
      fs.unlinkSync(lock.lockPath);
      fsyncDirectory(path.dirname(lock.lockPath));
    }
  } finally {
    removeGuardOwner(lock.guard.guardPath, lock.guard.nonce);
    fsyncDirectory(path.dirname(lock.lockPath));
  }
}

function withStateRead(projectRoot, callback) {
  return heldStateLocks.has(path.resolve(projectRoot))
    ? callback(true)
    : withStateLock(projectRoot, () => callback(false), { allowPendingTransaction: true });
}

function withStateLock(projectRoot, callback, options) {
  const lock = acquireLock(projectRoot);
  const root = path.resolve(projectRoot);
  heldStateLocks.add(root);
  try {
    const pending = readPendingTransaction(projectRoot);
    if (!pending.ok) {
      fail(pending.code, pending.message, null, 3);
    }
    if (pending.exists && !(options && options.allowPendingTransaction)) {
      fail('RECOVERY_REQUIRED', 'An incomplete task transaction must be recovered before another mutation');
    }
    return callback(pending);
  } finally {
    heldStateLocks.delete(root);
    releaseLock(lock);
  }
}

function writeState(projectRoot, state) {
  try {
    const statePath = assertRuntimePath(projectRoot, '.ccg/state.json', { allowMissing: true, kind: 'file' }).path;
    atomicWriteJson(statePath, state);
  } catch (error) {
    fail('IO_ERROR', `Cannot write state.json: ${error instanceof Error ? error.message : String(error)}`, null, 3);
  }
}

function bindingForWrite(binding) {
  const result = { ...binding };
  delete result.path;
  delete result.sessionKey;
  return result;
}

function writeBinding(projectRoot, sessionKey, binding) {
  const bindingPath = getBindingPath(projectRoot, sessionKey);
  if (!bindingPath) {
    fail('SESSION_KEY_INVALID', 'Cannot write an invalid session binding');
  }
  try {
    assertRuntimePath(projectRoot, `.ccg/sessions/${sessionKey}.json`, { allowMissing: true, kind: 'file' });
    atomicWriteJson(bindingPath, bindingForWrite(binding));
  } catch (error) {
    fail(
      'IO_ERROR',
      `Cannot write session binding: ${error instanceof Error ? error.message : String(error)}`,
      null,
      3
    );
  }
}

function taskForWrite(task) {
  const result = { ...task };
  delete result.dir;
  if (Buffer.byteLength(jsonContent(result), 'utf-8') > TASK_FILE_LIMIT) {
    fail(
      'TASK_TOO_LARGE',
      `Task metadata exceeds ${TASK_FILE_LIMIT} bytes; preserve detailed history as task artifacts`
    );
  }
  return result;
}

function writeTask(projectRoot, task) {
  if (!isValidTaskId(task.id)) {
    fail('TASK_INVALID', `Invalid task id: ${task.id}`);
  }
  const taskPath = assertRuntimePath(projectRoot, `.ccg/tasks/${task.id}/task.json`, {
    allowMissing: true,
    kind: 'file',
  }).path;
  try {
    atomicWriteJson(taskPath, taskForWrite(task));
  } catch (error) {
    fail(
      'IO_ERROR',
      `Cannot write task ${task.id}: ${error instanceof Error ? error.message : String(error)}`,
      null,
      3
    );
  }
}

function transactionWrite(projectRoot, targetPath, content) {
  const relativePath = path.relative(projectRoot, targetPath).replace(/\\/g, '/');
  assertRuntimePath(projectRoot, relativePath, { allowMissing: true, kind: 'file' });
  return { path: relativePath, content };
}

function jsonContent(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function applyTaskTransaction(projectRoot, pending) {
  const transaction = pending.transaction;
  try {
    for (const write of transaction.writes) {
      const location = assertRuntimePath(projectRoot, write.path, { allowMissing: true, kind: 'file' });
      atomicWriteFile(location.path, write.content);
    }
    fs.unlinkSync(pending.path);
    fsyncDirectory(path.dirname(pending.path));
  } catch (error) {
    if (error instanceof TaskStateError) {
      throw error;
    }
    fail(
      'IO_ERROR',
      `Cannot complete ${transaction.operation} transaction: ${error instanceof Error ? error.message : String(error)}`,
      null,
      3
    );
  }
}

function runTaskTransaction(projectRoot, operation, taskId, writes, options) {
  const preparedWrites = writes.map((write) => transactionWrite(projectRoot, write.path, write.content));
  const transaction = {
    schemaVersion: 1,
    transactionId: randomUUID(),
    operation,
    taskId,
    ...(options && options.sessionKey ? { sessionKey: options.sessionKey } : {}),
    ...(options && options.workId ? { workId: options.workId } : {}),
    createdAt: new Date().toISOString(),
    writes: preparedWrites.map(({ path: relativePath, content }) => ({ path: relativePath, content })),
  };
  const serialized = jsonContent(transaction);
  if (Buffer.byteLength(serialized, 'utf-8') > TRANSACTION_FILE_LIMIT) {
    fail('TRANSACTION_TOO_LARGE', `Task transaction exceeds ${TRANSACTION_FILE_LIMIT} bytes`);
  }
  const validated = validateTaskTransaction(projectRoot, transaction);
  if (!validated.ok) {
    fail(validated.code, validated.message, null, 3);
  }
  const markerPath = assertRuntimePath(projectRoot, '.ccg/transaction.json', {
    allowMissing: true,
    kind: 'file',
  }).path;
  try {
    atomicWriteFile(markerPath, serialized);
  } catch (error) {
    fail(
      'IO_ERROR',
      `Cannot create task transaction: ${error instanceof Error ? error.message : String(error)}`,
      null,
      3
    );
  }
  applyTaskTransaction(projectRoot, readWrittenTransaction(projectRoot, transaction));
}

function readWrittenTransaction(projectRoot, transaction) {
  const pending = readPendingTransaction(projectRoot);
  if (!pending.ok || !pending.exists) {
    fail(pending.code || 'TRANSACTION_INVALID', pending.message || 'Task transaction was not persisted', null, 3);
  }
  if (pending.transaction.transactionId !== transaction.transactionId) {
    fail('TRANSACTION_CONFLICT', 'Task transaction identity changed before commit', null, 3);
  }
  return pending;
}

module.exports = {
  assertRuntimePath,
  ensureRuntimeDirectory,
  withStateLock,
  withStateRead,
  writeState,
  bindingForWrite,
  writeBinding,
  taskForWrite,
  writeTask,
  jsonContent,
  applyTaskTransaction,
  runTaskTransaction,
};
