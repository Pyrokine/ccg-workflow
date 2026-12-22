'use strict';

const path = require('path');
const {
  findProjectRoot,
  isValidSessionKey,
  readStdinBounded,
  isValidTaskId,
  escapeXml,
  decisionRequestError,
} = require('./task-utils.js');
const fs = require('fs');
const {
  normalizeContextRefs,
  normalizeDocumentUpdates,
  normalizeTaskContract,
  normalizeInputBaseline,
} = require('./project-context.js');

const REQUEST_LIMIT = 1024 * 1024;

const REQUIREMENTS_LIMIT = 8 * 1024;

const ARTIFACT_LIMIT = 256 * 1024;

const VALID_START_MODES = new Set(['activate', 'interrupt', 'replace', 'inactive']);

const VALID_SPEC_EVOLUTION = new Set(['pending', 'applied', 'skipped', 'not_applicable']);

const VALID_ARTIFACTS = new Map([
  ['analysis', 'analysis.md'],
  ['plan', 'plan.md'],
  ['review', 'review.md'],
]);

class TaskStateError extends Error {
  constructor(code, message, current, exitCode) {
    super(message);
    this.code = code;
    this.current = current || null;
    this.exitCode = exitCode || 2;
  }
}

function fail(code, message, current, exitCode) {
  throw new TaskStateError(code, message, current, exitCode);
}

function parseArgs(argv) {
  const operation = argv[0];
  if (!operation || operation.startsWith('--')) {
    fail('INVALID_REQUEST', 'Missing operation');
  }
  const options = {};
  const allowed = new Set(['root', 'mode', 'role', 'session-key', 'task-id', 'work-id', 'run-id', 'agent-id']);
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) {
      fail('INVALID_REQUEST', `Unexpected argument: ${token}`);
    }
    const key = token.slice(2);
    if (!allowed.has(key)) {
      fail('INVALID_REQUEST', `Unsupported command-line option: --${key}`);
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      fail('INVALID_REQUEST', `Missing value for --${key}`);
    }
    options[key] = value;
    index += 1;
  }
  return { operation, options };
}

function resolveRoot(options) {
  const requested = options.root;
  const root = requested ? path.resolve(requested) : findProjectRoot(process.cwd());
  if (!root || !fs.existsSync(root)) {
    fail('INVALID_REQUEST', 'Project root does not exist');
  }
  return root;
}

function resolveSessionKey(options) {
  const sessionKey = options['session-key'];
  if (sessionKey === undefined) {
    fail('SESSION_KEY_REQUIRED', '--session-key is required');
  }
  if (!isValidSessionKey(sessionKey)) {
    fail('SESSION_KEY_INVALID', '--session-key must be an opaque Claude or Codex session key');
  }
  return sessionKey;
}

function readRequest() {
  const raw = readStdinBounded(REQUEST_LIMIT);
  if (!raw.trim()) {
    fail('INVALID_REQUEST', 'A JSON request is required on stdin');
  }
  let request;
  try {
    request = JSON.parse(raw);
  } catch {
    fail('INVALID_REQUEST', 'stdin must contain one JSON object');
  }
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    fail('INVALID_REQUEST', 'stdin must contain one JSON object');
  }
  return request;
}

function requireString(object, key, maxBytes) {
  const value = object && object[key];
  if (typeof value !== 'string' || !value.trim()) {
    fail('INVALID_REQUEST', `${key} must be a non-empty string`);
  }
  const normalized = value.trim();
  const bytes = Buffer.byteLength(normalized, 'utf-8');
  if (bytes > maxBytes) {
    const guidance =
      {
        nextAction: '; shorten the next action and keep complete requirements in the contract',
        currentPhase: '; use a short phase label and keep the full description in progress',
        gate: '; use a short gate identifier and keep the details in nextAction or progress',
      }[key] || '';
    fail('INVALID_REQUEST', `${key} exceeds ${maxBytes} bytes (actual: ${bytes} UTF-8 bytes)${guidance}`);
  }
  return normalized;
}

function requireNullableTaskId(value, key) {
  if (value === null) {
    return null;
  }
  if (!isValidTaskId(value)) {
    fail('INVALID_REQUEST', `${key} must be null or a valid task id`);
  }
  return value;
}

function requireSafeRevision(value, key, minimum) {
  if (!Number.isSafeInteger(value) || value < minimum) {
    fail('INVALID_REQUEST', `${key} must be a safe integer >= ${minimum}`);
  }
  return value;
}

function requireExpected(request, needsTaskRevision) {
  const expected = request.expected;
  if (!expected || typeof expected !== 'object' || Array.isArray(expected)) {
    fail('INVALID_REQUEST', 'expected is required');
  }
  const stateId = expected.stateId === null ? null : requireString(expected, 'stateId', 64);
  const stateRevision = requireSafeRevision(expected.stateRevision, 'expected.stateRevision', 0);
  const bindingRevision = requireSafeRevision(expected.bindingRevision, 'expected.bindingRevision', 0);
  const activeTaskId = requireNullableTaskId(expected.activeTaskId, 'expected.activeTaskId');
  const result = { stateId, stateRevision, bindingRevision, activeTaskId };
  if (needsTaskRevision) {
    result.taskRevision = requireSafeRevision(expected.taskRevision, 'expected.taskRevision', 1);
  }
  return result;
}

