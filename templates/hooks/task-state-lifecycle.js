'use strict';

const {
  requireExpected,
  requireString,
  VALID_START_MODES,
  fail,
  validateTaskInput,
  validateTextContent,
  validateRequirementsContent,
  ARTIFACT_LIMIT,
} = require('./task-state-core.js');
const {
  withStateLock,
  jsonContent,
  taskForWrite,
  bindingForWrite,
  runTaskTransaction,
  writeBinding,
  assertRuntimePath,
} = require('./task-state-store.js');
const {
  ensureTaskRuntimeIgnored,
  generatedProgress,
  makeState,
  makeBinding,
  readCurrentStateAndBinding,
  assertExpectedState,
  assertExpectedBinding,
  assertTaskReadable,
  assertOpenTask,
  assertTaskRevision,
  assertTaskAvailableForSession,
  currentClaims,
  claimOwnersForSession,
  assertActiveMutation,
  findReturnTarget,
  bumpTask,
  assertStateReadable,
  assertTaskSources,
  withTaskSources,
} = require('./task-state-model.js');
const path = require('path');
const {
  getTaskPath,
  getStatePath,
  getBindingPath,
  isValidTaskId,
  readTask,
  inspectReturnChain,
  readState,
  readBinding,
  listTasks,
  getGitInfo,
  TASK_SCHEMA_VERSION,
  listTaskWorks,
  workHoldsClaim,
  validateTaskContext,
} = require('./task-utils.js');
const { assertWorkMutation, bumpWork, workWrite, inputBasis } = require('./task-state-work.js');
const { verifyTaskAcceptance } = require('./project-context.js');
const { readTaskContextSources, initializeDocumentUpdates, verifyDocumentUpdates } = require('./task-utils.js');

function operationStart(projectRoot, sessionKey, request) {
  const expected = requireExpected(request, false);
  const mode = requireString(request, 'mode', 16);
  if (!VALID_START_MODES.has(mode)) {
    fail('INVALID_REQUEST', 'mode must be activate, interrupt, replace, or inactive');
  }
  const taskInput = validateTaskInput(request.task);
  const requirements = validateRequirementsContent(request.requirements, 'requirements');
  const sources = readTaskContextSources(projectRoot, { ...taskInput, specRefs: [] });
  return withStateLock(projectRoot, () => {
    ensureTaskRuntimeIgnored(projectRoot);
    const { stateResult, bindingResult } = readStartState(projectRoot, sessionKey, expected);
    const activeTask = readStartActiveTask(projectRoot, bindingResult.binding, mode);
    const task = createTask(projectRoot, taskInput, mode, activeTask);
    assertTaskSources(projectRoot, task, sources);
    if (task.documentUpdates !== undefined) {
      task.documentUpdates = initializeDocumentUpdates(projectRoot, task.documentUpdates);
    }
    const progress =
      validateTextContent(request.progress, 'progress', ARTIFACT_LIMIT, false) ||
      generatedProgress(task, 'Task created');
    const state = makeState(stateResult.state);
    const binding = mode === 'inactive' ? bindingResult.binding : makeBinding(state, bindingResult.binding, task.id);
    const taskDir = path.join(projectRoot, '.ccg', 'tasks', task.id);
    validateTaskContext(
      projectRoot,
      task,
      requirements,
      {
        stateRevision: state.revision,
        bindingRevision: binding?.revision,
      },
      sources
    );
    const writes = [
      { path: path.join(taskDir, 'requirements.md'), content: requirements },
      { path: path.join(taskDir, 'progress.md'), content: progress },
      { path: getTaskPath(projectRoot, task.id), content: jsonContent(taskForWrite(task)) },
      { path: getStatePath(projectRoot), content: jsonContent(state) },
    ];
    if (mode !== 'inactive') {
      writes.push({ path: getBindingPath(projectRoot, sessionKey), content: jsonContent(bindingForWrite(binding)) });
    }
    runTaskTransaction(projectRoot, 'start', task.id, writes, { sessionKey });
    return { state, binding, task, effectiveStatus: mode === 'inactive' ? 'suspended' : 'in_progress' };
  });
}

