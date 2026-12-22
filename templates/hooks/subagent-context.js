#!/usr/bin/env node
// CCG Task Context Hook — PreToolUse (Bash|Agent|Edit|Write|EnterPlanMode matcher)
// 刷新普通工具的任务要求，向 Agent prompt 和 wrapper stdin 注入任务上下文

'use strict';

const {
  findProjectRoot,
  readHookInput,
  deriveSessionKey,
  buildTaskSnapshot,
  readHookConfig,
  renderInteractionPolicy,
  renderTaskSnapshot,
  renderAuthorityUpdate,
  renderPlanningPolicy,
  renderResolution,
  findCodeagentWrapperCalls,
  injectIntoQuotedHeredoc,
  outputHook,
  escapeXml,
} = require('./task-utils.js');
const { fail } = require('./task-state-core.js');
const { prepareHostDispatch, abandonHostDispatch, recordHostEvent } = require('./task-state-work.js');
const {
  checkpointQuestion,
  pendingQuestionRequest,
  validateQuestionDecisionCapacity,
} = require('./task-state-artifacts.js');

const ROLE_FILE_MAP = {
  reviewer: 'review',
  analyzer: 'research',
  debugger: 'debug',
  tester: 'review',
  architect: 'implement',
  optimizer: 'implement',
  frontend: 'implement',
  builder: 'implement',
};

const AGENT_NAME_PATTERNS = [
  { pattern: /review|check|audit|qa/i, role: 'review' },
  { pattern: /research|scout|explore|analy|plan/i, role: 'research' },
  { pattern: /debug|diagnos/i, role: 'debug' },
  { pattern: /dev|builder|fix|impl|architect|frontend|optimizer/i, role: 'implement' },
];

let protectExecution = false;
let pendingDispatch;

