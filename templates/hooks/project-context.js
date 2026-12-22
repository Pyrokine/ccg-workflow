'use strict';

const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');

const CONFIG_LIMIT = 64 * 1024;
const SOURCE_LIMIT = 4 * 1024 * 1024;
const RULE_LIMIT = 8 * 1024;
const ROLES = new Set(['research', 'implement', 'review', 'debug']);
const SOURCE_ID = /^[a-z][a-z0-9-]{0,79}$/;

function reject(code, message) {
  throw Object.assign(new Error(message), { name: 'ProjectContextError', code, exitCode: 2 });
}

function text(value, label, limit = 1024) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || Buffer.byteLength(value) > limit) {
    reject('PROJECT_CONTEXT_INVALID', `${label} must be a nonempty string of at most ${limit} UTF-8 bytes`);
  }
  return value.trim();
}

function strings(value, label, limit = 1024) {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    reject('PROJECT_CONTEXT_INVALID', `${label} must be an array`);
  }
  const result = value.map((item) => text(item, label, limit));
  if (new Set(result).size !== result.length) {
    reject('PROJECT_CONTEXT_INVALID', `${label} contains duplicates`);
  }
  return result;
}

function normalizeContextRefs(value) {
  const refs = strings(value, 'contextRefs', 80);
  if (refs.some((id) => !SOURCE_ID.test(id))) {
    reject('PROJECT_CONTEXT_INVALID', 'contextRefs must contain registered source IDs');
  }
  return refs;
}

function documentKey(ref) {
  return `${ref.source || ref.path}#${ref.section}`;
}

function normalizeDocumentUpdates(value, stored = false) {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    reject('DOCUMENT_UPDATE_INVALID', 'documentUpdates must be an array');
  }
  const keys = new Set();
  return value.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item) || Boolean(item.path) === Boolean(item.source)) {
      reject('DOCUMENT_UPDATE_INVALID', 'Each document update requires exactly one path or registered source');
    }
    const ref = {
      ...(item.source
        ? { source: text(item.source, 'document source', 80) }
        : { path: text(item.path, 'document path') }),
      section: text(item.section, 'document section', 240),
      expectation: text(item.expectation, 'document expectation', 1024),
      mode: item.mode === undefined ? 'update' : item.mode,
      requiredText: strings(item.requiredText, 'requiredText', 1024),
    };
    if ((ref.source && !SOURCE_ID.test(ref.source)) || !['update', 'review'].includes(ref.mode)) {
      reject('DOCUMENT_UPDATE_INVALID', 'Invalid document source or mode');
    }
    const key = documentKey(ref);
    if (keys.has(key)) {
      reject('DOCUMENT_UPDATE_INVALID', 'documentUpdates contains duplicate targets');
    }
    keys.add(key);
    if (stored) {
      if (item.baseline !== null && (typeof item.baseline !== 'string' || !/^[a-f0-9]{64}$/.test(item.baseline))) {
        reject('DOCUMENT_UPDATE_INVALID', 'Document baseline is invalid');
      }
      ref.baseline = item.baseline;
      ref.baselineSource = text(item.baselineSource, 'document baseline source');
    }
    return ref;
  });
}

function normalizeTaskContract(value) {
  if (value === undefined) {
    return undefined;
  }
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    value.version !== 1 ||
    Object.keys(value).some((key) => !['version', 'objective', 'acceptance'].includes(key)) ||
    !Array.isArray(value.acceptance) ||
    !value.acceptance.length
  ) {
    reject('TASK_CONTRACT_INVALID', 'contract requires version:1, objective and a nonempty acceptance array');
  }
  const ids = new Set();
  const contract = {
    version: 1,
    objective: text(value.objective, 'contract objective', 2048),
    acceptance: value.acceptance.map((item) => {
      if (
        !item ||
        typeof item !== 'object' ||
        Array.isArray(item) ||
        Object.keys(item).some((key) => !['id', 'target', 'expectation'].includes(key))
      ) {
        reject('TASK_CONTRACT_INVALID', 'Each acceptance criterion requires id, target and expectation');
      }
      const criterion = {
        id: text(item.id, 'acceptance id', 80),
        target: text(item.target, 'acceptance target', 1024),
        expectation: text(item.expectation, 'acceptance expectation', 2048),
      };
      if (!SOURCE_ID.test(criterion.id) || ids.has(criterion.id)) {
        reject('TASK_CONTRACT_INVALID', 'Acceptance ids must be unique kebab-case identifiers');
      }
      ids.add(criterion.id);
      return criterion;
    }),
  };
  if (Buffer.byteLength(JSON.stringify(contract)) > RULE_LIMIT) {
    reject('TASK_CONTRACT_INVALID', `contract exceeds ${RULE_LIMIT} UTF-8 bytes`);
  }
  return contract;
}

