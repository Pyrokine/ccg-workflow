'use strict';

const {
  requireString,
  validateTextContent,
  ARTIFACT_LIMIT,
  REQUIREMENTS_LIMIT,
  validateRequirementsContent,
  fail,
  TaskStateError,
  VALID_ARTIFACTS,
  VALID_SPEC_EVOLUTION,
} = require('./task-state-core.js');
const {
  withStateLock,
  runTaskTransaction,
  jsonContent,
  taskForWrite,
  writeTask,
  ensureRuntimeDirectory,
} = require('./task-state-store.js');
const { assertActiveMutation, bumpTask, withTaskSources } = require('./task-state-model.js');
const { assertWorkMutation, bumpWork, workWrite, inputBasis } = require('./task-state-work.js');
const path = require('path');
const {
  getTaskPath,
  fsyncDirectory,
  validateSpecRef,
  collectSpecContext,
  decisionRequestError,
  decisionContextError,
  readFileBounded,
  escapeXml,
  validateTaskContext,
} = require('./task-utils.js');
const fs = require('fs');
const {
  normalizeContextRefs,
  normalizeInputBaseline,
  taskContractPatch,
  projectInputBasis,
  verifyTaskAcceptance,
} = require('./project-context.js');
const { initializeDocumentUpdates } = require('./task-utils.js');

function sameDecisionQuestion(left, right) {
  return ['question', 'basis', 'change', 'previousDecision'].every((key) => left[key] === right[key]);
}

function decisionRequestPatch(task, request, requirements, gate) {
  let contractChanged = false;
  if ((task.decisionRequest || request.decisionRequest) && requirements !== null) {
    const current = readFileBounded(path.join(task.dir, 'requirements.md'), REQUIREMENTS_LIMIT);
    if (!current.ok || current.truncated) {
      fail('USER_DECISION_UNAVAILABLE', 'Restore the current contract before updating its pending decision');
    }
    contractChanged = current.content !== requirements;
  }
  if (request.decisionRequest !== undefined) {
    if (
      request.decisionRequest &&
      typeof task.gate === 'string' &&
      task.gate.startsWith('user_approval_required:') &&
      gate === task.gate &&
      (contractChanged ||
        !task.decisionRequest ||
        request.decisionRequest.questions.length !== task.decisionRequest.questions.length ||
        !request.decisionRequest.questions.every((item) =>
          task.decisionRequest.questions.some((previous) => sameDecisionQuestion(item, previous))
        ))
    ) {
      fail(
        'USER_DECISION_PENDING',
        'Prepare the replacement choice with an unbound user decision gate; preserve the original receipt identity'
      );
    }
    const continues =
      request.decisionRequest &&
      task.decisionRequest &&
      request.decisionRequest.questions.every((item) =>
        task.decisionRequest.questions.some((previous) => sameDecisionQuestion(previous, item))
      );
    return {
      schemaVersion: 2,
      decisionRequest: request.decisionRequest,
      ...(request.decisionRequest
        ? {
            decisionContext: {
              ...(task.decisionContext || { sessionKey: null, callId: null }),
              revision: continues && task.decisionContext?.revision ? task.decisionContext.revision : task.revision + 1,
            },
          }
        : {}),
    };
  }
  if (!task.decisionRequest) {
    return {};
  }
  const bindsQuestion =
    task.gate === 'user_approval_required' && typeof gate === 'string' && gate.startsWith('user_approval_required:');
  return contractChanged || (gate !== task.gate && !bindsQuestion) ? { decisionRequest: null } : {};
}

