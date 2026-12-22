'use strict';

const fs = require('fs');
const path = require('path');
const { randomUUID, createHash } = require('crypto');
const { fail, requireString, requireSafeRevision } = require('./task-state-core.js');
const {
  readWork,
  readTask,
  readState,
  readBinding,
  listBindings,
  sessionWorks,
  workHoldsClaim,
  isValidTaskId,
  isValidSessionKey,
  validateRuntimePath,
  readFileBounded,
  readTaskContextSources,
  getBindingPath,
  buildTaskSnapshot,
} = require('./task-utils.js');
const {
  assertStateReadable,
  assertTaskReadable,
  assertOpenTask,
  assertTaskRevision,
  assertActiveMutation,
  assertTaskAvailableForSession,
  withTaskSources,
  makeBinding,
} = require('./task-state-model.js');
const {
  withStateLock,
  ensureRuntimeDirectory,
  runTaskTransaction,
  jsonContent,
  bindingForWrite,
} = require('./task-state-store.js');

const { projectInputBasis } = require('./project-context.js');

const TERMINAL_RUNS = new Set(['completed', 'failed', 'stopped', 'not-started']);
const RUN_STATES = new Set(['launch-unknown', 'running', 'waiting', 'stop-requested', 'unknown', ...TERMINAL_RUNS]);

function inputBasis(projectRoot, task, prepared) {
  const location = validateRuntimePath(projectRoot, `.ccg/tasks/${task.id}/requirements.md`, { kind: 'file' });
  if (!location.ok) {
    fail(location.code, location.message);
  }
  const requirements = readFileBounded(location.path, 8192);
  if (!requirements.ok || requirements.truncated) {
    fail('TASK_CONTRACT_INVALID', 'Cannot fingerprint the complete task contract');
  }
  const sources = prepared || readTaskContextSources(projectRoot, task);
  return projectInputBasis(requirements.content, sources.specs, sources.projectContext, task);
}

function workTarget(request) {
  const target = request.target;
  if (!target || !isValidTaskId(target.taskId) || !isValidTaskId(target.workId)) {
    fail('INVALID_REQUEST', 'target requires valid taskId and workId');
  }
  requireString(target, 'runId', 1024);
  return target;
}

function readOwnedWork(projectRoot, sessionKey, request, options) {
  const target = workTarget(request);
  const stateResult = assertStateReadable(readState(projectRoot));
  if (!stateResult.exists || request.expected?.stateId !== stateResult.state.stateId) {
    fail('STATE_ID_CONFLICT', 'Work belongs to another task state identity');
  }
  const result = readWork(projectRoot, target.taskId, target.workId);
  if (!result.ok) {
    fail(result.code, result.message);
  }
  const work = result.work;
  const run = work.runs.find((entry) => entry.id === target.runId);
  const coordinator = options?.coordinator && (work.claimSessionKey || work.ownerSessionKey) === sessionKey;
  if (
    work.stateId !== stateResult.state.stateId ||
    (work.ownerSessionKey !== sessionKey && !coordinator && !(options?.receipt && run?.ownerSessionKey === sessionKey))
  ) {
    fail('WORK_OWNER_CONFLICT', 'Work is owned by another session');
  }
  if (!run || (!(options && options.historical) && work.currentRunId !== run.id)) {
    fail('WORK_RUN_CONFLICT', 'Target does not identify the current work run');
  }
  if (!(options && options.receipt)) {
    const revision = requireSafeRevision(request.expected?.workRevision, 'expected.workRevision', 1);
    if (work.revision !== revision) {
      fail('WORK_REVISION_CONFLICT', 'Work revision changed', {
        taskId: work.taskId,
        workId: work.id,
        workRevision: work.revision,
      });
    }
  }
  if (
    request.actorAgentId !== undefined &&
    request.actorAgentId !== run.agentId &&
    !run.agentIds?.includes(request.actorAgentId)
  ) {
    fail('WORK_OWNER_CONFLICT', 'Agent identity does not match this run');
  }
  const task = assertTaskReadable(readTask(projectRoot, target.taskId));
  const binding = assertStateReadable(readBinding(projectRoot, sessionKey, stateResult.state.stateId)).binding;
  return { state: stateResult.state, binding, task, work, run, workPath: result.path };
}

function assertWorkMutation(projectRoot, sessionKey, request, needsTaskRevision) {
  const context = readOwnedWork(
    projectRoot,
    sessionKey,
    request,
    needsTaskRevision ? { coordinator: true } : undefined
  );
  assertOpenTask(context.task);
  if (!needsTaskRevision && ['completed', 'cancelled'].includes(context.work.status)) {
    fail('WORK_NOT_OPEN', 'Resume the work with a new run before changing its progress or artifacts');
  }
  if (needsTaskRevision) {
    if ((context.work.claimSessionKey || context.work.ownerSessionKey) !== sessionKey) {
      fail('WORK_TASK_OWNER_CONFLICT', 'Only the task coordinator may change task-level state');
    }
    assertTaskRevision(context.task, requireSafeRevision(request.expected?.taskRevision, 'expected.taskRevision', 1));
  }
  return context;
}

function bumpWork(work) {
  if (work.revision >= Number.MAX_SAFE_INTEGER) {
    fail('WORK_REVISION_CONFLICT', 'Work revision overflow');
  }
  return { ...work, revision: work.revision + 1, updatedAt: new Date().toISOString() };
}

function workWrite(projectRoot, work) {
  const content = jsonContent(work);
  if (Buffer.byteLength(content, 'utf-8') > 256 * 1024) {
    fail('WORK_TOO_LARGE', 'Work record exceeds 262144 bytes; retain host evidence by reference');
  }
  return { path: path.join(projectRoot, '.ccg', 'tasks', work.taskId, 'work', `${work.id}.json`), content };
}

function saveWork(projectRoot, operation, context, work, writes) {
  runTaskTransaction(projectRoot, operation, work.taskId, [workWrite(projectRoot, work), ...(writes || [])]);
  return {
    state: context.state,
    binding: context.binding,
    task: context.task,
    work,
    target: { taskId: work.taskId, workId: work.id, runId: work.currentRunId },
  };
}

function normalizeWritePaths(values) {
  if (values === undefined) {
    return [];
  }
  if (!Array.isArray(values)) {
    fail('INVALID_REQUEST', 'sharedWritePaths must be an array');
  }
  return [
    ...new Set(
      values.map((value) => {
        if (
          typeof value !== 'string' ||
          !value ||
          value.includes('\\') ||
          path.isAbsolute(value) ||
          value.split('/').some((part) => !part || part === '.' || part === '..')
        ) {
          fail('INVALID_REQUEST', 'Shared write paths must be normalized project-relative paths');
        }
        return value;
      })
    ),
  ];
}