function normalizeInputBaseline(value, contract) {
  if (value === undefined) {
    return {};
  }
  if (!contract || !value || typeof value !== 'object' || Array.isArray(value)) {
    reject(
      'INPUT_BASELINE_INVALID',
      'inputBaseline requires a declared contract and criterion-id to input-identity mapping'
    );
  }
  const ids = new Set(contract.acceptance.map((item) => item.id));
  const baseline = {};
  for (const [id, identity] of Object.entries(value)) {
    if (!ids.has(id)) {
      reject('INPUT_BASELINE_INVALID', `inputBaseline references an unknown criterion: ${id}`);
    }
    baseline[id] = text(identity, 'declared input identity', 2048);
  }
  if (Buffer.byteLength(JSON.stringify(baseline)) > RULE_LIMIT) {
    reject('INPUT_BASELINE_INVALID', `inputBaseline exceeds ${RULE_LIMIT} UTF-8 bytes`);
  }
  return baseline;
}

function taskContractPatch(task, value, change) {
  if (value === undefined) {
    if (change !== undefined) {
      reject('TASK_CONTRACT_INVALID', 'contractChange requires an updated contract');
    }
    return {};
  }
  const contract = normalizeTaskContract(value);
  if (!task.contract) {
    return { schemaVersion: 4, contract, contractOrigin: contract, contractChanges: [] };
  }
  if (JSON.stringify(task.contract) === JSON.stringify(contract)) {
    return {};
  }
  if (!change || typeof change !== 'object' || Array.isArray(change)) {
    reject(
      'TASK_CONTRACT_CHANGE_REQUIRED',
      'Record contractChange.reference and reason for the changed objective or acceptance'
    );
  }
  return {
    schemaVersion: 4,
    contract,
    contractChanges: [
      ...(task.contractChanges || []),
      {
        reference: text(change.reference, 'contract change reference', 2048),
        reason: text(change.reason, 'contract change reason', 2048),
        previous: version(JSON.stringify(task.contract)),
        revision: task.revision + 1,
      },
    ],
  };
}

function inspectTaskAcceptance(task, inputBasis) {
  return (task.contract?.acceptance || []).map((criterion) => {
    const baseline = task.inputBaseline?.[criterion.id] || null;
    const basis = version(JSON.stringify([inputBasis, criterion, baseline]));
    const evidence = task.acceptanceChecks?.find((entry) => entry.criterionId === criterion.id);
    return {
      ...criterion,
      inputBasis: basis,
      inputBaseline: baseline,
      outcome: evidence?.outcome || 'unverified',
      applicability: evidence ? (evidence.inputBasis === basis ? 'current' : 'stale') : 'missing',
      ...(evidence ? { evidence } : {}),
    };
  });
}