function operationCheckpoint(projectRoot, sessionKey, request) {
  const currentPhase = requireString(request, 'currentPhase', 64);
  const nextAction = requireString(request, 'nextAction', 1024);
  const requestedGate =
    request.gate === undefined || request.gate === null ? request.gate : requireString(request, 'gate', 256);
  const progress = validateTextContent(request.progress, 'progress', ARTIFACT_LIMIT, false);
  const title = request.title === undefined ? undefined : requireString(request, 'title', 240);
  if (request.interactionMode !== undefined && !['interactive', 'unattended'].includes(request.interactionMode)) {
    fail('INVALID_REQUEST', 'interactionMode must be interactive or unattended');
  }
  const scope = request.scope === undefined ? undefined : requireString(request, 'scope', 1024);
  const strategy = request.strategy === undefined ? undefined : requireString(request, 'strategy', 80);
  const requirements =
    request.requirements === undefined ? null : validateRequirementsContent(request.requirements, 'requirements');
  if (request.questionTarget && request.target) {
    fail('INVALID_REQUEST', 'A question receipt uses either its task source or its work target');
  }
  let execution;
  if (request.execution !== undefined) {
    const status = requireString(request.execution, 'status', 32);
    if (!['ready', 'waiting', 'stop-requested'].includes(status)) {
      fail('INVALID_REQUEST', 'execution.status must be ready, waiting, or stop-requested');
    }
    execution =
      status === 'ready'
        ? { status }
        : {
            status,
            reason: requireString(request.execution, 'reason', 2048),
            resumeCondition: requireString(request.execution, 'resumeCondition', 2048),
          };
  }
  const readContext = () =>
    request.target
      ? assertWorkMutation(projectRoot, sessionKey, request, request.updateTask === true)
      : assertActiveMutation(projectRoot, sessionKey, request, request.questionTarget);
  const selectTask = ({ task }) => {
    if (request.target && request.updateTask !== true) {
      return null;
    }
    const needsSpecs = task.contract || request.contract || request.acceptanceEvidence !== undefined;
    if (!needsSpecs && request.contextRefs === undefined && request.documentUpdates === undefined) {
      return null;
    }
    return {
      ...task,
      contextRefs: request.contextRefs === undefined ? task.contextRefs : normalizeContextRefs(request.contextRefs),
      specRefs: needsSpecs ? task.specRefs : [],
    };
  };
  return withTaskSources(projectRoot, readContext, selectTask, (context, sources) => {
    const { state, binding, task } = context;
    const gate =
      requestedGate === undefined
        ? request.target && request.updateTask !== true
          ? (context.work.gate ?? null)
          : task.gate
        : requestedGate;
    const decisionError =
      decisionRequestError(request.decisionRequest, gate) || decisionContextError(request.decisionContext);
    if (decisionError) {
      fail('INVALID_REQUEST', decisionError);
    }
    if (
      request.decisionContext !== undefined &&
      (request.decisionRequest !== undefined ||
        request.decisionContext.sessionKey !== sessionKey ||
        gate !== `user_approval_required:${request.decisionContext.callId}`)
    ) {
      fail('INVALID_REQUEST', 'Bind the host question source separately from registering its choices');
    }
    if (
      request.decisionContext !== undefined &&
      (request.decisionContext.revision !== (task.decisionContext?.revision ?? null) ||
        (context.work
          ? !request.decisionContext.target ||
            ['taskId', 'workId', 'runId'].some((key) => request.decisionContext.target[key] !== request.target[key])
          : request.decisionContext.target !== undefined))
    ) {
      fail('INVALID_REQUEST', 'The question source must retain its current request revision and work target');
    }
    if (request.target && request.updateTask !== true) {
      if (
        execution !== undefined ||
        title !== undefined ||
        scope !== undefined ||
        strategy !== undefined ||
        request.contract !== undefined ||
        request.contractChange !== undefined ||
        request.inputBaseline !== undefined ||
        request.acceptanceEvidence !== undefined ||
        request.decisionReceipt !== undefined ||
        requirements !== null ||
        request.decisionRequest !== undefined ||
        request.decisionContext !== undefined ||
        request.interactionMode !== undefined ||
        request.contextRefs !== undefined ||
        request.documentUpdates !== undefined
      ) {
        fail('INVALID_REQUEST', 'Task-level checkpoint fields require updateTask:true and expected.taskRevision');
      }
      const work = bumpWork(context.work);
      Object.assign(work, { currentPhase, nextAction, gate });
      const writes = [workWrite(projectRoot, work)];
      if (progress !== null) {
        work.progressPath = `.ccg/tasks/${task.id}/work/${work.id}.md`;
        writes[0] = workWrite(projectRoot, work);
        writes.push({ path: path.join(projectRoot, work.progressPath), content: progress });
      }
      runTaskTransaction(projectRoot, 'checkpoint', task.id, writes);
      return { state, binding, task, work };
    }
    const nextTask = bumpTask(task, {
      currentPhase,
      nextAction,
      gate,
      ...(title === undefined ? {} : { title }),
      ...(scope === undefined ? {} : { scope }),
      ...(strategy === undefined ? {} : { strategy }),
      ...(requirements !== null && task.decisionSync ? { decisionSync: null } : {}),
      ...(execution === undefined ? {} : { execution }),
      ...(request.interactionMode === undefined ? {} : { interactionMode: request.interactionMode }),
      ...decisionRequestPatch(task, request, requirements, gate),
      ...(request.decisionContext === undefined ? {} : { schemaVersion: 2, decisionContext: request.decisionContext }),
      ...(request.contextRefs === undefined
        ? {}
        : { schemaVersion: 2, contextRefs: normalizeContextRefs(request.contextRefs) }),
      ...(request.documentUpdates === undefined
        ? {}
        : {
            schemaVersion: 2,
            documentUpdates: initializeDocumentUpdates(
              projectRoot,
              request.documentUpdates,
              task.documentUpdates || []
            ),
          }),
      ...taskContractPatch(task, request.contract, request.contractChange),
    });
    if (request.contract !== undefined && nextTask.contract) {
      const ids = new Set(nextTask.contract.acceptance.map((item) => item.id));
      if (nextTask.inputBaseline) {
        nextTask.inputBaseline = Object.fromEntries(
          Object.entries(nextTask.inputBaseline).filter(([id]) => ids.has(id))
        );
      }
      if (nextTask.acceptanceChecks) {
        nextTask.acceptanceChecks = nextTask.acceptanceChecks.filter((item) => ids.has(item.criterionId));
      }
    }
    if (request.inputBaseline !== undefined) {
      nextTask.inputBaseline = normalizeInputBaseline(request.inputBaseline, nextTask.contract);
    }
    const additionalWrites = [];
    if (request.decisionReceipt !== undefined) {
      const record = request.decisionReceipt;
      const content = `\`\`\`ccg-user-decision\n${JSON.stringify(record)}\n\`\`\`\n`;
      readUserDecisions(content);
      if (
        task.gate !== `user_approval_required:${record.callId}` ||
        (task.decisionContext?.callId && record.callId !== task.decisionContext.callId)
      ) {
        fail('USER_DECISION_SOURCE_CHANGED', 'Save the answer only against its registered native question');
      }
      const name = `decision-${require('crypto').createHash('sha256').update(record.callId).digest('hex')}.md`;
      const target = path.join(ensureResearchDirectory(task), name);
      const receiptPath = `.ccg/tasks/${task.id}/research/${name}`;
      const existing = readFileBounded(target, ARTIFACT_LIMIT);
      if (existing.ok && existing.content !== content) {
        fail('USER_DECISION_CONFLICT', 'The saved native question receipt has different content');
      }
      nextTask.schemaVersion = 4;
      nextTask.decisionSync = { callId: record.callId, path: receiptPath };
      additionalWrites.push({
        path: target,
        content: validateTextContent(content, 'decisionReceipt', ARTIFACT_LIMIT, true),
      });
    }
    if (request.acceptanceEvidence !== undefined) {
      const contractContent =
        requirements === null
          ? readFileBounded(path.join(task.dir, 'requirements.md'), REQUIREMENTS_LIMIT)
          : { ok: true, content: requirements };
      if (!contractContent.ok || contractContent.truncated) {
        fail('TASK_CONTRACT_INVALID', 'Read complete requirements before recording acceptance evidence');
      }
      const basis = projectInputBasis(contractContent.content, sources.specs, sources.projectContext, nextTask);
      const works = require('./task-utils.js').listTaskWorks(projectRoot, task.id);
      if (!works.ok) {
        fail(works.code, works.message);
      }
      const references = require('./task-utils.js').acceptanceReferences(projectRoot, nextTask, basis, works.works);
      const recorded = verifyTaskAcceptance(nextTask, request.acceptanceEvidence, basis, false, references);
      nextTask.acceptanceChecks = [
        ...(nextTask.acceptanceChecks || []).filter(
          (item) => !recorded.some((entry) => entry.criterionId === item.criterionId)
        ),
        ...recorded,
      ];
    }
    if (nextTask.contract) {
      const currentRequirements =
        requirements === null
          ? readFileBounded(path.join(task.dir, 'requirements.md'), REQUIREMENTS_LIMIT)
          : { ok: true, content: requirements };
      if (!currentRequirements.ok || currentRequirements.truncated) {
        fail('TASK_CONTRACT_INVALID', 'Restore complete requirements before updating the delivery contract');
      }
      validateTaskContext(
        projectRoot,
        nextTask,
        currentRequirements.content,
        {
          stateRevision: state.revision,
          bindingRevision: binding.revision,
          work: context.work,
        },
        sources
      );
    }
    const writes = [
      ...additionalWrites,
      { path: getTaskPath(projectRoot, task.id), content: jsonContent(taskForWrite(nextTask)) },
    ];
    if (requirements !== null) {
      writes.unshift({ path: path.join(task.dir, 'requirements.md'), content: requirements });
    }
    if (progress !== null) {
      writes.unshift({ path: path.join(task.dir, 'progress.md'), content: progress });
    }
    if (writes.length > 1) {
      runTaskTransaction(projectRoot, 'checkpoint', task.id, writes);
    } else {
      writeTask(projectRoot, nextTask);
    }
    return { state, binding, task: nextTask };
  });
}