function operationActivate(projectRoot, sessionKey, request) {
  const expected = requireExpected(request, true);
  const taskId = requireString(request, 'taskId', 80);
  if (!isValidTaskId(taskId)) {
    fail('INVALID_REQUEST', 'taskId is invalid');
  }
  return withStateLock(projectRoot, () => {
    const { stateResult, bindingResult } = readCurrentStateAndBinding(projectRoot, sessionKey);
    assertExpectedState(stateResult, expected);
    assertExpectedBinding(bindingResult, expected, stateResult.state);
    const task = assertTaskReadable(readTask(projectRoot, taskId));
    assertOpenTask(task);
    assertTaskRevision(task, expected.taskRevision);
    const chain = inspectReturnChain(projectRoot, task.returnToTaskId);
    if (!chain.ok) {
      fail(chain.code, chain.message);
    }
    assertTaskAvailableForSession(projectRoot, stateResult.state, sessionKey, task);
    if (bindingResult.binding.activeTaskId === taskId) {
      return { state: stateResult.state, binding: bindingResult.binding, task, changed: false };
    }
    const binding = makeBinding(stateResult.state, bindingResult.binding, taskId);
    writeBinding(projectRoot, sessionKey, binding);
    return { state: stateResult.state, binding, task, changed: true, effectiveStatus: 'in_progress' };
  });
}

function operationTakeover(projectRoot, sessionKey, request) {
  const expected = requireExpected(request, true);
  const taskId = requireString(request, 'taskId', 80);
  if (!isValidTaskId(taskId)) {
    fail('INVALID_REQUEST', 'taskId is invalid');
  }
  return withStateLock(projectRoot, () => {
    const { stateResult, bindingResult } = readCurrentStateAndBinding(projectRoot, sessionKey);
    assertExpectedState(stateResult, expected);
    assertExpectedBinding(bindingResult, expected, stateResult.state);
    const task = assertTaskReadable(readTask(projectRoot, taskId));
    assertOpenTask(task);
    assertTaskRevision(task, expected.taskRevision);
    const chain = inspectReturnChain(projectRoot, task.returnToTaskId);
    if (!chain.ok) {
      fail(chain.code, chain.message);
    }

    const { bindings, claims } = currentClaims(projectRoot, stateResult.state);
    const ownerKeys = claimOwnersForSession(projectRoot, task, claims, sessionKey);
    const works = assertStateReadable(listTaskWorks(projectRoot, task.id)).works;
    if (works.some((work) => workHoldsClaim(work) && !work.runs.at(-1).stopConfirmation)) {
      fail('WORK_STOP_UNCONFIRMED', 'Confirm actual stopped writes before taking over this task');
    }
    const writes = [];
    for (const ownerKey of ownerKeys) {
      const owner = bindings.find((binding) => binding.sessionKey === ownerKey);
      if (!owner) {
        continue;
      }
      const preserveIndependent = works.length > 0 || (owner.workClaims || []).length > 0;
      const released = makeBinding(
        stateResult.state,
        owner,
        preserveIndependent && owner.activeTaskId !== taskId ? owner.activeTaskId : null
      );
      released.workClaims = (released.workClaims || []).filter((ref) => ref.taskId !== taskId);
      released.returnExclusions = [...new Set([...(released.returnExclusions || []), taskId])];
      writes.push({ path: getBindingPath(projectRoot, ownerKey), content: jsonContent(bindingForWrite(released)) });
    }
    const binding =
      bindingResult.binding.activeTaskId === taskId && works.length === 0
        ? bindingResult.binding
        : makeBinding(stateResult.state, bindingResult.binding, taskId);
    if (works.length > 0) {
      binding.workClaims = [
        ...(binding.workClaims || []).filter((ref) => ref.taskId !== taskId),
        ...works.map((work) => ({ taskId: work.taskId, workId: work.id })),
      ];
      binding.returnExclusions = (binding.returnExclusions || []).filter((id) => id !== taskId);
      binding.returnOverrides = {
        ...(binding.returnOverrides || {}),
        [taskId]: bindingResult.binding.activeTaskId === taskId ? null : bindingResult.binding.activeTaskId,
      };
      for (const currentWork of works) {
        const work = bumpWork(currentWork);
        work.ownerSessionKey = sessionKey;
        work.claimSessionKey = sessionKey;
        work.handoffRef = request.reference || `takeover:${taskId}@${task.revision}`;
        writes.push(workWrite(projectRoot, work));
      }
    }
    if (binding !== bindingResult.binding) {
      writes.push({ path: getBindingPath(projectRoot, sessionKey), content: jsonContent(bindingForWrite(binding)) });
    }
    if (writes.length === 0) {
      return { state: stateResult.state, binding, task, changed: false, transferredBindings: 0 };
    }
    runTaskTransaction(projectRoot, 'takeover', task.id, writes, { sessionKey });
    return {
      state: stateResult.state,
      binding,
      task,
      changed: true,
      transferredBindings: ownerKeys.size,
      effectiveStatus: 'in_progress',
    };
  });
}