function verifyTaskAcceptance(task, evidence, inputBasis, complete = true, references = []) {
  if (!task.contract) {
    if (evidence !== undefined) {
      reject('TASK_CONTRACT_REQUIRED', 'Declare a contract before recording acceptance evidence');
    }
    return [];
  }
  const criteria = inspectTaskAcceptance(task, inputBasis);
  const records = evidence === undefined ? task.acceptanceChecks || [] : evidence;
  if (!Array.isArray(records)) {
    reject('ACCEPTANCE_EVIDENCE_INVALID', 'acceptanceEvidence must be an array');
  }
  const ids = new Set();
  const checked = records.map((item) => {
    const criterion = criteria.find((entry) => entry.id === item?.criterionId);
    if (!criterion || ids.has(item.criterionId)) {
      reject('ACCEPTANCE_EVIDENCE_INVALID', 'Provide one evidence record per declared criterion id');
    }
    ids.add(item.criterionId);
    if (item.target !== criterion.target) {
      reject('ACCEPTANCE_TARGET_CHANGED', `Evidence must address the declared target for ${criterion.id}`);
    }
    if (!criterion.inputBaseline || item.inputBaseline !== criterion.inputBaseline) {
      reject(
        'ACCEPTANCE_INPUT_CHANGED',
        `Declare and verify the current candidate, data and parameters for ${criterion.id}`
      );
    }
    if (item.inputBasis !== criterion.inputBasis) {
      reject('ACCEPTANCE_EVIDENCE_STALE', `Recheck the current declared inputs for ${criterion.id}`);
    }
    if (!['passed', 'failed', 'unverified'].includes(item.outcome)) {
      reject('ACCEPTANCE_EVIDENCE_INVALID', `Record passed, failed or unverified for ${criterion.id}`);
    }
    const reference = text(item.reference, 'acceptance evidence reference', 2048);
    if (
      item.outcome === 'passed' &&
      !references.some(
        (entry) =>
          entry.reference === reference &&
          (typeof entry.inputBaseline === 'string' ? entry.inputBaseline : entry.inputBaseline?.[criterion.id]) ===
            criterion.inputBaseline
      )
    ) {
      reject(
        'ACCEPTANCE_REFERENCE_UNAVAILABLE',
        `Use an available current task artifact or adopted work result for ${criterion.id}`
      );
    }
    return {
      criterionId: criterion.id,
      target: criterion.target,
      inputBasis: criterion.inputBasis,
      inputBaseline: criterion.inputBaseline,
      outcome: item.outcome,
      reference,
    };
  });
  if (complete && (checked.length !== criteria.length || checked.some((item) => item.outcome !== 'passed'))) {
    reject('ACCEPTANCE_PENDING', 'Complete every declared criterion with current passing evidence before finishing');
  }
  return checked;
}

function version(content) {
  return createHash('sha256').update(content).digest('hex');
}

function sourceIdentity(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(':');
}

function projectSourcesUnchanged(project) {
  return (project.readVersions || []).every((entry) => {
    try {
      const stat = fs.lstatSync(entry.path, { bigint: true });
      return stat.isFile() && !stat.isSymbolicLink() && sourceIdentity(stat) === entry.identity;
    } catch (error) {
      return entry.identity === null && error.code === 'ENOENT';
    }
  });
}

function assertLocalRegistry(projectRoot, name, utils) {
  const { hasGitMarker, runGit } = utils;
  let tracked;
  try {
    tracked = runGit(projectRoot, ['--literal-pathspecs', 'ls-files', '--', name]).trim();
  } catch {
    if (hasGitMarker(projectRoot)) {
      reject('PROJECT_CONTEXT_UNVERIFIED', 'Verify that the external source registry is local and untracked');
    }
    return;
  }
  if (tracked) {
    reject('PROJECT_CONTEXT_INVALID', 'External source registrations must remain in an untracked local registry');
  }
}