const USER_DECISION_RECORD = /(?:^|\n)```ccg-user-decision\n([^\n]+)\n```/g;

function readUserDecisions(content, taskDir) {
  const records = [...String(content || '').matchAll(USER_DECISION_RECORD)].map((match) => {
    let decision;
    try {
      decision = JSON.parse(match[1]);
    } catch {
      fail('USER_DECISION_INVALID', 'Restore the user decision record before asking another question');
    }
    if (
      decision?.source !== 'AskUserQuestion' ||
      !Array.isArray(decision.answers) ||
      !decision.answers.length ||
      decision.answers.some((answer) => typeof answer.question !== 'string' || typeof answer.answer !== 'string') ||
      decisionRequestError(decision.decisionRequest) ||
      (decision.requestRevision !== undefined &&
        (!Number.isSafeInteger(decision.requestRevision) || decision.requestRevision < 1))
    ) {
      fail('USER_DECISION_INVALID', 'User decision record has an invalid structure');
    }
    return decision;
  });
  if (taskDir) {
    const directory = path.join(taskDir, 'research');
    let files = [];
    try {
      const stat = fs.lstatSync(directory);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        fail(
          'USER_DECISION_HISTORY_UNAVAILABLE',
          'Restore the task research directory before checking saved decisions'
        );
      }
      files = fs
        .readdirSync(directory, { withFileTypes: true })
        .filter((entry) => /^decision-[a-f0-9]{64}\.md$/.test(entry.name));
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        throw error;
      }
    }
    for (const file of files) {
      const archived = require('./task-utils.js').readTaskDocument(
        taskDir,
        `research/${file.name}`,
        ARTIFACT_LIMIT,
        true
      );
      if (!archived.ok || archived.truncated) {
        fail('USER_DECISION_HISTORY_UNAVAILABLE', `Read the complete archived decisions at research/${file.name}`);
      }
      const entries = readUserDecisions(archived.content);
      if (
        entries.length !== 1 ||
        typeof entries[0].callId !== 'string' ||
        !entries[0].callId ||
        file.name !== `decision-${require('crypto').createHash('sha256').update(entries[0].callId).digest('hex')}.md`
      ) {
        fail('USER_DECISION_INVALID', `Native decision archive identity is invalid: research/${file.name}`);
      }
      records.push(entries[0]);
    }
  }
  const seen = new Map();
  return records.filter((record) => {
    if (!record.callId) {
      return true;
    }
    const previous = seen.get(record.callId);
    if (previous && JSON.stringify(previous) !== JSON.stringify(record)) {
      fail('USER_DECISION_CONFLICT', 'Saved user decision copies disagree for the same native question');
    }
    seen.set(record.callId, record);
    return !previous;
  });
}