function pathsOverlap(left, right) {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

function assertWriteOwnership(projectRoot, state, sharedWritePaths, excludedWork) {
  if (!sharedWritePaths.length) {
    return;
  }
  const bindings = assertStateReadable(listBindings(projectRoot, state.stateId));
  for (const binding of bindings.bindings) {
    const indexed = assertStateReadable(sessionWorks(projectRoot, binding));
    for (const work of indexed.works) {
      if (
        (excludedWork && work.taskId === excludedWork.taskId && work.id === excludedWork.id) ||
        !workHoldsClaim(work)
      ) {
        continue;
      }
      if (sharedWritePaths.some((left) => work.sharedWritePaths.some((right) => pathsOverlap(left, right)))) {
        fail('WORK_WRITE_CONFLICT', `Shared writes are still owned by ${work.taskId}/${work.id}`);
      }
    }
  }
}

function usageBaseline(projectRoot, state, agentId) {
  if (!agentId) {
    return null;
  }
  const samples = [];
  const bindings = assertStateReadable(listBindings(projectRoot, state.stateId));
  for (const binding of bindings.bindings) {
    for (const work of assertStateReadable(sessionWorks(projectRoot, binding)).works) {
      for (const run of work.runs) {
        if (run.agentId === agentId && run.stopConfirmation) {
          for (const sample of run.usage || []) {
            if (sample.scope === 'agent-cumulative') {
              samples.push(sample);
            }
          }
        }
      }
    }
  }
  return samples.sort((left, right) => right.endedAt.localeCompare(left.endedAt))[0] || null;
}

function assertAgentsAvailable(projectRoot, state, agentIds, target) {
  const identities = new Set(agentIds);
  const bindings = assertStateReadable(listBindings(projectRoot, state.stateId));
  for (const binding of bindings.bindings) {
    for (const work of assertStateReadable(sessionWorks(projectRoot, binding)).works) {
      const run = work.runs.at(-1);
      if (target?.taskId === work.taskId && target.workId === work.id && target.runId === run.id) {
        continue;
      }
      if ((identities.has(run.agentId) || run.agentIds?.some((id) => identities.has(id))) && !run.stopConfirmation) {
        fail(
          'WORK_AGENT_BUSY',
          `The agent still owns ${work.taskId}/${work.id}/${run.id}; reuse that work or confirm it stopped before assigning another run`
        );
      }
    }
  }
}

function createRun(projectRoot, state, request, previous, ownerSessionKey) {
  const callId = requireString(request, 'callId', 1024);
  const agentId =
    request.agentId === undefined || request.agentId === null ? null : requireString(request, 'agentId', 1024);
  if (agentId) {
    assertAgentsAvailable(projectRoot, state, [agentId]);
  }
  return {
    id: randomUUID(),
    generation: previous ? previous.generation + 1 : 1,
    ownerSessionKey,
    callId,
    intentRef: requireString(request, 'intentRef', 2048),
    agentId,
    hostRunId: null,
    status: 'launch-unknown',
    requestedModel: request.requestedModel || null,
    requestedEffort: request.requestedEffort || null,
    actualModel: null,
    actualEffort: null,
    startedAt: new Date().toISOString(),
    endedAt: null,
    timingSource: 'controller-observation',
    stopConfirmation: null,
    receipts: [],
    usage: [],
    usageBaseline: usageBaseline(projectRoot, state, agentId),
  };
}

function operationRegisterWork(projectRoot, sessionKey, request, hostTask) {
  const workId = requireString(request, 'workId', 80);
  if (!isValidTaskId(workId)) {
    fail('INVALID_REQUEST', 'workId must use strict kebab-case');
  }
  const responsibility = requireString(request, 'responsibility', 2048);
  const sharedWritePaths = normalizeWritePaths(request.sharedWritePaths);
  const readContext = () => {
    if (hostTask && !request.target) {
      // 并行任务会更新登记修订，来源身份、当前任务与合同仍按原值核对
      const { state } = assertStateReadable(readState(projectRoot));
      const { binding } = assertStateReadable(readBinding(projectRoot, sessionKey, state.stateId));
      request = {
        ...request,
        expected: { ...request.expected, stateRevision: state.revision, bindingRevision: binding.revision },
      };
    }
    const context = request.target
      ? assertWorkMutation(projectRoot, sessionKey, request, false)
      : assertActiveMutation(projectRoot, sessionKey, request);
    if (context.task.execution?.status === 'stop-requested') {
      fail('TASK_STOP_REQUESTED', 'New work is disabled while stopping');
    }
    const existing = readWork(projectRoot, context.task.id, workId);
    if (!existing.ok && existing.code !== 'WORK_NOT_FOUND') {
      fail(existing.code, existing.message);
    }
    return { ...context, existing };
  };
  const register = ({ existing, ...context }, sources) => {
    if (existing.ok) {
      const run = existing.work.runs.find((entry) => entry.callId === request.callId);
      if (existing.work.ownerSessionKey === sessionKey && run) {
        return {
          ...context,
          work: existing.work,
          target: { taskId: existing.work.taskId, workId, runId: run.id },
          changed: false,
        };
      }
      fail('WORK_EXISTS', 'Work already exists; update or resume its registered run');
    }
    const coordinatorSessionKey = context.work?.claimSessionKey || sessionKey;
    assertTaskAvailableForSession(projectRoot, context.state, coordinatorSessionKey, context.task);
    assertWriteOwnership(projectRoot, context.state, sharedWritePaths);
    const run = createRun(projectRoot, context.state, request, null, sessionKey);
    run.inputBasis = inputBasis(projectRoot, context.task, sources);
    run.inputBaseline = request.inputBaseline || null;
    const now = new Date().toISOString();
    const work = {
      schemaVersion: 1,
      stateId: context.state.stateId,
      taskId: context.task.id,
      id: workId,
      revision: 1,
      ownerSessionKey: sessionKey,
      claimSessionKey: coordinatorSessionKey,
      responsibility,
      ...(context.work ? { parent: { workId: context.work.id, runId: context.run.id } } : {}),
      agentName: request.agentName || null,
      sharedWritePaths,
      status: 'open',
      required: request.required !== false,
      currentRunId: run.id,
      runs: [run],
      inputBasis: run.inputBasis,
      inputBaseline: request.inputBaseline || null,
      nextAction: responsibility,
      blockedOn: null,
      consumer: request.consumer || null,
      reportTo: request.reportTo || null,
      artifacts: [],
      materials: [],
      createdAt: now,
      updatedAt: now,
    };
    ensureRuntimeDirectory(projectRoot, `.ccg/tasks/${work.taskId}/work`);
    const binding = makeBinding(context.state, context.binding, context.binding.activeTaskId);
    binding.workClaims = [...(binding.workClaims || []), { taskId: work.taskId, workId: work.id }];
    const writes = [
      workWrite(projectRoot, work),
      { path: getBindingPath(projectRoot, sessionKey), content: jsonContent(bindingForWrite(binding)) },
    ];
    if (coordinatorSessionKey !== sessionKey) {
      const previous = assertStateReadable(
        readBinding(projectRoot, coordinatorSessionKey, context.state.stateId)
      ).binding;
      const coordinatorBinding = makeBinding(context.state, previous, previous.activeTaskId);
      coordinatorBinding.workClaims = [
        ...(coordinatorBinding.workClaims || []),
        { taskId: work.taskId, workId: work.id },
      ];
      writes.push({
        path: getBindingPath(projectRoot, coordinatorSessionKey),
        content: jsonContent(bindingForWrite(coordinatorBinding)),
      });
    }
    runTaskTransaction(projectRoot, 'register-work', work.taskId, writes, { sessionKey });
    return {
      state: context.state,
      binding,
      task: context.task,
      work,
      target: { taskId: work.taskId, workId: work.id, runId: run.id },
    };
  };
  const selectTask = ({ task, existing }) => (!hostTask && existing.ok ? null : task);
  return withTaskSources(projectRoot, readContext, selectTask, register, hostTask);
}

function validateStopConfirmation(value) {
  if (!value || value.hostStopped !== true || value.writesStopped !== true || value.childrenStopped !== true) {
    fail('WORK_STOP_UNCONFIRMED', 'Confirm host exit, stopped writes, and child processes with an evidence reference');
  }
  return {
    reference: requireString(value, 'reference', 2048),
    hostStopped: true,
    writesStopped: true,
    childrenStopped: true,
  };
}

function operationUpdateWork(projectRoot, sessionKey, request) {
  const readContext = () => readOwnedWork(projectRoot, sessionKey, request);
  const selectTask = ({ task, run }) => {
    if (request.action !== 'resume') {
      return null;
    }
    assertOpenTask(task);
    if (task.execution?.status === 'stop-requested') {
      fail('TASK_STOP_REQUESTED', 'New runs are disabled while stopping');
    }
    if (!TERMINAL_RUNS.has(run.status) || !run.stopConfirmation) {
      fail('WORK_RUN_UNRESOLVED', 'Confirm the previous run and its writes before resuming');
    }
    return task;
  };
  return withTaskSources(projectRoot, readContext, selectTask, (context, sources) => {
    const previous = JSON.stringify(context.work);
    const work = bumpWork(context.work);
    const run = work.runs.find((entry) => entry.id === work.currentRunId);
    const action = request.action || 'checkpoint';
    if (request.adoption !== undefined && !['pending', 'accepted', 'rejected'].includes(request.adoption)) {
      fail('INVALID_REQUEST', 'adoption must be pending, accepted, or rejected');
    }
    if (action === 'bind-call') {
      assertOpenTask(context.task);
      const callId = requireString(request, 'callId', 1024);
      if (run.hostCallId && run.hostCallId !== callId) {
        fail(
          'WORK_RUN_UNRESOLVED',
          'The registered run already has another host call; inspect it before dispatching again'
        );
      }
      if (run.status !== 'launch-unknown' || run.stopConfirmation) {
        fail('WORK_RUN_UNRESOLVED', 'Only an unsent registered intent may bind its first host call');
      }
      run.hostCallId = callId;
      run.hostIntentRef = requireString(request, 'intentRef', 2048);
      if (request.workflowResume !== undefined && !Object.hasOwn(run, 'journalStart')) {
        const hostRunId = requireString(request.workflowResume, 'hostRunId', 1024);
        const previousRun = work.runs.filter((entry) => entry.id !== run.id && entry.hostRunId === hostRunId).at(-1);
        if (!previousRun?.stopConfirmation || previousRun.generation >= run.generation) {
          fail('WORK_RUN_UNRESOLVED', 'Workflow resume requires its confirmed previous run');
        }
        const journal = workflowJournal(hostRunId, request.workflowResume);
        const boundary = journal
          ? { identity: journal.identity, offset: journal.offset, prefix: journalPrefix(journal, journal.offset) }
          : null;
        previousRun.journalEnd = boundary;
        run.journalStart = boundary;
        run.hostRunId = hostRunId;
      }
    } else if (action === 'resume') {
      assertWriteOwnership(projectRoot, context.state, work.sharedWritePaths, work);
      const nextRun = createRun(
        projectRoot,
        context.state,
        { ...request, agentId: request.agentId === undefined ? run.agentId : request.agentId },
        run,
        sessionKey
      );
      nextRun.inputBasis = inputBasis(projectRoot, context.task, sources);
      nextRun.inputBaseline = request.inputBaseline === undefined ? work.inputBaseline : request.inputBaseline;
      work.runs.push(nextRun);
      work.currentRunId = nextRun.id;
      delete work.resultRef;
      delete work.resultInputBasis;
      work.adoption = 'pending';
      work.reportTo =
        request.reportTo === undefined || request.reportTo === null ? null : requireString(request, 'reportTo', 1024);
      work.status = 'open';
      work.blockedOn = null;
      work.inputBasis = nextRun.inputBasis;
      work.inputBaseline = nextRun.inputBaseline;
    } else if (action === 'request-stop') {
      if (run.stopConfirmation) {
        return {
          state: context.state,
          binding: context.binding,
          task: context.task,
          work: context.work,
          changed: false,
        };
      }
      run.status = 'stop-requested';
      work.blockedOn = requireString(request, 'reason', 2048);
      work.status = 'waiting';
    } else if (action === 'confirm-stop') {
      const confirmation = validateStopConfirmation(request.stopConfirmation);
      if (run.stopConfirmation) {
        return {
          state: context.state,
          binding: context.binding,
          task: context.task,
          work: context.work,
          changed: false,
        };
      }
      run.stopConfirmation = confirmation;
      run.status = request.runStatus || 'stopped';
      if (!TERMINAL_RUNS.has(run.status)) {
        fail('INVALID_REQUEST', 'A confirmed stop requires a terminal runStatus');
      }
      run.endedAt = new Date().toISOString();
    } else if (action === 'complete' || action === 'cancel') {
      assertOpenTask(context.task);
      if (!TERMINAL_RUNS.has(run.status) || !run.stopConfirmation) {
        fail('WORK_STOP_UNCONFIRMED', 'Work stays claimed until the run and all writes have stopped');
      }
      if (action === 'complete') {
        const resultRef = requireString(request, 'resultRef', 2048);
        const resultInputBasis = request.inputBasis || run.inputBasis;
        const sameResult = work.resultRef === resultRef && work.resultInputBasis === resultInputBasis;
        work.resultRef = resultRef;
        work.resultInputBasis = resultInputBasis;
        work.adoption = request.adoption || (sameResult && work.adoption) || 'pending';
      }
      work.status = action === 'complete' ? 'completed' : 'cancelled';
      work.blockedOn = null;
    } else if (action === 'checkpoint') {
      assertOpenTask(context.task);
      if (
        ['completed', 'cancelled'].includes(work.status) &&
        (request.nextAction !== undefined || request.blockedOn !== undefined)
      ) {
        fail('WORK_NOT_OPEN', 'A terminal work item requires an explicit new run before continuing');
      }
      if (request.nextAction !== undefined) {
        work.nextAction = requireString(request, 'nextAction', 2048);
      }
      if (request.blockedOn !== undefined) {
        work.blockedOn = request.blockedOn === null ? null : requireString(request, 'blockedOn', 2048);
        work.status = work.blockedOn === null ? 'open' : 'waiting';
      }
      if (request.consumer !== undefined) {
        work.consumer = request.consumer === null ? null : requireString(request, 'consumer', 1024);
      }
      if (request.reportTo !== undefined) {
        work.reportTo = request.reportTo === null ? null : requireString(request, 'reportTo', 1024);
      }
      if (request.adoption !== undefined) {
        work.adoption = request.adoption;
      }
    } else {
      fail('INVALID_REQUEST', 'Unknown work action');
    }
    if (JSON.stringify({ ...work, revision: context.work.revision, updatedAt: context.work.updatedAt }) === previous) {
      return { state: context.state, binding: context.binding, task: context.task, work: context.work, changed: false };
    }
    return saveWork(projectRoot, 'update-work', context, work);
  });
}

function normalizeUsage(value, run) {
  if (!value || !['run', 'agent-cumulative', 'tree'].includes(value.scope)) {
    fail('INVALID_REQUEST', 'usage requires an explicit run, agent-cumulative, or tree scope');
  }
  const sample = {
    id: requireString(value, 'id', 1024),
    source: requireString(value, 'source', 1024),
    scope: value.scope,
    resetId: requireString(value, 'resetId', 1024),
    startedAt: requireString(value, 'startedAt', 64),
    endedAt: requireString(value, 'endedAt', 64),
    counters: value.counters,
    model: value.model || null,
    effort: value.effort || null,
    attribution: 'unknown',
    delta: null,
  };
  if (
    !Number.isFinite(Date.parse(sample.startedAt)) ||
    !Number.isFinite(Date.parse(sample.endedAt)) ||
    Date.parse(sample.startedAt) > Date.parse(sample.endedAt) ||
    !sample.counters ||
    typeof sample.counters !== 'object' ||
    Array.isArray(sample.counters) ||
    Object.values(sample.counters).some((count) => !Number.isSafeInteger(count) || count < 0)
  ) {
    fail('INVALID_REQUEST', 'usage interval or counters are invalid');
  }
  if (sample.scope === 'run') {
    sample.attribution = 'run';
    sample.delta = sample.counters;
  } else if (sample.scope === 'tree') {
    sample.attribution = 'tree-includes-descendants';
  } else {
    const baseline = run.usageBaseline;
    if (
      baseline &&
      baseline.source === sample.source &&
      baseline.resetId === sample.resetId &&
      baseline.startedAt === sample.startedAt &&
      Date.parse(baseline.endedAt) <= Date.parse(run.startedAt) &&
      Date.parse(sample.endedAt) >= Date.parse(run.startedAt) &&
      Object.keys(sample.counters).every(
        (key) => Number.isSafeInteger(baseline.counters[key]) && sample.counters[key] >= baseline.counters[key]
      )
    ) {
      sample.attribution = 'interval-delta';
      sample.delta = Object.fromEntries(
        Object.entries(sample.counters).map(([key, count]) => [key, count - baseline.counters[key]])
      );
    }
  }
  return sample;
}

function operationWorkReceipt(projectRoot, sessionKey, request, nativeLifecycle = false) {
  return withStateLock(projectRoot, () => {
    const context = readOwnedWork(projectRoot, sessionKey, request, { historical: true, receipt: true });
    const reference = requireString(request, 'reference', 2048);
    const previous = JSON.stringify(context.work);
    const work = bumpWork(context.work);
    const run = work.runs.find((entry) => entry.id === context.run.id);
    const event = requireString(request, 'event', 64);
    const isCurrent = run.id === work.currentRunId;
    const resume =
      nativeLifecycle &&
      event === 'SubagentStart' &&
      run.status === 'completed' &&
      !run.endedAt &&
      run.agentId === request.agentId &&
      context.task.status === 'open' &&
      context.task.execution?.status !== 'stop-requested' &&
      run.receipts.findLast((entry) => ['SubagentStart', 'SubagentStop'].includes(entry.event))?.event ===
        'SubagentStop';
    if (request.agentId !== undefined) {
      const agentId = requireString(request, 'agentId', 1024);
      if (run.agentId && run.agentId !== agentId) {
        fail('WORK_RUN_CONFLICT', 'Receipt agent identity differs from the registered run');
      }
      if (isCurrent && !run.stopConfirmation && run.agentId !== agentId) {
        assertAgentsAvailable(projectRoot, context.state, [agentId], targetForWork(work, run));
      }
      run.agentId = agentId;
    }
    if (request.observedAgentId !== undefined || request.observedAgentIds !== undefined) {
      if (request.observedAgentIds !== undefined && !Array.isArray(request.observedAgentIds)) {
        fail('INVALID_REQUEST', 'observedAgentIds must be an array');
      }
      const observed = (request.observedAgentIds || []).map((agentId) => requireString({ agentId }, 'agentId', 1024));
      if (request.observedAgentId !== undefined) {
        observed.push(requireString(request, 'observedAgentId', 1024));
      }
      const added = observed.filter((agentId) => run.agentId !== agentId && !run.agentIds?.includes(agentId));
      if (isCurrent && !run.stopConfirmation && added.length) {
        assertAgentsAvailable(projectRoot, context.state, added, targetForWork(work, run));
      }
      run.agentIds = [...new Set([...(run.agentIds || []), ...observed])];
    }
    if (request.hostRunId !== undefined) {
      const hostRunId = requireString(request, 'hostRunId', 1024);
      if (run.hostRunId && run.hostRunId !== hostRunId) {
        fail('WORK_RUN_CONFLICT', 'Receipt host run identity differs from the registered run');
      }
      run.hostRunId = hostRunId;
    }
    if (request.hostTaskId !== undefined) {
      const hostTaskId = requireString(request, 'hostTaskId', 1024);
      if (run.hostTaskId && run.hostTaskId !== hostTaskId) {
        fail('WORK_RUN_CONFLICT', 'Receipt host task identity differs from the registered run');
      }
      run.hostTaskId = hostTaskId;
    }
    const duplicate = run.receipts.some((receipt) => receipt.reference === reference);
    // 宿主复用同一个 Agent 的事件名，按实际启停顺序记录；重放原回执保留后续状态
    const statusChanged =
      isCurrent &&
      (!duplicate || nativeLifecycle) &&
      request.runStatus !== undefined &&
      request.runStatus !== run.status &&
      !run.stopConfirmation &&
      run.status !== 'stop-requested' &&
      (!TERMINAL_RUNS.has(run.status) || resume) &&
      !(request.runStatus === 'launch-unknown' && run.status === 'running');
    if (statusChanged) {
      if (!RUN_STATES.has(request.runStatus)) {
        fail('INVALID_REQUEST', 'Invalid receipt runStatus');
      }
      run.status = request.runStatus;
    }
    if (!duplicate || (nativeLifecycle && statusChanged)) {
      run.receipts.push({
        reference: duplicate ? `${reference}:${work.revision}` : reference,
        event,
        observedAt: new Date().toISOString(),
        late: !isCurrent,
      });
    }
    if (request.stopConfirmation !== undefined) {
      run.stopConfirmation = validateStopConfirmation(request.stopConfirmation);
      if (!TERMINAL_RUNS.has(request.runStatus)) {
        fail('INVALID_REQUEST', 'Stop evidence requires a terminal runStatus');
      }
      run.status = request.runStatus;
      run.endedAt ||= new Date().toISOString();
    }
    if (request.usage !== undefined) {
      const sample = normalizeUsage(request.usage, run);
      if (!run.usage.some((entry) => entry.id === sample.id && entry.source === sample.source)) {
        run.usage.push(sample);
        run.actualModel = sample.model || run.actualModel;
        run.actualEffort = sample.effort || run.actualEffort;
      }
    }
    if (request.resultRef !== undefined) {
      run.resultRef = requireString(request, 'resultRef', 2048);
      run.resultInputBasis = request.inputBasis || run.inputBasis;
      if (
        isCurrent &&
        work.resultRef &&
        (work.resultRef !== run.resultRef || work.resultInputBasis !== run.resultInputBasis)
      ) {
        work.resultRef = run.resultRef;
        work.resultInputBasis = run.resultInputBasis;
        work.adoption = 'pending';
      }
    }
    if (JSON.stringify({ ...work, revision: context.work.revision, updatedAt: context.work.updatedAt }) === previous) {
      return { state: context.state, binding: context.binding, task: context.task, work: context.work, changed: false };
    }
    return saveWork(projectRoot, 'work-receipt', context, work);
  });
}

function operationHandoffWork(projectRoot, sessionKey, request) {
  const ownerSessionKey = requireString(request, 'ownerSessionKey', 80);
  if (!isValidSessionKey(ownerSessionKey)) {
    fail('SESSION_KEY_INVALID', 'New owner must be an existing session identity');
  }
  return withStateLock(projectRoot, () => {
    const context = readOwnedWork(projectRoot, sessionKey, request);
    if (!context.run.stopConfirmation) {
      fail('WORK_STOP_UNCONFIRMED', 'Confirm stopped writes before transferring work');
    }
    const work = bumpWork(context.work);
    work.ownerSessionKey = ownerSessionKey;
    work.handoffRef = requireString(request, 'reference', 2048);
    const destination = assertStateReadable(readBinding(projectRoot, ownerSessionKey, context.state.stateId));
    const binding = makeBinding(context.state, destination.binding, destination.binding.activeTaskId);
    binding.workClaims = [
      ...(binding.workClaims || []).filter((ref) => ref.taskId !== work.taskId || ref.workId !== work.id),
      { taskId: work.taskId, workId: work.id },
    ];
    runTaskTransaction(
      projectRoot,
      'handoff-work',
      work.taskId,
      [
        workWrite(projectRoot, work),
        { path: getBindingPath(projectRoot, ownerSessionKey), content: jsonContent(bindingForWrite(binding)) },
      ],
      { sessionKey }
    );
    return { state: context.state, binding: context.binding, task: context.task, work };
  });
}

function operationCleanupWork(projectRoot, sessionKey, request) {
  return withStateLock(projectRoot, () => {
    const context = readOwnedWork(projectRoot, sessionKey, request);
    if (workHoldsClaim(context.work)) {
      fail('WORK_STILL_ACTIVE', 'Temporary materials remain until work and its execution have ended');
    }
    const work = bumpWork(context.work);
    for (const material of work.materials || []) {
      if (
        material.status === 'removed' ||
        !material.rebuildable ||
        material.consumers?.length ||
        !material.evidenceRef ||
        (work.artifacts || []).some((artifact) => artifact.path === material.path)
      ) {
        continue;
      }
      const prefix = `.ccg/tasks/${work.taskId}/tmp/`;
      if (!material.createdByController || !material.path.startsWith(prefix)) {
        fail('PATH_INVALID', 'Cleanup is limited to registered controller-created temporary files');
      }
      const location = validateRuntimePath(projectRoot, material.path, { allowMissing: true, kind: 'file' });
      if (!location.ok) {
        material.cleanupError = location.message;
        continue;
      }
      try {
        if (location.exists) {
          fs.unlinkSync(location.path);
        }
        material.status = 'removed';
        material.cleanupError = null;
      } catch (error) {
        material.cleanupError = error instanceof Error ? error.message : String(error);
      }
    }
    return saveWork(projectRoot, 'cleanup-work', context, work);
  });
}

function ownedWorks(projectRoot, sessionKey) {
  const stateResult = assertStateReadable(readState(projectRoot));
  const binding = assertStateReadable(readBinding(projectRoot, sessionKey, stateResult.state.stateId)).binding;
  return {
    state: stateResult.state,
    binding,
    works: assertStateReadable(sessionWorks(projectRoot, { ...binding, sessionKey })).works,
  };
}

function workByAgent(projectRoot, sessionKey, agentId) {
  const candidates = ownedWorks(projectRoot, sessionKey).works.filter(
    (work) =>
      work.agentName === agentId || work.runs.at(-1).agentId === agentId || work.runs.at(-1).agentIds?.includes(agentId)
  );
  const active = candidates.filter((work) => workHoldsClaim(work) && !work.runs.at(-1).stopConfirmation);
  if (active.length === 1) {
    return active[0];
  }
  return active.length === 0 && candidates.length === 1 ? candidates[0] : null;
}

function targetForWork(work, run) {
  return { taskId: work.taskId, workId: work.id, runId: run ? run.id : work.currentRunId };
}

function workMarker(value) {
  const match = String(value || '').match(/(?:^|\n)CCG_WORK\s*:\s*(\{[^\n]+\})/);
  if (!match) {
    return null;
  }
  try {
    const marker = JSON.parse(match[1]);
    workTarget({ target: marker });
    return marker;
  } catch {
    fail('INVALID_REQUEST', 'CCG_WORK must contain a valid JSON task/work target');
  }
}

function prepareHostDispatch(projectRoot, sessionKey, input) {
  const tool = input.tool_input || {};
  let actorResolution = input.agent_id
    ? buildTaskSnapshot(projectRoot, { mode: 'breadcrumb', role: 'all', sessionKey, agentId: input.agent_id })
        .resolution
    : null;
  if (input.agent_id && !actorResolution.work) {
    recordHostEvent(projectRoot, sessionKey, { ...input, hook_event_name: 'PreToolUse' });
    actorResolution = buildTaskSnapshot(projectRoot, {
      mode: 'breadcrumb',
      role: 'all',
      sessionKey,
      agentId: input.agent_id,
    }).resolution;
  }
  const dispatchSessionKey = actorResolution?.work?.ownerSessionKey || sessionKey;
  const isMessage = input.tool_name === 'SendMessage';
  const isWorkflow = input.tool_name === 'Workflow';
  if (input.tool_name === 'TaskStop') {
    const indexed = ownedWorks(projectRoot, dispatchSessionKey);
    const work = indexed.works.find(
      (entry) => entry.runs.at(-1).hostTaskId === tool.task_id || entry.runs.at(-1).agentId === tool.task_id
    );
    if (!work) {
      return null;
    }
    if (work.runs.at(-1).stopConfirmation) {
      return { target: targetForWork(work), work };
    }
    const stopped = operationUpdateWork(projectRoot, dispatchSessionKey, {
      target: targetForWork(work),
      expected: { stateId: indexed.state.stateId, workRevision: work.revision },
      action: 'request-stop',
      reason: `Host stop requested: ${input.tool_use_id || tool.task_id}`,
    });
    return { target: targetForWork(stopped.work), work: stopped.work };
  }
  const marker = isWorkflow ? tool.args?.ccgWork || null : workMarker(isMessage ? tool.message : tool.prompt);
  if (marker) {
    workTarget({ target: marker });
  }
  const sourceIndex = marker ? ownedWorks(projectRoot, dispatchSessionKey) : null;
  if (
    marker &&
    ((marker.root !== undefined && path.resolve(marker.root) !== path.resolve(projectRoot)) ||
      (marker.stateId !== undefined && marker.stateId !== sourceIndex.state.stateId))
  ) {
    fail('WORK_SOURCE_CONFLICT', 'The source project root or state identity differs from this registered work');
  }
  let work = marker
    ? sourceIndex.works.find((entry) => entry.taskId === marker.taskId && entry.id === marker.workId)
    : isMessage
      ? workByAgent(projectRoot, dispatchSessionKey, tool.to)
      : null;
  if (isWorkflow && !work && tool.resumeFromRunId) {
    const matches = ownedWorks(projectRoot, dispatchSessionKey).works.filter((entry) =>
      entry.runs.some((run) => run.hostRunId === tool.resumeFromRunId)
    );
    work = matches.length === 1 ? matches[0] : null;
    if (!work) {
      fail('WORK_TARGET_REQUIRED', 'Pass the exact registered work target when resuming an unassociated Workflow');
    }
  }
  if (marker && !work) {
    fail('WORK_NOT_FOUND', 'Register the explicit CCG_WORK target before dispatch');
  }
  if (work) {
    const task = assertTaskReadable(readTask(projectRoot, work.taskId));
    assertOpenTask(task);
    const run = work.runs.find((entry) => entry.id === work.currentRunId);
    if (isWorkflow && tool.resumeFromRunId) {
      const previous = work.runs.find((entry) => entry.hostRunId === tool.resumeFromRunId && entry.stopConfirmation);
      if (!previous) {
        fail('WORK_RUN_UNRESOLVED', 'Confirm the original Workflow execution and stopped writes before resuming');
      }
      if (run.generation <= previous.generation || run.stopConfirmation) {
        fail(
          'WORK_NEW_RUN_REQUIRED',
          'Resume the work through update-work first, then pass its new target in args.ccgWork'
        );
      }
    }
    if (isWorkflow && run.stopConfirmation) {
      fail('WORK_NEW_RUN_REQUIRED', 'Create the next registered work run before invoking Workflow');
    }
    if (marker?.runId && marker.runId !== run.id) {
      fail('WORK_RUN_CONFLICT', 'CCG_WORK refers to a previous run');
    }
    if (run.stopConfirmation) {
      if (!input.tool_use_id) {
        fail('WORK_CALL_ID_REQUIRED', 'Resuming managed work requires the host tool_use_id');
      }
      const resumed = operationUpdateWork(projectRoot, dispatchSessionKey, {
        target: targetForWork(work),
        expected: { stateId: work.stateId, workRevision: work.revision },
        action: 'resume',
        callId: input.tool_use_id,
        intentRef: `hook:PreToolUse:${input.tool_use_id}`,
        agentId: run.agentId,
        reportTo: input.agent_id || null,
      });
      work = resumed.work;
    } else if (task.execution?.status === 'stop-requested') {
      // Messages still deliver stop instructions and answers to the original owner.
      if (!isMessage) {
        fail('TASK_STOP_REQUESTED', 'New dispatch is disabled while stopping');
      }
    }
    const needsResumeSource = isWorkflow && tool.resumeFromRunId && !Object.hasOwn(work.runs.at(-1), 'journalStart');
    if (!isMessage && input.tool_use_id && (work.runs.at(-1).callId !== input.tool_use_id || needsResumeSource)) {
      const bound = operationUpdateWork(projectRoot, dispatchSessionKey, {
        target: targetForWork(work),
        expected: { stateId: work.stateId, workRevision: work.revision },
        action: 'bind-call',
        callId: input.tool_use_id,
        intentRef: `hook:PreToolUse:${input.tool_use_id}`,
        ...(needsResumeSource
          ? {
              workflowResume: {
                hostRunId: tool.resumeFromRunId,
                session_id: input.session_id,
                transcript_path: input.transcript_path,
              },
            }
          : {}),
      });
      work = bound.work;
    }
    return { target: targetForWork(work), work };
  }
  if (isMessage) {
    return null;
  }
  const resolution =
    actorResolution ||
    buildTaskSnapshot(projectRoot, { mode: 'breadcrumb', sessionKey: dispatchSessionKey }).resolution;
  if (input.agent_id && !resolution.work && resolution.kind !== 'none') {
    fail(
      resolution.code || 'WORK_ASSOCIATION_REQUIRED',
      'Register the agent source work before dispatching further responsibilities'
    );
  }
  if (resolution.kind === 'invalid') {
    fail(resolution.code, resolution.message);
  }
  if (resolution.kind !== 'active') {
    return null;
  }
  const sourceWork = resolution.work;
  if (sourceWork && sourceWork.runs.at(-1).stopConfirmation) {
    fail('WORK_RUN_UNRESOLVED', 'Resume the source agent work before dispatching another responsibility');
  }
  const ownerSessionKey = sourceWork?.ownerSessionKey || dispatchSessionKey;
  if (
    isWorkflow &&
    tool.args !== undefined &&
    (tool.args === null || typeof tool.args !== 'object' || Array.isArray(tool.args))
  ) {
    fail(
      'WORK_TARGET_REQUIRED',
      'Use object args for automatic Workflow registration or pass an existing Workflow run'
    );
  }
  if (!input.tool_use_id) {
    return { diagnostic: 'WORK_CALL_ID_UNAVAILABLE: dispatch identity is not exposed by this host' };
  }
  const workId = `${isWorkflow ? 'workflow' : 'agent'}-${createHash('sha256').update(input.tool_use_id).digest('hex').slice(0, 32)}`;
  return operationRegisterWork(
    projectRoot,
    ownerSessionKey,
    {
      ...(sourceWork ? { target: targetForWork(sourceWork), actorAgentId: input.agent_id } : {}),
      expected: sourceWork
        ? { stateId: resolution.stateId, workRevision: sourceWork.revision }
        : {
            stateId: resolution.stateId,
            stateRevision: resolution.stateRevision,
            bindingRevision: resolution.bindingRevision,
            activeTaskId: resolution.activeTaskId,
            taskRevision: resolution.taskRevision,
          },
      workId,
      responsibility: String(
        tool.description || tool.name || `Complete the assigned ${isWorkflow ? 'Workflow' : 'Agent'} responsibility`
      ).slice(0, 2048),
      callId: input.tool_use_id,
      intentRef: `hook:PreToolUse:${input.tool_use_id}`,
      agentName: tool.name || null,
      requestedModel: tool.model || null,
      requestedEffort: null,
    },
    resolution.task
  );
}

function abandonHostDispatch(projectRoot, sessionKey, dispatch, callId) {
  if (!dispatch?.target || !callId) {
    return;
  }
  const latest = readWork(projectRoot, dispatch.target.taskId, dispatch.target.workId);
  if (!latest.ok) {
    fail(latest.code, latest.message);
  }
  const run = latest.work.runs.find((entry) => entry.id === dispatch.target.runId);
  if (!run || (run.callId !== callId && run.hostCallId !== callId) || run.receipts.length || run.stopConfirmation) {
    return;
  }
  const receipt = operationWorkReceipt(projectRoot, sessionKey, {
    target: dispatch.target,
    expected: { stateId: latest.work.stateId },
    reference: `hook:PreToolUse:denied:${callId}`,
    event: 'not-dispatched',
    runStatus: 'not-started',
    stopConfirmation: {
      reference: `hook:PreToolUse:denied:${callId}`,
      hostStopped: true,
      writesStopped: true,
      childrenStopped: true,
    },
  });
  operationUpdateWork(projectRoot, sessionKey, {
    target: dispatch.target,
    expected: { stateId: receipt.work.stateId, workRevision: receipt.work.revision },
    action: 'cancel',
  });
}

function hostResponse(value) {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function readHostMetadata(input, relativePath, maxBytes) {
  const transcript = input.transcript_path;
  if (
    typeof transcript !== 'string' ||
    !path.isAbsolute(transcript) ||
    path.basename(transcript) !== `${input.session_id}.jsonl`
  ) {
    return null;
  }
  const root = transcript.slice(0, -'.jsonl'.length);
  const file = path.join(root, relativePath);
  try {
    const actualParent = fs.realpathSync(path.dirname(file));
    const expectedParent = path.join(fs.realpathSync(root), path.dirname(relativePath));
    if (actualParent !== expectedParent) {
      fail('HOST_SOURCE_INVALID', 'Host metadata directory redirects outside its session source');
    }
  } catch (error) {
    if (error.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
  const result = readFileBounded(file, maxBytes);
  if (!result.ok && result.code === 'NOT_FOUND') {
    return null;
  }
  if (!result.ok || result.truncated) {
    fail('HOST_SOURCE_UNAVAILABLE', 'Host metadata is unreadable, changing, or exceeds the source read budget');
  }
  return result;
}

function workflowJournal(hostRunId, input, cache = new Map()) {
  if (typeof hostRunId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(hostRunId)) {
    return null;
  }
  if (!cache.has(hostRunId)) {
    const source = readHostMetadata(
      input,
      path.join('subagents', 'workflows', hostRunId, 'journal.jsonl'),
      16 * 1024 * 1024
    );
    let journal = null;
    if (source) {
      const records = [];
      let offset = 0;
      for (const line of source.content.split('\n').slice(0, -1)) {
        const start = offset;
        offset += Buffer.byteLength(`${line}\n`);
        if (line.startsWith('{"type":"started",')) {
          let record;
          try {
            record = JSON.parse(line);
          } catch {
            fail('HOST_SOURCE_INVALID', 'Workflow journal contains an invalid complete start record');
          }
          if (typeof record.agentId === 'string' && /^[A-Za-z0-9_-]+$/.test(record.agentId)) {
            records.push({ agentId: record.agentId, start, end: offset });
          }
        }
      }
      journal = {
        identity: source.identity.split(':').slice(0, 2).join(':'),
        offset,
        records,
        content: Buffer.from(source.content),
        prefixes: new Map(),
      };
    }
    cache.set(hostRunId, journal);
  }
  return cache.get(hostRunId);
}

function journalPrefix(journal, offset) {
  if (!journal.prefixes.has(offset)) {
    journal.prefixes.set(offset, createHash('sha256').update(journal.content.subarray(0, offset)).digest('hex'));
  }
  return journal.prefixes.get(offset);
}

function workflowAgentIds(run, journal, runs) {
  const sharedHost = runs.filter((entry) => entry.id !== run.id && entry.hostRunId === run.hostRunId);
  if (
    !journal ||
    (sharedHost.some((entry) => entry.generation < run.generation) && !run.journalStart) ||
    (sharedHost.some((entry) => entry.generation > run.generation) && !run.journalEnd) ||
    (Object.hasOwn(run, 'journalStart') && !run.journalStart) ||
    (Object.hasOwn(run, 'journalEnd') && !run.journalEnd)
  ) {
    return [];
  }
  const start = run.journalStart;
  const end = run.journalEnd;
  if (
    [start, end].some(
      (boundary) =>
        boundary &&
        (boundary.identity !== journal.identity ||
          boundary.offset > journal.offset ||
          boundary.prefix !== journalPrefix(journal, boundary.offset))
    )
  ) {
    return [];
  }
  return journal.records
    .filter((record) => record.start >= (start?.offset || 0) && record.end <= (end?.offset ?? journal.offset))
    .map((record) => record.agentId);
}

function nativeAgentCall(input) {
  if (typeof input.agent_id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(input.agent_id)) {
    return null;
  }
  const source = readHostMetadata(input, path.join('subagents', `agent-${input.agent_id}.meta.json`), 8192);
  if (!source) {
    return null;
  }
  try {
    const metadata = JSON.parse(source.content);
    return typeof metadata?.toolUseId === 'string' ? metadata.toolUseId : null;
  } catch {
    fail('HOST_SOURCE_INVALID', 'Native agent metadata is invalid JSON');
  }
}

function workflowTranscriptMatches(run, input, cache, runs) {
  if (!run.hostRunId || typeof input.agent_id !== 'string') {
    return false;
  }
  if (
    !runs.some((entry) => entry.id !== run.id && entry.hostRunId === run.hostRunId) &&
    !Object.hasOwn(run, 'journalEnd') &&
    typeof input.agent_transcript_path === 'string'
  ) {
    const parent = path.dirname(input.agent_transcript_path);
    if (
      path.basename(parent) === run.hostRunId &&
      path.basename(path.dirname(parent)) === 'workflows' &&
      path.basename(input.agent_transcript_path) === `agent-${input.agent_id}.jsonl`
    ) {
      return true;
    }
  }
  return workflowAgentIds(run, workflowJournal(run.hostRunId, input, cache), runs).includes(input.agent_id);
}

function recordHostEvent(projectRoot, sessionKey, input) {
  const event = input.hook_event_name || 'PostToolUse';
  const isSubagent = ['SubagentStart', 'SubagentStop'].includes(event);
  const actorWork = input.agent_id
    ? buildTaskSnapshot(projectRoot, { mode: 'breadcrumb', role: 'all', sessionKey, agentId: input.agent_id })
        .resolution.work
    : null;
  const resolveSource = isSubagent || Boolean(input.agent_id && !actorWork);
  const journals = new Map();
  const nativeCall = resolveSource ? nativeAgentCall(input) : null;
  const sourceMatches = (run, work) =>
    resolveSource &&
    ((nativeCall && (run.callId === nativeCall || run.hostCallId === nativeCall)) ||
      workflowTranscriptMatches(run, input, journals, work.runs));
  let receiptSessionKey = actorWork?.ownerSessionKey || sessionKey;
  let indexed = ownedWorks(projectRoot, receiptSessionKey);
  if (resolveSource && !indexed.works.some((work) => work.runs.some((run) => sourceMatches(run, work)))) {
    const candidates = new Map();
    for (const binding of assertStateReadable(listBindings(projectRoot, indexed.state.stateId)).bindings) {
      for (const work of assertStateReadable(sessionWorks(projectRoot, binding)).works) {
        for (const run of work.runs) {
          if (sourceMatches(run, work)) {
            candidates.set(`${work.taskId}/${work.id}/${run.id}`, run.ownerSessionKey);
          }
        }
      }
    }
    if (candidates.size === 1) {
      receiptSessionKey = [...candidates.values()][0];
      indexed = ownedWorks(projectRoot, receiptSessionKey);
    }
  }
  const matches = [];
  for (const work of indexed.works) {
    for (const run of work.runs) {
      const directCall =
        input.tool_use_id && (run.callId === input.tool_use_id || run.hostCallId === input.tool_use_id);
      const observedTask =
        ['TaskOutput', 'TaskStop'].includes(input.tool_name) &&
        input.tool_input?.task_id &&
        (run.hostTaskId === input.tool_input.task_id || run.agentId === input.tool_input.task_id);
      if (directCall || observedTask || sourceMatches(run, work)) {
        matches.push({ work, run });
      }
    }
  }
  if (matches.length !== 1) {
    if (!isSubagent) {
      return '';
    }
    const reference = input.agent_transcript_path || `hook:${event}:${input.agent_id || 'unknown'}`;
    const work = workByAgent(projectRoot, receiptSessionKey, input.agent_id);
    if (!work && event === 'SubagentStart') {
      return '';
    }
    if (work) {
      const changed = withStateLock(projectRoot, () => {
        const latest = readWork(projectRoot, work.taskId, work.id);
        if (!latest.ok) {
          fail(latest.code, latest.message);
        }
        const observation = {
          reference,
          event,
          agentId: input.agent_id,
          observedDuringRunId: latest.work.currentRunId,
          attribution: 'run-unconfirmed',
        };
        if (
          latest.work.observations?.some((entry) =>
            Object.entries(observation).every(([key, value]) => entry[key] === value)
          )
        ) {
          return false;
        }
        const next = bumpWork(latest.work);
        next.observations = [...(next.observations || []), observation];
        saveWork(projectRoot, 'work-receipt', indexed, next);
        return true;
      });
      if (!changed) {
        return '';
      }
    }
    return `WORK_RECEIPT_UNATTRIBUTED: ${reference}; confirm the original call and run before changing execution state`;
  }
  const { work, run } = matches[0];
  if (sourceMatches(run, work)) {
    const workflowSource = workflowTranscriptMatches(run, input, journals, work.runs);
    const sourceEvent = isSubagent ? event : 'SubagentStart';
    const receipt = operationWorkReceipt(
      projectRoot,
      receiptSessionKey,
      {
        target: targetForWork(work, run),
        expected: { stateId: indexed.state.stateId },
        reference: `hook:${sourceEvent}:${run.id}:${input.agent_id}`,
        event: sourceEvent,
        ...(workflowSource
          ? { observedAgentId: input.agent_id }
          : { agentId: input.agent_id, runStatus: sourceEvent === 'SubagentStop' ? 'completed' : 'running' }),
      },
      isSubagent && !workflowSource
    );
    return receipt.changed === false
      ? ''
      : `Associated ${input.agent_id} with source work ${work.taskId}/${work.id}; stop confirmation remains independent`;
  }
  const response = hostResponse(input.tool_response);
  const rawContent =
    typeof input.tool_response === 'string'
      ? input.tool_response
      : typeof response.content === 'string'
        ? response.content
        : '';
  const workflowLaunch =
    input.tool_name === 'Workflow' &&
    /^Workflow launched in background\. Task ID:\s*([A-Za-z0-9_-]+)/m.exec(rawContent);
  const workflowRun = workflowLaunch && /^Run ID:\s*([A-Za-z0-9_-]+)/m.exec(rawContent);
  const agentId = response.agentId || response.agent_id;
  const hostRunId = response.run_id || response.runId || (workflowRun ? workflowRun[1] : null);
  const hostTaskId =
    response.backgroundTaskId || (workflowLaunch ? workflowLaunch[1] : response.task_id || response.taskId);
  const observedAgentIds =
    input.tool_name === 'Workflow' && hostRunId
      ? workflowAgentIds({ ...run, hostRunId }, workflowJournal(hostRunId, input, journals), work.runs)
      : [];
  const failed = event === 'PostToolUseFailure';
  const runStatus = failed
    ? 'launch-unknown'
    : response.status === 'completed'
      ? 'completed'
      : response.status === 'failed'
        ? 'failed'
        : agentId || hostRunId || hostTaskId
          ? 'running'
          : 'launch-unknown';
  const receipt = operationWorkReceipt(projectRoot, receiptSessionKey, {
    target: targetForWork(work, run),
    expected: { stateId: indexed.state.stateId },
    reference: `hook:${event}:${input.tool_use_id}`,
    event,
    runStatus,
    ...(agentId ? { agentId } : {}),
    ...(hostRunId ? { hostRunId } : {}),
    ...(hostTaskId ? { hostTaskId } : {}),
    ...(observedAgentIds.length ? { observedAgentIds } : {}),
    ...(response.ccg_usage ? { usage: response.ccg_usage } : {}),
  });
  return failed && receipt.changed !== false
    ? run.agentId || run.hostRunId || run.hostTaskId
      ? `Work ${work.taskId}/${work.id}: the host call failed after acceptance; inspect the registered run before retrying`
      : `Work ${work.taskId}/${work.id}: launch acceptance is unknown; inspect ${run.intentRef} before retrying`
    : '';
}

module.exports = {
  inputBasis,
  workTarget,
  readOwnedWork,
  assertWorkMutation,
  bumpWork,
  workWrite,
  ownedWorks,
  workByAgent,
  prepareHostDispatch,
  abandonHostDispatch,
  recordHostEvent,
  operationRegisterWork,
  operationUpdateWork,
  operationWorkReceipt,
  operationHandoffWork,
  operationCleanupWork,
};