function readSources(projectRoot, readVersions = [], utils) {
  const { resolveProjectFile, readFileBounded, normalizeRelativeProjectPath } = utils;
  const sources = new Map();
  for (const [name, local] of [
    ['.context/project.json', false],
    ['.context/current/project.json', true],
  ]) {
    try {
      fs.lstatSync(path.join(projectRoot, name));
    } catch (error) {
      if (error.code === 'ENOENT') {
        readVersions.push({ path: path.join(projectRoot, name), identity: null });
        continue;
      }
      reject('PROJECT_CONTEXT_READ_FAILED', `Cannot inspect ${name}`);
    }
    const location = resolveProjectFile(projectRoot, name);
    if (!location.ok) {
      reject(location.code, location.message);
    }
    const input = readFileBounded(location.path, CONFIG_LIMIT);
    if (!input.ok || input.truncated) {
      reject('PROJECT_CONTEXT_READ_FAILED', `Read the complete project source registry: ${name}`);
    }
    readVersions.push({ path: location.path, identity: input.identity });
    let config;
    try {
      config = JSON.parse(input.content);
    } catch {
      reject('PROJECT_CONTEXT_INVALID', `Invalid JSON in ${name}`);
    }
    if (
      !config ||
      config.schemaVersion !== 1 ||
      !Array.isArray(config.sources) ||
      Object.keys(config).some((key) => !['schemaVersion', 'sources'].includes(key))
    ) {
      reject('PROJECT_CONTEXT_INVALID', `${name} requires schemaVersion:1 and sources`);
    }
    let checkedExternal = false;
    for (const entry of config.sources) {
      if (
        !entry ||
        typeof entry !== 'object' ||
        Array.isArray(entry) ||
        Object.keys(entry).some(
          (key) => !['id', 'path', 'section', 'purpose', 'kind', 'roles', 'domains', 'external'].includes(key)
        )
      ) {
        reject('PROJECT_CONTEXT_INVALID', `Invalid source entry in ${name}`);
      }
      const id = text(entry.id, 'source id', 80);
      const sourcePath = text(entry.path, 'source path');
      if (!SOURCE_ID.test(id) || sources.has(id) || !['rule', 'reference'].includes(entry.kind)) {
        reject('PROJECT_CONTEXT_INVALID', `Source ID must be unique and kind must be rule or reference: ${id}`);
      }
      const absolute = path.isAbsolute(sourcePath);
      if (
        path.extname(sourcePath).toLowerCase() !== '.md' ||
        (absolute ? !local || entry.external !== true : !normalizeRelativeProjectPath(sourcePath)) ||
        (entry.external !== undefined && entry.external !== absolute)
      ) {
        reject(
          'PROJECT_CONTEXT_INVALID',
          `Use a relative Markdown path, or explicitly register an external:true absolute path locally: ${id}`
        );
      }
      if (absolute && !checkedExternal) {
        assertLocalRegistry(projectRoot, name, utils);
        checkedExternal = true;
      }
      const roles = strings(entry.roles, 'source roles', 32);
      if (roles.some((role) => !ROLES.has(role))) {
        reject('PROJECT_CONTEXT_INVALID', `Invalid source roles: ${id}`);
      }
      sources.set(id, {
        id,
        path: sourcePath,
        kind: entry.kind,
        local,
        purpose: text(entry.purpose, 'source purpose', 512),
        ...(entry.section === undefined ? {} : { section: text(entry.section, 'source section', 240) }),
        roles,
        domains: strings(entry.domains, 'source domains', 64),
      });
    }
  }
  return sources;
}

function sourceLocation(projectRoot, source, allowMissing = false, utils) {
  const { resolveProjectFile, normalizeRelativeProjectPath } = utils;
  if (path.extname(source.path).toLowerCase() !== '.md') {
    reject('PATH_INVALID', 'Project documents must be Markdown files');
  }
  const absolute = path.isAbsolute(source.path);
  if (absolute && !source.local) {
    reject('PATH_INVALID', 'External documents require an explicit local source registration');
  }
  const root = absolute ? path.parse(source.path).root : projectRoot;
  const relative = absolute ? path.relative(root, source.path).split(path.sep).join('/') : source.path;
  if (allowMissing) {
    if (!normalizeRelativeProjectPath(relative)) {
      reject('PATH_INVALID', `Invalid document path: ${source.path}`);
    }
    let current = root;
    const segments = relative.split('/');
    for (let index = 0; index < segments.length; index += 1) {
      current = path.join(current, segments[index]);
      let stat;
      try {
        stat = fs.lstatSync(current);
      } catch (error) {
        if (error.code === 'ENOENT') {
          return { ok: true, path: path.join(root, ...segments), exists: false };
        }
        reject('PATH_INVALID', `Cannot inspect document path: ${source.path}`);
      }
      if (stat.isSymbolicLink() || (index < segments.length - 1 && !stat.isDirectory())) {
        reject('PATH_INVALID', `Document path contains a symbolic link or invalid parent: ${source.path}`);
      }
    }
  }
  const result = resolveProjectFile(root, relative);
  if (!result.ok) {
    reject(result.code, result.message);
  }
  return result;
}