function decisionText(value) {
  return value.trim().replace(/\s+/g, ' ');
}

function pendingQuestionRequest(snapshot, questions, required) {
  const content = snapshot.documents.requirements;
  if (snapshot.task.decisionSync) {
    fail(
      'USER_DECISION_REQUIRES_SYNC',
      `Read ${snapshot.task.decisionSync.path} and synchronize its effective scope before asking another question`
    );
  }
  const previous = readUserDecisions(content, snapshot.task.dir);
  const contract = content.replace(USER_DECISION_RECORD, '');
  const pending = snapshot.task.decisionRequest;
  if (
    !Array.isArray(questions) ||
    !questions.length ||
    questions.some((item) => typeof item?.question !== 'string' || !item.question.trim())
  ) {
    fail('USER_DECISION_UNAVAILABLE', 'Provide the actual questions before checking their decision basis');
  }
  const selected = [];
  for (const item of questions) {
    const question = decisionText(item.question);
    const declaration = pending?.questions.find((entry) => decisionText(entry.question) === question);
    if (pending && !declaration) {
      fail('USER_DECISION_SOURCE_CHANGED', 'The question differs from the recorded pending choice');
    }
    const sameChange =
      declaration &&
      previous.some((record) =>
        record.decisionRequest?.questions.some(
          (entry) =>
            decisionText(entry.question) === question &&
            decisionText(entry.basis) === decisionText(declaration.basis) &&
            decisionText(entry.change) === decisionText(declaration.change) &&
            entry.previousDecision === declaration.previousDecision
        )
      );
    const sameQuestion = previous.some((record) =>
      record.answers.some((answer) => decisionText(answer.question) === question)
    );
    const priorQuestions = previous
      .flatMap((record) => record.decisionRequest?.questions || [])
      .filter((entry) => decisionText(entry.question) === question);
    const changedBasis =
      declaration &&
      priorQuestions.length > 0 &&
      priorQuestions.every((entry) => decisionText(entry.basis) !== decisionText(declaration.basis));
    const newContractChoice = declaration && contract.includes(declaration.change.trim());
    if (sameChange || (sameQuestion && !declaration?.previousDecision && !changedBasis && !newContractChoice)) {
      fail(
        'USER_DECISION_ALREADY_ANSWERED',
        'Reuse the saved user decision and continue its approved work. A new call id, gate, phase or candidate does not create a new decision. Remove answered items from a mixed question batch'
      );
    }
    if (declaration) {
      const priorDecision =
        declaration.previousDecision && previous.find((record) => record.callId === declaration.previousDecision);
      const basis = declaration.basis.trim();
      const savedBasis = previous.some((record) =>
        record.answers.some((answer) =>
          [answer.question, answer.answer, answer.scope].some(
            (value) => typeof value === 'string' && value.includes(basis)
          )
        )
      );
      if (!content.includes(basis) && !savedBasis) {
        fail(
          'USER_DECISION_BASIS_CHANGED',
          'Read the current requirements and saved decisions; quote an existing basis for the unresolved choice'
        );
      }
      if (declaration.previousDecision && (!priorDecision || !contract.includes(declaration.change.trim()))) {
        fail(
          'USER_DECISION_SOURCE_CHANGED',
          'Record the user request to reconsider in the current contract and reference its real previous receipt'
        );
      }
      selected.push(declaration);
    }
  }
  if (!pending && required) {
    fail(
      'USER_DECISION_REQUIRED',
      'Continue within the current contract and existing user decisions. For an unresolved user choice, checkpoint decisionRequest.questions with the exact question, a quoted requirements or saved-receipt basis and the changed boundary. Reopening a gate alone does not justify asking'
    );
  }
  return pending ? { questions: selected } : null;
}