function denyTool(code, message, additionalContext) {
  if (pendingDispatch) {
    const pending = pendingDispatch;
    pendingDispatch = null;
    try {
      abandonHostDispatch(pending.root, pending.sessionKey, pending.dispatch, pending.callId);
    } catch (error) {
      message += `; dispatch recovery required: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  outputHook('PreToolUse', additionalContext, {
    permissionDecision: 'deny',
    permissionDecisionReason: `${code}: ${message}`,
  });
}

function explicitRole(value) {
  const match = String(value || '').match(
    /(?:^|\n|\s)CCG_ROLE\s*[:=]\s*(?<role>research|implement|review|debug)(?:\s|$)/i
  );
  return match ? match[1].toLowerCase() : null;
}

function detectRole(isCodeagentCall, command, toolInput) {
  const explicit = explicitRole(isCodeagentCall ? command : toolInput.prompt);
  if (explicit) {
    return explicit;
  }

  if (isCodeagentCall) {
    const roleMatch = command.match(/ROLE_FILE\s*:\s*[^\n\r]*[/\\](?<role>[\w-]+)\.md/i);
    return roleMatch ? ROLE_FILE_MAP[roleMatch[1].toLowerCase()] || 'all' : 'all';
  }

  const agentName = String(toolInput.name || toolInput.subagent_type || '');
  for (const { pattern, role } of AGENT_NAME_PATTERNS) {
    if (pattern.test(agentName)) {
      return role;
    }
  }
  // A generic Agent has no reliable role label. Supplying every linked section
  // is preferable to silently omitting role-scoped authority from its prompt.
  return 'all';
}

function injectOrdinaryContext(input) {
  const cwd = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const root = findProjectRoot(cwd);
  if (!root) {
    const policy = renderInteractionPolicy(readHookConfig().interactionMode);
    if (policy) {
      outputHook('PreToolUse', policy);
    }
    return;
  }
  const sessionKey = deriveSessionKey('claude', input.session_id);
  let snapshot = buildTaskSnapshot(root, { mode: 'authority', role: 'all', sessionKey, agentId: input.agent_id });
  if (input.agent_id && !snapshot.resolution.work) {
    recordHostEvent(root, sessionKey, { ...input, hook_event_name: 'PreToolUse' });
    snapshot = buildTaskSnapshot(root, { mode: 'authority', role: 'all', sessionKey, agentId: input.agent_id });
  }
  if (
    snapshot.resolution.kind === 'none' &&
    snapshot.interactionMode !== 'unattended' &&
    !snapshot.projectContext?.rules.length &&
    !snapshot.projectContext?.sources.length &&
    !snapshot.projectError
  ) {
    return;
  }
  if (
    input.agent_id &&
    ['Edit', 'Write'].includes(input.tool_name) &&
    snapshot.resolution.work &&
    (snapshot.task?.status !== 'open' ||
      snapshot.task?.execution?.status === 'stop-requested' ||
      ['completed', 'cancelled'].includes(snapshot.resolution.work.status))
  ) {
    denyTool(
      'WORK_WRITES_STOPPED',
      'Save the checkpoint and continue only after an authorized new run',
      renderTaskSnapshot(snapshot, 'authority', 'all')
    );
    return;
  }
  outputHook('PreToolUse', renderAuthorityUpdate(root, snapshot, sessionKey, false, input.agent_id));
}

function injectQuestionContext(input) {
  if (input.tool_input?.metadata?.source === 'stop-that-shit:mode-choice-v1' || input.permission_mode === 'plan') {
    return;
  }
  const root = findProjectRoot(input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd());
  const sessionKey = deriveSessionKey('claude', input.session_id);
  const options = { mode: 'authority', role: 'all', sessionKey, agentId: input.agent_id };
  let snapshot = root
    ? buildTaskSnapshot(root, options)
    : { kind: 'ok', resolution: { kind: 'none' }, interactionMode: readHookConfig().interactionMode };
  if (!root && snapshot.interactionMode !== 'unattended') {
    return;
  }
  const context = renderTaskSnapshot(snapshot, 'authority', 'all');
  if (snapshot.kind !== 'ok') {
    denyTool(
      snapshot.code || snapshot.resolution.code || 'USER_DECISION_UNAVAILABLE',
      snapshot.message || snapshot.resolution.message || 'Restore readable task state before asking',
      context
    );
    return;
  }
  if (snapshot.interactionMode === 'unattended') {
    denyTool(
      'UNATTENDED_INTERACTION',
      'Continue authorized work using lookup, verification, reasonable defaults and technical judgment. ' +
        'For a genuine user-only input or permission gap, report the specific blocker without a modal question; ' +
        'record it in the affected work blockedOn and continue independent authorized work. ' +
        'Set execution.waiting only when all authorized work is blocked. Preserve user limits, withdrawal and stop requests; ' +
        'this denial grants no action permission.',
      context
    );
    return;
  }
  if (snapshot.resolution.kind !== 'active') {
    outputHook('PreToolUse', context);
    return;
  }
  const gate = snapshot.task.gate;
  const callId = typeof input.tool_use_id === 'string' ? input.tool_use_id : '';
  if (
    typeof gate === 'string' &&
    gate.startsWith('user_approval_required:') &&
    gate !== `user_approval_required:${callId}`
  ) {
    denyTool(
      'USER_DECISION_PENDING',
      'The source task already has a pending user question; consume its answer before asking another one',
      context
    );
    return;
  }
  const pendingGate = `user_approval_required:${callId}`;
  try {
    const pending = pendingQuestionRequest(
      snapshot,
      input.tool_input?.questions,
      (input.permission_mode === 'bypassPermissions' && gate !== 'spec_artifacts_must_be_tracked') ||
        snapshot.task.decisionRequest !== undefined
    );
    if (callId && [pendingGate, 'user_approval_required', 'spec_artifacts_must_be_tracked'].includes(gate)) {
      validateQuestionDecisionCapacity(snapshot, input, pending);
    }
  } catch (error) {
    denyTool(error.code || 'USER_DECISION_UNAVAILABLE', error.message, context);
    return;
  }
  if (
    (gate === 'user_approval_required' ||
      gate === 'spec_artifacts_must_be_tracked' ||
      (gate === pendingGate && snapshot.task.decisionContext?.callId !== callId)) &&
    callId &&
    Buffer.byteLength(pendingGate, 'utf8') <= 256
  ) {
    const work = snapshot.resolution.work;
    checkpointQuestion(root, sessionKey, snapshot, {
      gate: pendingGate,
      decisionContext: {
        revision: snapshot.task.decisionContext?.revision ?? null,
        sessionKey: work ? work.claimSessionKey || work.ownerSessionKey : sessionKey,
        callId,
        ...(work ? { target: snapshot.resolution.target } : {}),
      },
    });
    snapshot = buildTaskSnapshot(root, options);
  }
  outputHook('PreToolUse', renderTaskSnapshot(snapshot, 'authority', 'all'));
}

function assertDispatchReady(snapshot, callId) {
  if (snapshot.resolution.kind !== 'active') {
    return;
  }
  if (snapshot.task.status !== 'open') {
    fail('TASK_NOT_OPEN', 'The source task ended before dispatch');
  }
  if (snapshot.task.execution?.status === 'stop-requested') {
    fail('TASK_STOP_REQUESTED', 'New dispatch is disabled while stopping');
  }
  const work = snapshot.resolution.work;
  if (!work && callId) {
    fail('WORK_TARGET_REQUIRED', 'Resolve and register the current source work before dispatch');
  }
  const run = work?.runs.at(-1);
  if (run?.stopConfirmation || run?.status === 'stop-requested') {
    fail('WORK_RUN_UNRESOLVED', 'Dispatch requires a current run that is not stopping or stopped');
  }
}

function main() {
  const input = readHookInput();
  if (input.tool_name === 'AskUserQuestion') {
    protectExecution = true;
    injectQuestionContext(input);
    return;
  }
  if (input.tool_name === 'EnterPlanMode') {
    const policy = renderPlanningPolicy(input.permission_mode);
    if (policy) {
      denyTool(
        'CCG_YOLO_PLANNING',
        'Use CCG planning and continue authorized work in bypassPermissions. ' +
          'Native planning remains available through the user permission-mode control.',
        policy
      );
    }
    return;
  }
  const toolInput = input.tool_input || {};
  const command = typeof toolInput.command === 'string' ? toolInput.command : '';
  const isCodeagentCall = input.tool_name === 'Bash' && findCodeagentWrapperCalls(command).length > 0;
  const isAgentSpawn = input.tool_name === 'Agent' && typeof toolInput.prompt === 'string';
  const isMessage = input.tool_name === 'SendMessage' && typeof toolInput.message === 'string';
  const isWorkflow = input.tool_name === 'Workflow';
  const isStop = input.tool_name === 'TaskStop';
  if (!isCodeagentCall && !isAgentSpawn && !isMessage && !isWorkflow && !isStop) {
    if (['Bash', 'Edit', 'Write'].includes(input.tool_name)) {
      injectOrdinaryContext(input);
    }
    return;
  }
  protectExecution = !isMessage && !isStop;

  const cwd = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const root = findProjectRoot(cwd);
  if (!root) {
    return;
  }

  const role = detectRole(
    isCodeagentCall,
    command,
    isMessage ? { ...toolInput, prompt: toolInput.message } : toolInput
  );
  const sessionKey = deriveSessionKey('claude', input.session_id);
  if (isCodeagentCall) {
    const checked = injectIntoQuotedHeredoc(command, '', { parallel: /(?:^|\s)--parallel(?:\s|$)/.test(command) });
    if (!checked.ok) {
      denyTool(
        'CONTEXT_NOT_INJECTED',
        checked.message,
        `<ccg-task-state>CONTEXT_NOT_INJECTED\n${escapeXml(checked.message)}</ccg-task-state>`
      );
      return;
    }
  }
  const dispatch = prepareHostDispatch(
    root,
    sessionKey,
    isCodeagentCall ? { ...input, tool_input: { ...toolInput, prompt: command } } : input
  );
  const targetSessionKey = dispatch?.work?.ownerSessionKey || sessionKey;
  pendingDispatch = { root, sessionKey: targetSessionKey, dispatch, callId: input.tool_use_id };
  if ((isMessage || isStop) && !dispatch) {
    return;
  }
  const snapshot = buildTaskSnapshot(root, {
    mode: 'agent',
    role,
    sessionKey: targetSessionKey,
    target: dispatch?.target,
  });
  if (dispatch?.diagnostic) {
    snapshot.diagnostics = [...(snapshot.diagnostics || []), dispatch.diagnostic];
  }
  if (
    snapshot.resolution.kind === 'none' &&
    snapshot.interactionMode !== 'unattended' &&
    !snapshot.projectContext?.rules.length &&
    !snapshot.projectContext?.sources.length &&
    !snapshot.projectError
  ) {
    return;
  }
  if (!['active', 'none'].includes(snapshot.resolution.kind) || snapshot.kind === 'invalid') {
    const code =
      snapshot.kind === 'invalid'
        ? snapshot.code || 'TASK_CONTEXT_INVALID'
        : snapshot.resolution.reasonCode || snapshot.resolution.code || 'TASK_STATE_UNAVAILABLE';
    const message =
      snapshot.kind === 'invalid'
        ? snapshot.message || 'Task context is invalid'
        : snapshot.resolution.message || 'Resolve task state before continuing';
    const diagnostic =
      snapshot.resolution.kind === 'active'
        ? `<ccg-task-state>${escapeXml(code)}\n${escapeXml(message)}</ccg-task-state>`
        : renderResolution(snapshot.resolution, 'ccg-task-state');
    if (isMessage || isStop) {
      outputHook('PreToolUse', diagnostic);
    } else {
      denyTool(code, message, diagnostic);
    }
    return;
  }

  if (protectExecution) {
    assertDispatchReady(snapshot, input.tool_use_id);
  }

  const injectedContext = [
    '<ccg-injected-context>',
    renderTaskSnapshot(
      snapshot,
      'agent',
      role,
      undefined,
      isMessage && { root, sessionKey: targetSessionKey, recipient: toolInput.to }
    ),
    '</ccg-injected-context>',
  ].join('\n');
  if (isWorkflow) {
    if (
      toolInput.args !== undefined &&
      (toolInput.args === null || typeof toolInput.args !== 'object' || Array.isArray(toolInput.args))
    ) {
      outputHook(
        'PreToolUse',
        injectedContext +
          '\nWORKFLOW_CONTEXT_NOT_FORWARDED: preserve non-object args and pass this context explicitly to internal agents'
      );
      return;
    }
    if (
      toolInput.args?.ccgContext !== undefined &&
      (toolInput.args.ccgContext?.schemaVersion !== 1 || toolInput.args.ccgContext?.root !== root)
    ) {
      denyTool(
        'WORKFLOW_CONTEXT_CONFLICT',
        'ccgContext is reserved for current controller context; preserve application data under another key',
        injectedContext
      );
      return;
    }
    const marker = dispatch?.target
      ? `CCG_WORK: ${JSON.stringify({ ...dispatch.target, root, stateId: snapshot.resolution.stateId })}\n`
      : '';
    outputHook('PreToolUse', injectedContext, {
      updatedInput: {
        ...toolInput,
        args: {
          ...(toolInput.args || {}),
          ...(dispatch?.target ? { ccgWork: toolInput.args?.ccgWork || dispatch.target } : {}),
          ccgContext: {
            schemaVersion: 1,
            root,
            stateId: snapshot.resolution.stateId || null,
            target: dispatch?.target || null,
            prompt: marker + injectedContext,
          },
        },
      },
    });
    return;
  }
  if (isStop) {
    outputHook('PreToolUse', injectedContext);
    return;
  }
  if (isAgentSpawn || isMessage) {
    const field = isMessage ? 'message' : 'prompt';
    outputHook('PreToolUse', null, {
      updatedInput: { ...toolInput, [field]: `${injectedContext}\n\n---\n\n${toolInput[field]}` },
    });
    return;
  }

  const rewritten = injectIntoQuotedHeredoc(command, injectedContext, {
    parallel: /(?:^|\s)--parallel(?:\s|$)/.test(command),
    contextForTask: (body) => {
      const taskRole = detectRole(true, body, {});
      const taskSnapshot = buildTaskSnapshot(root, {
        mode: 'agent',
        role: taskRole,
        sessionKey: targetSessionKey,
        target: dispatch?.target,
      });
      if (taskRole === 'all') {
        taskSnapshot.diagnostics = [
          ...(taskSnapshot.diagnostics || []),
          'ROLE_UNRESOLVED:all-applicable-sections-included',
        ];
      }
      if (taskSnapshot.kind === 'invalid' || !['active', 'none'].includes(taskSnapshot.resolution.kind)) {
        throw new Error(
          taskSnapshot.message || taskSnapshot.resolution.message || 'Task context changed during batch injection'
        );
      }
      assertDispatchReady(taskSnapshot, input.tool_use_id);
      if (taskSnapshot.inputBasis !== snapshot.inputBasis) {
        fail('STATE_CHANGED', 'Task requirements or reference inputs changed during parallel dispatch');
      }
      return [
        '<ccg-injected-context>',
        renderTaskSnapshot(taskSnapshot, 'agent', taskRole),
        '</ccg-injected-context>',
      ].join('\n');
    },
  });
  if (!rewritten.ok) {
    denyTool(
      'CONTEXT_NOT_INJECTED',
      rewritten.message,
      '<ccg-task-state>CONTEXT_NOT_INJECTED\n' +
        escapeXml(rewritten.message) +
        '\nThe wrapper request was blocked.</ccg-task-state>'
    );
    return;
  }

  outputHook('PreToolUse', null, {
    updatedInput: {
      ...toolInput,
      command: rewritten.command,
    },
  });
}

try {
  main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  const code = typeof error?.code === 'string' ? error.code : 'CCG_HOOK_ERROR';
  const diagnostic = `<ccg-task-state>${escapeXml(code)}\n${escapeXml(message)}</ccg-task-state>`;
  if (protectExecution) {
    denyTool(code, message, diagnostic);
  } else {
    outputHook('PreToolUse', diagnostic);
  }
}