function readSource(projectRoot, source, allowMissing = false, readVersions = [], utils) {
  const { readFileBounded, extractMarkdownSection } = utils;
  const location = sourceLocation(projectRoot, source, allowMissing, utils);
  if (allowMissing && location.exists === false) {
    return null;
  }
  const input = source.section
    ? extractMarkdownSection(location.path, source.section, SOURCE_LIMIT)
    : readFileBounded(location.path, SOURCE_LIMIT);
  if (allowMissing && input.code === 'SPEC_SECTION_NOT_FOUND') {
    return null;
  }
  if (!input.ok || input.truncated || input.truncatedSource) {
    reject(
      input.code || 'PROJECT_CONTEXT_TOO_LARGE',
      `Cannot read the complete source ${source.path}${source.section ? `#${source.section}` : ''}`
    );
  }
  sourceLocation(projectRoot, source, false, utils);
  readVersions.push({ path: location.path, identity: input.identity });
  return input.content;
}

function collectProjectContext(projectRoot, task, role = 'all', utils) {
  const { roleMatches } = utils;
  const readVersions = [];
  const sources = readSources(projectRoot, readVersions, utils);
  const selected = normalizeContextRefs(task?.contextRefs);
  for (const id of selected) {
    if (!sources.has(id)) {
      reject('PROJECT_SOURCE_NOT_FOUND', `Restore the registered source before continuing: ${id}`);
    }
  }
  const rules = [];
  for (const file of ['.context/prefs/coding-style.md', '.context/prefs/workflow.md']) {
    if ([...sources.values()].some((source) => source.path === file)) {
      continue;
    }
    try {
      fs.lstatSync(path.join(projectRoot, file));
    } catch (error) {
      if (error.code === 'ENOENT') {
        readVersions.push({ path: path.join(projectRoot, file), identity: null });
        continue;
      }
      reject('PROJECT_CONTEXT_READ_FAILED', `Cannot inspect ${file}`);
    }
    rules.push({
      ref: { path: file, purpose: 'Project-wide rules', roles: [] },
      content: readSource(projectRoot, { path: file }, false, readVersions, utils),
    });
  }
  for (const source of sources.values()) {
    const applies =
      source.kind === 'rule' && (!source.domains.length || (task && source.domains.includes(task.domain)));
    if ((!applies && !selected.includes(source.id)) || !roleMatches(source.roles, role)) {
      continue;
    }
    rules.push({ ref: source, content: readSource(projectRoot, source, false, readVersions, utils) });
  }
  for (const rule of rules) {
    if (!rule.content.trim() || Buffer.byteLength(rule.content) > RULE_LIMIT) {
      reject(
        'PROJECT_CONTEXT_TOO_LARGE',
        `Register a nonempty precise section for ${rule.ref.path}; each rule must fit ${RULE_LIMIT} bytes`
      );
    }
  }
  const result = { rules, sources: [...sources.values()], readVersions };
  if (!projectSourcesUnchanged(result)) {
    reject('PROJECT_CONTEXT_CHANGED', 'Project sources changed while reading; obtain the current context');
  }
  return result;
}

function documentSource(ref, sources) {
  const source = ref.source ? sources.get(ref.source) : { path: ref.path, local: false };
  if (!source) {
    reject('PROJECT_SOURCE_NOT_FOUND', `Document source is not registered: ${ref.source}`);
  }
  return { ...source, section: ref.section };
}

function initializeDocumentUpdates(projectRoot, updates, previous = [], utils) {
  const sources = readSources(projectRoot, [], utils);
  return normalizeDocumentUpdates(updates).map((ref) => {
    const source = documentSource(ref, sources);
    const content = readSource(projectRoot, source, true, [], utils);
    const existing = previous.find(
      (item) => documentKey(item) === documentKey(ref) && item.baselineSource === source.path
    );
    return {
      ...ref,
      baseline: existing ? existing.baseline : content === null ? null : version(content),
      baselineSource: source.path,
    };
  });
}