function settledQuestionChanges(task, questions) {
  if (!task.decisionRequest) {
    return { gate: null };
  }
  const answered = new Set((questions || []).map((item) => decisionText(item.question)));
  const remaining = task.decisionRequest.questions.filter((item) => !answered.has(decisionText(item.question)));
  return {
    gate: remaining.length ? 'user_approval_required' : null,
    decisionRequest: remaining.length ? { questions: remaining } : null,
  };
}

function checkpointQuestion(projectRoot, sessionKey, snapshot, changes) {
  const { resolution, task } = snapshot;
  const work = resolution.work;
  const owner = work ? work.claimSessionKey || work.ownerSessionKey : sessionKey;
  return operationCheckpoint(projectRoot, owner, {
    currentPhase: task.currentPhase,
    nextAction: task.nextAction,
    gate: task.gate,
    ...(resolution.questionTarget ? { questionTarget: resolution.questionTarget } : {}),
    ...(work
      ? {
          target: resolution.target,
          updateTask: true,
          expected: { stateId: resolution.stateId, workRevision: work.revision, taskRevision: task.revision },
        }
      : {
          expected: {
            stateId: resolution.stateId,
            stateRevision: resolution.stateRevision,
            bindingRevision: resolution.bindingRevision,
            activeTaskId: resolution.activeTaskId,
            taskRevision: task.revision,
          },
        }),
    ...changes,
  });
}

function questionAnswers(input) {
  const response = input.tool_response;
  if (
    response &&
    typeof response === 'object' &&
    !Array.isArray(response) &&
    ((response.response !== undefined && response.response !== null && response.response !== '') ||
      (response.followUp !== undefined && response.followUp !== null && response.followUp !== false))
  ) {
    fail(
      'USER_DECISION_REQUIRES_SYNC',
      'Save the scope and limits from the complete response or follow-up request with checkpoint requirements'
    );
  }
  let answers = response && typeof response === 'object' && !Array.isArray(response) ? response.answers : null;
  if (!answers) {
    const text =
      typeof response === 'string'
        ? response
        : Array.isArray(response?.content)
          ? response.content
              .filter((item) => item.type === 'text')
              .map((item) => item.text)
              .join('\n')
          : '';
    const prefix = text.match(/^(?:Your questions have been answered:|The user answered:)/)?.[0];
    if (prefix) {
      const suffix = [
        '. You can now continue with these answers in mind.',
        '. Read the answers carefully — they may request clarification, changes, or that you not proceed — and follow what they actually say.',
      ].find((value) => text.trimEnd().endsWith(value));
      const pairs = /"((?:\\.|[^"\\])*)"\s*=\s*"((?:\\.|[^"\\])*)"/g;
      const body = suffix ? text.trimEnd().slice(prefix.length, -suffix.length).trim() : '';
      if (!suffix || !body || body.replace(pairs, '').replace(/[\s,]/g, '')) {
        fail(
          'USER_DECISION_REQUIRES_SYNC',
          'Save the scope and limits from the complete native answer with checkpoint requirements'
        );
      }
      answers = Object.fromEntries(
        [...body.matchAll(pairs)].map((match) => [JSON.parse(`"${match[1]}"`), JSON.parse(`"${match[2]}"`)])
      );
    }
  }
  const questions = input.tool_input?.questions;
  if (
    !Array.isArray(questions) ||
    !questions.length ||
    !answers ||
    typeof answers !== 'object' ||
    Array.isArray(answers)
  ) {
    fail(
      'USER_DECISION_UNAVAILABLE',
      'Save the actual user answer in requirements before continuing; no decision was recorded'
    );
  }
  return questions.flatMap((item) => {
    const answer = answers[item.question];
    const annotation = response && typeof response === 'object' ? response.annotations?.[item.question] : undefined;
    if (
      (answer === undefined || answer === '') &&
      annotation?.unanswered === 'dismissed' &&
      Object.entries(annotation).every(([key, value]) => key === 'unanswered' || value === '')
    ) {
      return [];
    }
    if (
      typeof item.question !== 'string' ||
      typeof answer !== 'string' ||
      !answer.trim() ||
      !Array.isArray(item.options) ||
      item.options.some((option) => typeof option.label !== 'string' || typeof option.description !== 'string')
    ) {
      fail(
        'USER_DECISION_UNAVAILABLE',
        'The user answer is incomplete; preserve the current contract and synchronize the actual decision'
      );
    }
    const hasAnnotation =
      annotation !== undefined &&
      (!annotation ||
        typeof annotation !== 'object' ||
        Array.isArray(annotation) ||
        Object.values(annotation).some((value) => typeof value !== 'string' || value.length > 0));
    if (
      !item.options.some((option) => option.label === answer) ||
      hasAnnotation ||
      item.options.some((option) => option.preview !== undefined && option.preview !== '')
    ) {
      fail(
        'USER_DECISION_REQUIRES_SYNC',
        'Save the scope and limits from the actual free-text answer, annotation, or preview with checkpoint requirements; keep credentials and unrelated data out of the contract'
      );
    }
    return [
      {
        question: item.question,
        answer,
        scope: item.options.find((option) => option.label === answer).description,
      },
    ];
  });
}