function validateTextContent(value, key, maxBytes, required) {
  if (typeof value !== 'string') {
    if (required) {
      fail('INVALID_REQUEST', `${key} must be a string`);
    }
    return null;
  }
  if (required && !value.trim()) {
    fail('INVALID_REQUEST', `${key} must not be empty`);
  }
  const content = value.endsWith('\n') ? value : `${value}\n`;
  const bytes = Buffer.byteLength(content, 'utf-8');
  if (bytes > maxBytes) {
    fail(
      'INVALID_REQUEST',
      `${key} exceeds ${maxBytes} bytes (actual: ${bytes} UTF-8 bytes including the final newline)` +
        (maxBytes === REQUIREMENTS_LIMIT
          ? '; keep current requirements; archive history with write-artifact kind=research before update-requirements'
          : key === 'progress'
            ? '; archive existing progress with write-artifact kind=research using a new name within 262144 bytes; ' +
              'resolve again, then checkpoint a current summary with archive links'
            : '')
    );
  }
  return content;
}

function validateRequirementsContent(value, key) {
  const content = validateTextContent(value, key, REQUIREMENTS_LIMIT, true);
  const escapedBytes = Buffer.byteLength(escapeXml(content), 'utf-8');
  if (escapedBytes > REQUIREMENTS_LIMIT) {
    fail(
      'INVALID_REQUEST',
      `${key} XML-escaped content exceeds ${REQUIREMENTS_LIMIT} bytes (actual: ${escapedBytes} UTF-8 bytes); ` +
        'keep current requirements in the contract and move historical details to a research artifact'
    );
  }
  return content;
}

function truncateUtf8ToBytes(value, maxBytes) {
  const text = String(value || '');
  if (Buffer.byteLength(text, 'utf-8') <= maxBytes) {
    return text;
  }
  let result = '';
  let bytes = 0;
  for (const character of text) {
    const characterBytes = Buffer.byteLength(character, 'utf-8');
    if (bytes + characterBytes > maxBytes) {
      break;
    }
    result += character;
    bytes += characterBytes;
  }
  return result;
}

function validateTaskInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail('INVALID_REQUEST', 'task must be an object');
  }
  const id = requireString(input, 'id', 80);
  if (!isValidTaskId(id)) {
    fail('INVALID_REQUEST', 'task.id must use strict kebab-case and be at most 80 characters');
  }
  const { complexity, risk } = validateTaskClassification(input);
  const specEvolution = input.specEvolution === undefined ? 'pending' : requireString(input, 'specEvolution', 32);
  if (!VALID_SPEC_EVOLUTION.has(specEvolution)) {
    fail('INVALID_REQUEST', 'task.specEvolution is invalid');
  }
  if (input.interactionMode !== undefined && !['interactive', 'unattended'].includes(input.interactionMode)) {
    fail('INVALID_REQUEST', 'task.interactionMode must be interactive or unattended');
  }
  const gate = input.gate === undefined || input.gate === null ? null : requireString(input, 'gate', 256);
  const decisionError = decisionRequestError(input.decisionRequest, gate);
  if (decisionError) {
    fail('INVALID_REQUEST', decisionError);
  }
  return {
    id,
    title: requireString(input, 'title', 240),
    strategy: requireString(input, 'strategy', 80),
    complexity,
    risk,
    domain: requireString(input, 'domain', 64),
    scope: requireString(input, 'scope', 1024),
    currentPhase: requireString(input, 'currentPhase', 64),
    nextAction: requireString(input, 'nextAction', 1024),
    gate,
    specEvolution,
    ...(input.interactionMode === undefined ? {} : { interactionMode: input.interactionMode }),
    ...(input.contract === undefined ? {} : { contract: normalizeTaskContract(input.contract) }),
    ...(input.inputBaseline === undefined
      ? {}
      : { inputBaseline: normalizeInputBaseline(input.inputBaseline, normalizeTaskContract(input.contract)) }),
    ...(input.decisionRequest === undefined ? {} : { decisionRequest: input.decisionRequest }),
    ...(input.contextRefs === undefined ? {} : { contextRefs: normalizeContextRefs(input.contextRefs) }),
    ...(input.documentUpdates === undefined
      ? {}
      : { documentUpdates: normalizeDocumentUpdates(input.documentUpdates) }),
  };
}

function validateTaskClassification(input) {
  const complexity = requireString(input, 'complexity', 2);
  if (!['S', 'M', 'L', 'XL'].includes(complexity)) {
    fail('INVALID_REQUEST', 'task.complexity must be S, M, L, or XL');
  }
  const risk = requireString(input, 'risk', 6);
  if (!['low', 'medium', 'high'].includes(risk)) {
    fail('INVALID_REQUEST', 'task.risk must be low, medium, or high');
  }
  return { complexity, risk };
}

module.exports = {
  REQUIREMENTS_LIMIT,
  ARTIFACT_LIMIT,
  VALID_START_MODES,
  VALID_SPEC_EVOLUTION,
  VALID_ARTIFACTS,
  TaskStateError,
  fail,
  parseArgs,
  resolveRoot,
  resolveSessionKey,
  readRequest,
  requireString,
  requireNullableTaskId,
  requireSafeRevision,
  requireExpected,
  validateTextContent,
  validateRequirementsContent,
  truncateUtf8ToBytes,
  validateTaskInput,
};