function inspectDocumentUpdates(projectRoot, task, utils) {
  const readVersions = [];
  const sources = readSources(projectRoot, readVersions, utils);
  const documents = normalizeDocumentUpdates(task.documentUpdates, true).map((ref) => {
    const source = documentSource(ref, sources);
    if (source.path !== ref.baselineSource) {
      reject('DOCUMENT_SOURCE_CHANGED', `Reconcile the changed registered document target: ${documentKey(ref)}`);
    }
    const content = readSource(projectRoot, source, false, readVersions, utils);
    return {
      ...ref,
      content,
      version: version(content),
      satisfied: ref.requiredText.every((required) => content.includes(required)),
    };
  });
  if (!projectSourcesUnchanged({ readVersions })) {
    reject('PROJECT_CONTEXT_CHANGED', 'Document sources changed while inspecting; read the current sections');
  }
  return documents;
}

function verifyDocumentUpdates(projectRoot, task, evidence, utils) {
  const updates = normalizeDocumentUpdates(task.documentUpdates, true);
  if (!updates.length) {
    return [];
  }
  if (!Array.isArray(evidence) || evidence.length !== updates.length) {
    reject('DOCUMENT_UPDATE_PENDING', 'Provide current documentEvidence for every declared document update');
  }
  const documents = inspectDocumentUpdates(projectRoot, task, utils);
  return documents.map((ref, index) => {
    const key = documentKey(ref);
    const matching = evidence.filter((item) => item && documentKey(item) === key);
    if (matching.length !== 1) {
      reject('DOCUMENT_UPDATE_PENDING', `Provide one evidence record for ${key}`);
    }
    const receipt = matching[0];
    const explanation = text(receipt.evidence, 'document evidence', 2048);
    if (receipt.version !== ref.version) {
      reject('DOCUMENT_EVIDENCE_STALE', `Read the current section before completing: ${key}`);
    }
    if (!ref.satisfied) {
      reject('DOCUMENT_REQUIREMENT_UNMET', `Required text is missing from ${key}`);
    }
    if (ref.mode === 'review') {
      if (receipt.outcome !== 'reviewed') {
        reject('DOCUMENT_UPDATE_PENDING', `Read-only document checks require a reviewed outcome: ${key}`);
      }
    } else if (receipt.outcome === 'updated') {
      if (ref.version === ref.baseline) {
        reject('DOCUMENT_NOT_UPDATED', `The declared document section is unchanged: ${key}`);
      }
    } else if (receipt.outcome === 'unchanged') {
      text(receipt.reason, 'unchanged document reason', 1024);
      if (!ref.requiredText.length || ref.version !== ref.baseline) {
        reject('DOCUMENT_UPDATE_PENDING', `An unchanged result requires existing, satisfied requiredText: ${key}`);
      }
    } else {
      reject('DOCUMENT_UPDATE_PENDING', `Record updated or justified unchanged for ${key}`);
    }
    return {
      ...updates[index],
      version: ref.version,
      outcome: receipt.outcome,
      evidence: explanation,
      ...(receipt.reason ? { reason: receipt.reason } : {}),
    };
  });
}

function projectInputBasis(requirements, specs, project, task) {
  const inputs = [requirements, specs];
  if (task.contract) {
    inputs.push({ scope: task.scope, contract: normalizeTaskContract(task.contract) });
  }
  const updates = normalizeDocumentUpdates(task.documentUpdates, true);
  if (project.rules.length || task.contextRefs?.length || updates.length) {
    inputs.push({
      rules: project.rules,
      contextRefs: task.contextRefs || [],
      documents: updates.map((ref) => ({
        ...ref,
        ...(ref.source ? { registered: project.sources.find((source) => source.id === ref.source) || null } : {}),
      })),
    });
  }
  return version(JSON.stringify(inputs));
}

module.exports = {
  normalizeContextRefs,
  normalizeDocumentUpdates,
  normalizeTaskContract,
  normalizeInputBaseline,
  taskContractPatch,
  inspectTaskAcceptance,
  verifyTaskAcceptance,
  collectProjectContext,
  projectSourcesUnchanged,
  initializeDocumentUpdates,
  inspectDocumentUpdates,
  verifyDocumentUpdates,
  projectInputBasis,
};