function questionDecisionRecord(snapshot, callId, answers, pending) {
  const decisionRequest = pending && {
    questions: pending.questions.filter((item) =>
      answers.some((answer) => decisionText(answer.question) === decisionText(item.question))
    ),
  };
  const record = {
    source: 'AskUserQuestion',
    callId,
    answers,
    ...(decisionRequest ? { decisionRequest } : {}),
    ...(decisionRequest && Number.isSafeInteger(snapshot.task.decisionContext?.revision)
      ? { requestRevision: snapshot.task.decisionContext.revision }
      : {}),
  };
  return record;
}

function questionDecisionContent(snapshot, callId, answers, pending) {
  const record = questionDecisionRecord(snapshot, callId, answers, pending);
  return `${snapshot.documents.requirements.trimEnd()}\n\n\`\`\`ccg-user-decision\n${JSON.stringify(record)}\n\`\`\`\n`;
}

function validateQuestionDecisionCapacity(snapshot, input, pending) {
  const questions = input.tool_input.questions;
  if (questions.some((item) => item.options.some((option) => option.preview !== undefined && option.preview !== ''))) {
    return;
  }
  const candidates = questions.map((item) =>
    item.options.map((option) => ({ question: item.question, answer: option.label, scope: option.description }))
  );
  for (const encode of [JSON.stringify, (answer) => escapeXml(JSON.stringify(answer))]) {
    const answers = candidates.map((options) =>
      options.reduce((largest, answer) =>
        Buffer.byteLength(encode(answer), 'utf8') > Buffer.byteLength(encode(largest), 'utf8') ? answer : largest
      )
    );
    try {
      validateRequirementsContent(
        questionDecisionContent(snapshot, input.tool_use_id, answers, pending),
        'requirements'
      );
    } catch (error) {
      if (!(error instanceof TaskStateError) || error.code !== 'INVALID_REQUEST') {
        throw error;
      }
      validateTextContent(
        `\`\`\`ccg-user-decision\n${JSON.stringify(questionDecisionRecord(snapshot, input.tool_use_id, answers, pending))}\n\`\`\`\n`,
        'decisionReceipt',
        ARTIFACT_LIMIT,
        true
      );
    }
  }
}

function recordQuestionDecision(projectRoot, sessionKey, snapshot, input) {
  if (input.tool_input?.metadata?.source === 'stop-that-shit:mode-choice-v1' || snapshot.resolution.kind === 'none') {
    return false;
  }
  if (snapshot.kind !== 'ok' || snapshot.resolution.kind !== 'active') {
    fail('USER_DECISION_UNAVAILABLE', 'Resolve the source task before saving its user decision');
  }
  const callId = typeof input.tool_use_id === 'string' && input.tool_use_id ? input.tool_use_id : null;
  const gate = callId ? `user_approval_required:${callId}` : null;
  if (input.hook_event_name === 'PostToolUseFailure') {
    if (gate !== null && snapshot.task.gate === gate) {
      checkpointQuestion(
        projectRoot,
        sessionKey,
        snapshot,
        settledQuestionChanges(snapshot.task, input.tool_input?.questions || snapshot.task.decisionRequest?.questions)
      );
      return 'dismissed';
    }
    return false;
  }
  const content = snapshot.documents.requirements;
  const previous = readUserDecisions(content, snapshot.task.dir);
  const existing = callId && previous.find((item) => item.callId === callId);
  if (existing) {
    if (JSON.stringify(existing.answers) !== JSON.stringify(questionAnswers(input))) {
      fail('USER_DECISION_CONFLICT', 'This question receipt conflicts with its recorded user answer');
    }
    return false;
  }
  if (gate === null || snapshot.task.gate !== gate) {
    if (snapshot.task.gate === 'user_approval_required') {
      fail(
        'USER_DECISION_REQUIRES_SYNC',
        'The host question identity was not registered; save the actual scope and limits with checkpoint requirements'
      );
    }
    if (typeof snapshot.task.gate === 'string' && snapshot.task.gate.startsWith('user_approval_required:')) {
      fail(
        'USER_DECISION_SOURCE_CHANGED',
        'A different question is pending; synchronize the late answer without replacing the current decision'
      );
    }
    return false;
  }
  if (snapshot.task.decisionRequest === null) {
    fail(
      'USER_DECISION_SOURCE_CHANGED',
      'The pending decision was cleared; synchronize the late answer with the current contract'
    );
  }
  const pending = pendingQuestionRequest(snapshot, input.tool_input?.questions, false);
  const answers = questionAnswers(input);
  let answerChanges = {};
  if (answers.length) {
    const content = questionDecisionContent(snapshot, callId, answers, pending);
    try {
      validateRequirementsContent(content, 'requirements');
      answerChanges = { requirements: content };
    } catch (error) {
      if (!(error instanceof TaskStateError) || error.code !== 'INVALID_REQUEST') {
        throw error;
      }
      answerChanges = { decisionReceipt: questionDecisionRecord(snapshot, callId, answers, pending) };
    }
  }
  checkpointQuestion(projectRoot, sessionKey, snapshot, {
    ...answerChanges,
    ...settledQuestionChanges(snapshot.task, input.tool_input.questions),
  });
  return answerChanges.decisionReceipt ? 'archived' : answers.length ? 'answered' : 'dismissed';
}

