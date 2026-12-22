#!/usr/bin/env node
// CCG Workflow State Hook — authority refresh after prompts and external results

'use strict';

const {
  findProjectRoot,
  readHookInput,
  syncLocalInstallation,
  readHookConfig,
  renderInteractionPolicy,
  deriveSessionKey,
  buildTaskSnapshot,
  listTaskWorks,
  renderAuthorityUpdate,
  recordStopContinuation,
  renderPlanningPolicy,
  outputHook,
  findCodeagentWrapperCalls,
  truncateUtf8,
  escapeXml,
  AUTHORITY_CONTEXT_LIMIT,
} = require('./task-utils.js');

const { recordHostEvent } = require('./task-state-work.js');
const { recordQuestionDecision } = require('./task-state-artifacts.js');

const SUPPORTED_EVENTS = new Set([
  'UserPromptSubmit',
  'PostToolUse',
  'PostToolUseFailure',
  'SubagentStart',
  'SubagentStop',
  'Stop',
]);
let outputEventName = 'UserPromptSubmit';

function isWrapperCall(input) {
  const toolInput = input.tool_input || {};
  return (
    input.tool_name === 'Bash' &&
    typeof toolInput.command === 'string' &&
    findCodeagentWrapperCalls(toolInput.command).length > 0
  );
}

function isBackgroundLaunch(input) {
  const toolInput = input.tool_input || {};
  if (toolInput.run_in_background === true) {
    return true;
  }

  const response = input.tool_response;
  if (typeof response === 'string') {
    return /(?:running|started|launched) in (?:the )?background|background task (?:id|ID)|task (?:id|ID):/i.test(
      response
    );
  }
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    return false;
  }
  if (response.isAsync === true || response.background === true) {
    return true;
  }
  if (['pending', 'running'].includes(String(response.status || '').toLowerCase())) {
    return true;
  }

  const idKeys = ['task_id', 'taskId', 'agent_id', 'agentId', 'backgroundTaskId'];
  const hasTaskId = idKeys.some((key) => typeof response[key] === 'string' && response[key].trim());
  const resultKeys = ['result', 'output', 'content', 'stdout', 'stderr', 'error', 'exitCode', 'exit_code'];
  const hasResult = resultKeys.some(
    (key) => response[key] !== undefined && response[key] !== null && response[key] !== ''
  );
  return hasTaskId && !hasResult;
}

function shouldRefresh(input, eventName, wrapper) {
  if (eventName === 'UserPromptSubmit') {
    return true;
  }
  if (eventName === 'PostToolUseFailure') {
    return ['Agent', 'Workflow', 'SendMessage', 'AskUserQuestion'].includes(input.tool_name) || wrapper;
  }
  if (eventName !== 'PostToolUse') {
    return false;
  }
  if (input.tool_name === 'TaskOutput' || input.tool_name === 'AskUserQuestion') {
    return true;
  }
  if (!['Agent', 'Workflow', 'SendMessage'].includes(input.tool_name) && !wrapper) {
    return false;
  }
  return !isBackgroundLaunch(input);
}

function checkUnattendedStop(root, input) {
  if (!root || input.agent_id || input.permission_mode === 'plan') {
    return;
  }
  const sessionKey = deriveSessionKey('claude', input.session_id);
  const snapshot = buildTaskSnapshot(root, { mode: 'authority', role: 'all', sessionKey });
  if (snapshot.kind !== 'ok') {
    const code = snapshot.code || snapshot.resolution.reasonCode || snapshot.resolution.code || 'TASK_CONTEXT_INVALID';
    const message = snapshot.message || snapshot.resolution.message || 'Read the task controller diagnostic';
    process.stdout.write(`${JSON.stringify({ systemMessage: `${code}: ${message}` })}\n`);
    return;
  }
  const task = snapshot.task;
  if (snapshot.resolution.kind !== 'active' || snapshot.interactionMode !== 'unattended' || task.status !== 'open') {
    return;
  }
  if (task.execution && task.execution.status !== 'ready') {
    const ownContinuation = recordStopContinuation(root, sessionKey, snapshot, [], input.stop_hook_active);
    if (input.stop_hook_active === true && !ownContinuation) {
      process.stdout.write(
        `${JSON.stringify({
          continue: false,
          stopReason: `${task.execution.reason}\nResume when: ${task.execution.resumeCondition}`,
        })}\n`
      );
    }
    return;
  }
  const registered = listTaskWorks(root, task.id);
  if (!registered.ok) {
    throw new Error(`${registered.code}: ${registered.message}`);
  }
  if (!recordStopContinuation(root, sessionKey, snapshot, registered.works, input.stop_hook_active)) {
    return;
  }
  outputHook(
    'Stop',
    `Task ${task.id} is still open. Continue its next authorized action or integrate available results; ` +
      'finish it when acceptance is met. Read current requirements through the task controller before acting. ' +
      'Preserve all user limits and stop requests. When all authorized work is waiting, checkpoint execution with ' +
      'status "waiting", reason, and resumeCondition, then end this response; otherwise continue the ready action.\n' +
      `Next: ${task.nextAction}`
  );
}