function operationFinish(projectRoot, sessionKey, request) {
  const status = requireString(request, 'status', 16);
  if (status !== 'completed' && status !== 'cancelled') {
    fail('INVALID_REQUEST', 'status must be completed or cancelled');
  }
  const progress = validateTextContent(request.progress, 'progress', ARTIFACT_LIMIT, false);
  const restorePreviousTask = request.restorePreviousTask === undefined ? true : request.restorePreviousTask;
  if (typeof restorePreviousTask !== 'boolean') {
    fail('INVALID_REQUEST', 'restorePreviousTask must be a boolean');
  }
  const readContext = () => {
    const { state, binding, task } = request.target
      ? assertWorkMutation(projectRoot, sessionKey, request, true)
      : assertActiveMutation(projectRoot, sessionKey, request);
    const works = assertStateReadable(listTaskWorks(projectRoot, task.id)).works;
    if (works.some(workHoldsClaim)) {
      fail('WORK_STILL_ACTIVE', 'Finish background work and confirm all writes have stopped before finishing the task');
    }
    if (
      status === 'completed' &&
      works.some((work) => work.required !== false && (work.status !== 'completed' || work.adoption !== 'accepted'))
    ) {
      fail('WORK_RESULT_PENDING', 'Accept all required background results before completing the task');
    }
    return { state, binding, task, works };
  };
  const selectTask = ({ task, works }) => (status === 'completed' && (works.length || task.contract) ? task : null);
  return withTaskSources(projectRoot, readContext, selectTask, ({ state, binding, task, works }, sources) => {
    const basis = sources ? inputBasis(projectRoot, task, sources) : null;
    if (status === 'completed' && works.length > 0) {
      if (works.some((work) => work.required !== false && work.resultInputBasis !== basis)) {
        fail('WORK_RESULT_STALE', 'Recheck required results against the current task contract and linked inputs');
      }
    }
    if (task.gate !== null) {
      fail('GATE_OPEN', `Task gate is still open: ${task.gate}`);
    }
    if (task.specEvolution === 'pending') {
      fail('SPEC_EVOLUTION_PENDING', 'Record the spec evolution result before finishing');
    }
    const changesFocus = binding.activeTaskId === task.id;
    const returnTaskId = Object.prototype.hasOwnProperty.call(binding.returnOverrides || {}, task.id)
      ? binding.returnOverrides[task.id]
      : task.returnToTaskId;
    const returnTask = changesFocus ? findReturnTarget(projectRoot, returnTaskId, binding.returnExclusions) : null;
    const resumedTask = changesFocus && restorePreviousTask ? returnTask : null;
    if (resumedTask) {
      assertTaskAvailableForSession(projectRoot, state, sessionKey, resumedTask);
    }
    const now = new Date().toISOString();
    const documentChecks =
      status === 'completed' ? verifyDocumentUpdates(projectRoot, task, request.documentEvidence) : null;
    if (status === 'completed' && task.decisionSync) {
      fail(
        'USER_DECISION_REQUIRES_SYNC',
        'Synchronize the saved user answer into the current requirements before completing'
      );
    }
    const acceptanceChecks =
      status === 'completed' && task.contract
        ? verifyTaskAcceptance(
            task,
            request.acceptanceEvidence,
            basis,
            true,
            require('./task-utils.js').acceptanceReferences(projectRoot, task, basis, works)
          )
        : null;
    const nextTask = bumpTask(task, {
      status,
      gate: null,
      finishedAt: now,
      ...(acceptanceChecks ? { acceptanceChecks } : {}),
      ...(documentChecks?.length ? { documentChecks } : {}),
    });
    const nextBinding = changesFocus ? makeBinding(state, binding, resumedTask ? resumedTask.id : null) : binding;
    const writes = [];
    if (progress !== null) {
      writes.push({ path: path.join(task.dir, 'progress.md'), content: progress });
    }
    writes.push({ path: getTaskPath(projectRoot, task.id), content: jsonContent(taskForWrite(nextTask)) });
    if (changesFocus) {
      writes.push({
        path: getBindingPath(projectRoot, sessionKey),
        content: jsonContent(bindingForWrite(nextBinding)),
      });
    }
    runTaskTransaction(projectRoot, 'finish', task.id, writes, {
      sessionKey,
      ...(request.target ? { workId: request.target.workId } : {}),
    });
    return {
      state,
      binding: nextBinding,
      task: nextTask,
      resumedTaskId: resumedTask ? resumedTask.id : null,
    };
  });
}