function operationUpdateRequirements(projectRoot, sessionKey, request) {
  const content = validateRequirementsContent(request.content, 'content');
  const readContext = () =>
    request.target
      ? assertWorkMutation(projectRoot, sessionKey, request, true)
      : assertActiveMutation(projectRoot, sessionKey, request);
  const selectTask = ({ task }) => task.contract && task;
  return withTaskSources(projectRoot, readContext, selectTask, ({ state, binding, task }, sources) => {
    const nextTask = bumpTask(task, {
      ...decisionRequestPatch(task, {}, content, task.gate),
      ...(task.decisionSync ? { decisionSync: null } : {}),
    });
    validateTaskContext(
      projectRoot,
      nextTask,
      content,
      {
        stateRevision: state.revision,
        bindingRevision: binding.revision,
      },
      sources
    );
    runTaskTransaction(projectRoot, 'update-requirements', task.id, [
      { path: path.join(task.dir, 'requirements.md'), content },
      { path: getTaskPath(projectRoot, task.id), content: jsonContent(taskForWrite(nextTask)) },
    ]);
    return { state, binding, task: nextTask };
  });
}

function ensureResearchDirectory(task) {
  const researchDir = path.join(task.dir, 'research');
  try {
    if (!fs.existsSync(researchDir)) {
      fs.mkdirSync(researchDir, { mode: 0o700 });
      fsyncDirectory(task.dir);
    }
    const stat = fs.lstatSync(researchDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      fail('PATH_INVALID', 'Task research path must be a regular directory');
    }
    const taskReal = fs.realpathSync(task.dir);
    const researchReal = fs.realpathSync(researchDir);
    const relative = path.relative(taskReal, researchReal);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      fail('PATH_INVALID', 'Task research path escapes the task directory');
    }
    return researchDir;
  } catch (error) {
    if (error instanceof TaskStateError) {
      throw error;
    }
    fail(
      'IO_ERROR',
      `Cannot prepare task research directory: ${error instanceof Error ? error.message : String(error)}`,
      null,
      3
    );
  }
}

function resolveArtifactPath(task, request) {
  const kind = requireString(request, 'kind', 64);
  if (VALID_ARTIFACTS.has(kind)) {
    const directory = request.target
      ? ensureRuntimeDirectory(
          path.resolve(task.dir, '../../..'),
          `.ccg/tasks/${task.id}/work/${request.target.workId}`
        )
      : task.dir;
    return path.join(directory, VALID_ARTIFACTS.get(kind));
  }
  if (kind === 'temporary') {
    if (!request.target) {
      fail('INVALID_REQUEST', 'Temporary files require an explicit work target');
    }
    const name = requireString(request, 'name', 80);
    if (!/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(name) || name.includes('..')) {
      fail('INVALID_REQUEST', 'Temporary artifact name must be a safe filename');
    }
    const directory = ensureRuntimeDirectory(path.resolve(task.dir, '../../..'), `.ccg/tasks/${task.id}/tmp`);
    return path.join(directory, name);
  }
  if (kind === 'research') {
    const name = requireString(request, 'name', 80);
    if (!/^[a-z0-9]+(?:[._-][a-z0-9]+)*\.md$/.test(name) || name.includes('..')) {
      fail('INVALID_REQUEST', 'research artifact name must be a safe Markdown filename');
    }
    const directory = request.target
      ? ensureRuntimeDirectory(
          path.resolve(task.dir, '../../..'),
          `.ccg/tasks/${task.id}/work/${request.target.workId}`
        )
      : ensureResearchDirectory(task);
    return path.join(directory, name);
  }
  fail('INVALID_REQUEST', 'kind must be analysis, plan, review, or research');
}