function main() {
  const input = readHookInput();
  const requestedEvent = typeof input.hook_event_name === 'string' ? input.hook_event_name : 'UserPromptSubmit';
  outputEventName = SUPPORTED_EVENTS.has(requestedEvent) ? requestedEvent : 'UserPromptSubmit';
  if (outputEventName === 'UserPromptSubmit') {
    syncLocalInstallation();
  }
  const cwd = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const root = findProjectRoot(cwd);
  if (outputEventName === 'Stop') {
    checkUnattendedStop(root, input);
    return;
  }
  const wrapper = isWrapperCall(input);
  // 普通前台命令没有派发回执，子执行者仍需处理迟到的归属信息
  if (
    root &&
    !input.agent_id &&
    input.tool_name === 'Bash' &&
    ['PostToolUse', 'PostToolUseFailure'].includes(outputEventName) &&
    typeof input.tool_input?.command === 'string' &&
    !wrapper &&
    !isBackgroundLaunch(input)
  ) {
    return;
  }
  const sections = [renderPlanningPolicy(input.permission_mode)];
  if (!root) {
    sections.push(renderInteractionPolicy(readHookConfig().interactionMode));
  }
  if (root) {
    const sessionKey = deriveSessionKey('claude', input.session_id);
    const isQuestion = input.tool_name === 'AskUserQuestion';
    const observation =
      outputEventName === 'UserPromptSubmit' || isQuestion ? '' : recordHostEvent(root, sessionKey, input);
    if (outputEventName === 'SubagentStop') {
      return;
    }
    if (!shouldRefresh(input, outputEventName, wrapper) && !observation) {
      return;
    }
    if (observation) {
      sections.push(`<ccg-work-observation>${escapeXml(observation)}</ccg-work-observation>`);
    }
    const options = {
      mode: 'authority',
      role: 'all',
      sessionKey,
      agentId: input.agent_id,
      ...(isQuestion && typeof input.tool_use_id === 'string' ? { questionCallId: input.tool_use_id } : {}),
    };
    let snapshot = buildTaskSnapshot(root, options);
    const decision =
      isQuestion && recordQuestionDecision(root, sessionKey, snapshot, { ...input, hook_event_name: outputEventName });
    if (decision) {
      snapshot = buildTaskSnapshot(root, options);
      sections.push(
        decision === 'dismissed'
          ? 'The question ended without a confirmed answer. Preserve existing authorization and limits.'
          : decision === 'archived'
            ? `The actual user answer is saved at ${snapshot.task.decisionSync.path}. Read it and synchronize its effective scope and limits with the current requirements; continue independent authorized work.`
            : 'The actual user answer is saved in the source task requirements. Continue within that decision and the remaining limits.'
      );
    }
    if (
      snapshot.resolution.kind !== 'none' ||
      snapshot.interactionMode === 'unattended' ||
      snapshot.projectContext?.rules.length ||
      snapshot.projectContext?.sources.length ||
      snapshot.projectError
    ) {
      const restoreContext = outputEventName === 'UserPromptSubmit' || outputEventName === 'SubagentStart';
      sections.push(renderAuthorityUpdate(root, snapshot, sessionKey, restoreContext, input.agent_id));
    }
  }
  const context = sections.filter(Boolean).join('\n\n');
  if (context && outputEventName !== 'SubagentStop') {
    outputHook(outputEventName, context);
  }
}

try {
  main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  const diagnostic = `CCG_HOOK_ERROR\n${error?.code ? `${error.code}: ` : ''}${message}`;
  if (['SubagentStop', 'Stop'].includes(outputEventName)) {
    process.stdout.write(`${JSON.stringify({ systemMessage: truncateUtf8(diagnostic, AUTHORITY_CONTEXT_LIMIT) })}\n`);
  } else {
    outputHook(
      outputEventName,
      truncateUtf8(`<ccg-authority>${escapeXml(diagnostic)}</ccg-authority>`, AUTHORITY_CONTEXT_LIMIT)
    );
  }
}