function readStartState(projectRoot, sessionKey, expected) {
  const stateResult = assertStateReadable(readState(projectRoot));
  assertExpectedState(stateResult, expected);
  const bindingResult = assertStateReadable(readBinding(projectRoot, sessionKey, stateResult.state.stateId));
  if (!stateResult.exists && bindingResult.exists) {
    fail('BINDING_INVALID', 'A session binding exists without task state');
  }
  assertExpectedBinding(bindingResult, expected, stateResult.state);
  if (!stateResult.exists) {
    const existing = listTasks(projectRoot, { allowLegacy: true, openOnly: true });
    if (!existing.ok) {
      fail(existing.code, existing.message);
    }
    if (existing.tasks.length > 0 || existing.orphans.length > 0 || existing.legacyTaskIds.length > 0) {
      fail('TASK_MIGRATION_REQUIRED', 'Existing task directories require explicit migration');
    }
  }
  return { stateResult, bindingResult };
}

function readStartActiveTask(projectRoot, binding, mode) {
  let activeTask = null;
  if (binding.activeTaskId) {
    activeTask = assertTaskReadable(readTask(projectRoot, binding.activeTaskId));
    assertOpenTask(activeTask);
    const chain = inspectReturnChain(projectRoot, activeTask.returnToTaskId);
    if (!chain.ok) {
      fail(chain.code, chain.message);
    }
  }
  if (mode === 'activate' && activeTask) {
    fail('ACTIVE_TASK_CONFLICT', 'activate mode requires no active task');
  }
  if ((mode === 'interrupt' || mode === 'replace') && !activeTask) {
    fail('ACTIVE_TASK_CONFLICT', `${mode} mode requires an active task`);
  }
  return activeTask;
}

function createTask(projectRoot, taskInput, mode, activeTask) {
  const destination = assertRuntimePath(projectRoot, `.ccg/tasks/${taskInput.id}`, {
    allowMissing: true,
    kind: 'directory',
  });
  if (destination.exists) {
    fail('TASK_EXISTS', `Task already exists: ${taskInput.id}`);
  }
  const now = new Date().toISOString();
  const git = getGitInfo(projectRoot, false);
  return {
    schemaVersion:
      taskInput.contract !== undefined
        ? 4
        : taskInput.interactionMode !== undefined
          ? 3
          : taskInput.contextRefs !== undefined ||
              taskInput.documentUpdates !== undefined ||
              taskInput.decisionRequest !== undefined
            ? 2
            : TASK_SCHEMA_VERSION,
    revision: 1,
    ...taskInput,
    ...(taskInput.decisionRequest ? { decisionContext: { revision: 1, sessionKey: null, callId: null } } : {}),
    status: 'open',
    returnToTaskId: mode === 'interrupt' ? activeTask.id : null,
    specRefs: [],
    ...(taskInput.contract ? { contractOrigin: taskInput.contract, contractChanges: [] } : {}),
    branchAtCreation: git.branch === 'unknown' || git.branch === 'HEAD' ? null : git.branch,
    headAtCreation: git.commit,
    createdAt: now,
    updatedAt: now,
    finishedAt: null,
  };
}

module.exports = { operationStart, operationActivate, operationTakeover, operationFinish };