function operationWriteArtifact(projectRoot, sessionKey, request) {
  const content = validateTextContent(request.content, 'content', ARTIFACT_LIMIT, true);
  const summary =
    request.summary === undefined
      ? content
          .split('\n')
          .find((line) => line.trim())
          ?.slice(0, 240)
      : requireString(request, 'summary', 1024);
  const readContext = () =>
    request.target
      ? assertWorkMutation(projectRoot, sessionKey, request, false)
      : assertActiveMutation(projectRoot, sessionKey, request);
  const selectTask = ({ task }) => task.contract && task;
  return withTaskSources(projectRoot, readContext, selectTask, (context, sources) => {
    const { state, binding, task } = context;
    const target = resolveArtifactPath(task, request);
    if (
      /^decision-[a-f0-9]{64}\.md$/.test(path.basename(target)) &&
      path.dirname(target) === path.join(task.dir, 'research')
    ) {
      fail('ARTIFACT_RESERVED', 'Native decision receipt archives are retained by the question controller');
    }
    const relativePath = path.relative(projectRoot, target).replace(/\\/g, '/');
    const entry = {
      path: relativePath,
      kind: request.kind,
      summary,
      status: request.status || 'available',
      ...(task.contract
        ? { inputBasis: inputBasis(projectRoot, task, sources), inputBaseline: task.inputBaseline || {} }
        : {}),
    };
    const writes = [{ path: target, content }];
    if (context.work) {
      const work = bumpWork(context.work);
      if (request.kind === 'temporary') {
        if (
          fs.existsSync(target) &&
          !work.materials.some((material) => material.path === relativePath && material.createdByController)
        ) {
          fail('ARTIFACT_EXISTS', 'Temporary material already exists outside this work');
        }
        const material = {
          path: relativePath,
          purpose: requireString(request, 'purpose', 1024),
          rebuildable: request.rebuildable === true,
          consumers: Array.isArray(request.consumers) ? request.consumers : [],
          evidenceRef: request.evidenceRef || null,
          createdByController: true,
          status: 'available',
        };
        work.materials = [...work.materials.filter((item) => item.path !== relativePath), material];
      } else {
        work.artifacts = [
          ...work.artifacts.filter((item) => item.path !== relativePath),
          { ...entry, inputBasis: work.inputBasis },
        ];
      }
      writes.push(workWrite(projectRoot, work));
      runTaskTransaction(projectRoot, 'write-artifact', task.id, writes);
      return { state, binding, task, work, path: relativePath };
    }
    const nextTask = bumpTask(task, {
      artifactIndex: [...(task.artifactIndex || []).filter((item) => item.path !== relativePath), entry],
    });
    writes.push({ path: getTaskPath(projectRoot, task.id), content: jsonContent(taskForWrite(nextTask)) });
    runTaskTransaction(projectRoot, 'write-artifact', task.id, writes);
    return { state, binding, task: nextTask, path: relativePath };
  });
}

function operationLinkSpec(projectRoot, sessionKey, request) {
  const specRef = request.specRef;
  return withStateLock(projectRoot, () => {
    const { state, binding, task } = request.target
      ? assertWorkMutation(projectRoot, sessionKey, request, true)
      : assertActiveMutation(projectRoot, sessionKey, request);
    const validated = validateSpecRef(projectRoot, specRef, { requireSection: true });
    if (!validated.ok) {
      fail(validated.code, validated.message);
    }
    const duplicate = task.specRefs.some(
      (ref) => ref.path === validated.ref.path && ref.section === validated.ref.section
    );
    if (duplicate) {
      return { state, binding, task, linked: false };
    }
    if (task.specRefs.length >= 32) {
      fail('INVALID_REQUEST', 'A task may link at most 32 spec sections');
    }
    const specRefs = [...task.specRefs, validated.ref];
    const collected = collectSpecContext(projectRoot, specRefs, 'all');
    if (!collected.ok) {
      fail(collected.code, collected.message);
    }
    const nextTask = bumpTask(task, { specRefs });
    validateTaskContext(projectRoot, nextTask, undefined, {
      stateRevision: state.revision,
      bindingRevision: binding.revision,
    });
    writeTask(projectRoot, nextTask);
    return { state, binding, task: nextTask, linked: true };
  });
}

function operationUnlinkSpec(projectRoot, sessionKey, request) {
  const specPath = requireString(request, 'path', 1024).replace(/\\/g, '/');
  const section = requireString(request, 'section', 240);
  return withStateLock(projectRoot, () => {
    const { state, binding, task } = request.target
      ? assertWorkMutation(projectRoot, sessionKey, request, true)
      : assertActiveMutation(projectRoot, sessionKey, request);
    const specRefs = task.specRefs.filter((ref) => !(ref.path === specPath && ref.section === section));
    if (specRefs.length === task.specRefs.length) {
      return { state, binding, task, unlinked: false };
    }
    const nextTask = bumpTask(task, { specRefs });
    validateTaskContext(projectRoot, nextTask, undefined, {
      stateRevision: state.revision,
      bindingRevision: binding.revision,
    });
    writeTask(projectRoot, nextTask);
    return { state, binding, task: nextTask, unlinked: true };
  });
}

function operationSetSpecEvolution(projectRoot, sessionKey, request) {
  const value = requireString(request, 'value', 32);
  if (!VALID_SPEC_EVOLUTION.has(value)) {
    fail('INVALID_REQUEST', 'value is not a valid spec evolution result');
  }
  return withStateLock(projectRoot, () => {
    const { state, binding, task } = request.target
      ? assertWorkMutation(projectRoot, sessionKey, request, true)
      : assertActiveMutation(projectRoot, sessionKey, request);
    if (task.specEvolution === value) {
      return { state, binding, task, changed: false };
    }
    const nextTask = bumpTask(task, { specEvolution: value });
    writeTask(projectRoot, nextTask);
    return { state, binding, task: nextTask, changed: true };
  });
}

module.exports = {
  checkpointQuestion,
  pendingQuestionRequest,
  validateQuestionDecisionCapacity,
  readUserDecisions,
  recordQuestionDecision,
  operationCheckpoint,
  operationUpdateRequirements,
  operationWriteArtifact,
  operationLinkSpec,
  operationUnlinkSpec,
  operationSetSpecEvolution,
};
