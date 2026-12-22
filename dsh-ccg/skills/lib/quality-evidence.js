'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash, randomUUID } = require('node:crypto');

const { ancestors } = require('./language-checks-runtime.js');

const VERSION = 1;
const STATE_DIRECTORIES = new Set(['.git', '.ccg', '.claude', '.codex', '.gemini', '.agent', '.opencode']);
const NODE_CACHE_DIRECTORIES = new Set(['.cache', '.vite', '.vite-temp', '.vitest-cache']);
const PRIVATE_FILES =
  /^(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.ssh|\.aws|\.azure|\.gnupg|\.kube|credentials(?:\.json)?|id_rsa|id_ed25519|settings\.local\.json)$/u;
const ENVIRONMENT = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'NODE_OPTIONS',
  'NODE_PATH',
  'ESLINT_USE_FLAT_CONFIG',
  'XDG_CONFIG_HOME',
  'RUFF_CACHE_DIR',
  'RUFF_NO_CACHE',
  'RUFF_OUTPUT_FORMAT',
  'RUFF_TARGET_VERSION',
];
const FILE_TOOLS = new Set(['json-syntax', 'shell-syntax', 'powershell-syntax']);
const BUILD_TOOLS = new Set(['go-vet', 'clippy', 'clang-tidy']);

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

function fileIdentity(stat) {
  return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].map(String);
}

function inputRoots(job, extraInputs) {
  const roots = FILE_TOOLS.has(job.tool) ? [...job.files] : [job.root, ...job.files, ...job.configs];
  if (job.clangTidyConfig) {
    roots.push(job.clangTidyConfig);
  }
  const installations = [...(job.commands || [])];
  if (job.modulePath) {
    for (const start of [job.modulePath, ...job.files, ...job.configs]) {
      for (let directory = path.dirname(start); ; directory = path.dirname(directory)) {
        if (path.basename(directory) === 'node_modules') {
          installations.push(directory);
          break;
        }
        const candidate = path.join(directory, 'node_modules');
        if (fs.existsSync(candidate)) {
          installations.push(candidate);
          break;
        }
        if (directory === job.root || path.dirname(directory) === directory) {
          break;
        }
      }
    }
  }
  roots.push(...extraInputs, __dirname);
  if (job.command) {
    installations.push(job.command);
  }
  return {
    content: [...new Set(roots.filter(Boolean).map((file) => path.resolve(file)))].sort(),
    installation: [...new Set(installations)].sort(),
  };
}

function within(root, file) {
  const relative = path.relative(root, file);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function coveredInput(file, observed, directories, omittedLinks) {
  file = path.resolve(file);
  if (observed.has(file)) {
    return true;
  }
  for (let directory = file; ; directory = path.dirname(directory)) {
    if (omittedLinks.has(directory)) {
      return false;
    }
    const modes = directories.get(directory);
    if (modes) {
      const parts = path.relative(directory, file).split(path.sep);
      const excluded = parts.some(
        (part, index) =>
          STATE_DIRECTORIES.has(part) ||
          PRIVATE_FILES.test(part) ||
          (NODE_CACHE_DIRECTORIES.has(part) &&
            (index === 0 ? path.basename(directory) === 'node_modules' : parts[index - 1] === 'node_modules'))
      );
      if (!excluded && (modes.has(false) || !parts.includes('node_modules'))) {
        return true;
      }
    }
    if (path.dirname(directory) === directory) {
      return false;
    }
  }
}

// 只核对已纳入快照的继承文件，动态路径和不明确的 TOML 写法交给 Ruff 每次解析
function ruffBasesCovered(file, source, content, record, seen = new Set()) {
  const settings = source.replace(/^[ \t]*#.*$/gmu, '');
  if (/\\[uUx]/u.test(settings)) {
    return false;
  }
  for (const match of settings.matchAll(/\bextend["']?\s*=\s*(?:(["'])([^"'\\$\r\n]+)\1)?/gu)) {
    const target = match[2];
    if (!target || target.startsWith('~')) {
      return false;
    }
    const base = path.resolve(path.dirname(file), target);
    const real = fs.realpathSync(base);
    if (!content[real] || seen.has(real)) {
      return false;
    }
    seen.add(real);
    if (!content[base]) {
      record(base, digest(real));
    }
    if (!ruffBasesCovered(base, fs.readFileSync(real, 'utf8'), content, record, seen)) {
      return false;
    }
  }
  return true;
}

function readRuffConfig(file, content, record) {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) {
    return undefined;
  }
  if (
    !stat.isFile() ||
    file.split(path.sep).some((part) => PRIVATE_FILES.test(part)) ||
    (!content[file] && fs.realpathSync(file) !== file)
  ) {
    return null;
  }
  const source = fs.readFileSync(file, 'utf8');
  if (!content[file]) {
    record(file, digest(JSON.stringify(fileIdentity(stat)) + source));
  }
  return source;
}

function ruffConfiguration(job, content, record) {
  const configs = [];
  const unknown = 'Ruff configuration inputs could not be verified; result reuse is unavailable';
  const xdg = process.env.XDG_CONFIG_HOME;
  const home = path.isAbsolute(xdg || '') ? xdg : path.join(os.homedir(), '.config');
  const user = process.platform === 'linux' && path.isAbsolute(home) ? path.join(home, 'ruff') : undefined;
  const parents = ancestors(job.root);
  let configured = false;
  try {
    for (const [index, directory] of [...parents, user].entries()) {
      if (configured && index === parents.length) {
        break;
      }
      if (!directory) {
        return { configs, reason: unknown };
      }
      for (const name of ['.ruff.toml', 'ruff.toml', 'pyproject.toml']) {
        // 找到规则后，Ruff 仍可从同目录或更上级的 pyproject.toml 推断 Python 版本
        if (configured && name !== 'pyproject.toml') {
          continue;
        }
        const file = path.join(directory, name);
        const source = readRuffConfig(file, content, record);
        if (source === undefined) {
          continue;
        }
        if (source === null) {
          return { configs, reason: unknown };
        }
        configs.push(file);
        if (configured || (name === 'pyproject.toml' && !/ruff|\\[uUx]/u.test(source))) {
          continue;
        }
        if (!ruffBasesCovered(file, source, content, record)) {
          return {
            configs,
            reason: 'Ruff extend is outside verified inputs; declare static bases with --evidence-input',
          };
        }
        configured =
          name !== 'pyproject.toml' || (!/"""|'''/u.test(source) && /^\s*\[tool\.ruff(?:\.|\])/mu.test(source));
        if (configured && job.targetVersion) {
          return { configs };
        }
      }
    }
    return { configs };
  } catch (error) {
    return { configs, reason: unknown + ': ' + (error.code || 'unreadable') };
  }
}

// 项目内复用目录枚举结果，项目外只查上级 node_modules 本身，不遍历其内容
function missingTypeLookups(root, candidates, installation, hash) {
  for (const parent of ancestors(root).slice(1)) {
    const directory = path.join(parent, 'node_modules');
    try {
      candidates.set(directory, fs.lstatSync(directory, { throwIfNoEntry: false }) ? 'present' : 'missing');
    } catch (error) {
      candidates.set(directory, error.code || 'unreadable');
    }
  }
  const missing = new Set();
  for (const [directory, state] of candidates) {
    if (installation[directory]) {
      continue;
    }
    if (state === 'missing') {
      missing.add(directory);
      missing.add(path.join(directory, '@types'));
    } else {
      installation[directory] = digest(JSON.stringify([directory, state]));
      hash.update(installation[directory]);
    }
  }
  return missing;
}

function snapshot(job, options) {
  const roots = inputRoots(job, options.inputs);
  const allowedRoots = roots.content.map((file) => fs.realpathSync(file));
  const hash = createHash('sha256');
  const seen = new Set();
  const observed = new Set();
  const directories = new Map();
  const omittedLinks = new Map();
  const typeRoots = job.tool === 'typescript' ? new Map() : undefined;
  const manifest = { content: {}, installation: {}, environment: {}, runtime: {} };
  let files = 0;
  let privateInputs = false;
  function visit(file, content, explicit = false) {
    const temporary =
      file.startsWith(options.file) &&
      /^\.tmp-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(file.slice(options.file.length));
    if (file === options.file || file === options.file + '.lock' || (!explicit && temporary)) {
      return;
    }
    if (
      !explicit &&
      (STATE_DIRECTORIES.has(path.basename(file)) ||
        (content && path.basename(file) === 'node_modules') ||
        (!content &&
          path.basename(path.dirname(file)) === 'node_modules' &&
          NODE_CACHE_DIRECTORIES.has(path.basename(file))))
    ) {
      return;
    }
    if (content && PRIVATE_FILES.test(path.basename(file))) {
      privateInputs = true;
      return;
    }
    const stat = fs.lstatSync(file, { bigint: true });
    const optionalLink = stat.isSymbolicLink() && content && !explicit;
    let real;
    try {
      real = fs.realpathSync(file);
    } catch (error) {
      if (!optionalLink) {
        throw error;
      }
    }
    const identity = JSON.stringify([
      file,
      real,
      stat.isDirectory() ? fileIdentity(stat).slice(0, 3) : fileIdentity(stat),
    ]);
    hash.update(identity);
    const entries = content ? manifest.content : manifest.installation;
    entries[file] ??= digest(identity);
    if (optionalLink && (!real || !allowedRoots.some((root) => within(root, real)))) {
      omittedLinks.set(file, real || file);
      return;
    }
    observed.add(file);
    observed.add(real);
    if (stat.isDirectory()) {
      for (const directory of [file, real]) {
        if (!directories.has(directory)) {
          directories.set(directory, new Set());
        }
        directories.get(directory).add(content);
      }
    }
    if (stat.isSymbolicLink()) {
      visit(real, content, true);
      return;
    }
    const key = `${content}\0${real}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    if (stat.isDirectory()) {
      if (real === path.parse(real).root || real === os.homedir()) {
        throw new Error('Evidence input scope must be a project directory');
      }
      const names = fs.readdirSync(file).sort();
      if (typeRoots && content && within(job.root, file)) {
        typeRoots.set(path.join(file, 'node_modules'), names.includes('node_modules') ? 'present' : 'missing');
      }
      for (const entry of names) {
        visit(path.join(file, entry), content);
      }
    } else if (stat.isFile()) {
      files++;
      if (content) {
        const contentHash = digest(fs.readFileSync(file));
        hash.update(contentHash);
        entries[file] = digest(identity + contentHash);
      }
    } else {
      throw new Error('Evidence input is not a regular file or directory');
    }
  }
  for (const file of roots.content) {
    visit(file, true, true);
  }
  for (const file of roots.installation) {
    visit(file, false, true);
  }
  let ruff;
  if (job.tool === 'ruff') {
    ruff = ruffConfiguration(job, manifest.content, (file, identity) => {
      manifest.content[file] = identity;
      hash.update(identity);
      files++;
    });
    hash.update(JSON.stringify(ruff));
  }
  const missing = typeRoots ? missingTypeLookups(job.root, typeRoots, manifest.installation, hash) : undefined;
  const runtime = [process.version, process.platform, process.arch, process.execArgv];
  const environment = [...new Set([...ENVIRONMENT, ...options.environment])]
    .sort()
    .map((name) => [name, process.env[name] ?? null]);
  manifest.runtime.node = digest(JSON.stringify(runtime));
  for (const [name, value] of environment) {
    manifest.environment[name] = digest(JSON.stringify(value));
  }
  hash.update(JSON.stringify({ runtime, environment }));
  const input = { sha256: hash.digest('hex'), files, roots, manifest, ruff, private_inputs_omitted: privateInputs };
  Object.defineProperties(input, {
    covers: { value: (file) => coveredInput(file, observed, directories, omittedLinks) },
    omittedLinks: { value: omittedLinks },
    missingTypeLookups: { value: missing },
  });
  return input;
}

function readStore(file) {
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return { version: VERSION, entries: {} };
    }
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error('Evidence must be stored in a regular file');
  }
  const store = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (
    store?.version !== VERSION ||
    !store.entries ||
    typeof store.entries !== 'object' ||
    Array.isArray(store.entries)
  ) {
    throw new Error('Evidence file has an unsupported format');
  }
  return store;
}

function saveStore(file, entries) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const lock = file + '.lock';
  const temporary = file + '.tmp-' + randomUUID();
  const fd = fs.openSync(lock, 'wx', 0o600);
  try {
    const current = readStore(file);
    for (const [key, entry] of Object.entries(entries)) {
      if (!current.entries[key] || current.entries[key].recorded_at <= entry.recorded_at) {
        current.entries[key] = entry;
      }
    }
    fs.writeFileSync(temporary, JSON.stringify(current) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    fs.closeSync(fd);
    fs.rmSync(temporary, { force: true });
    fs.rmSync(lock);
  }
}

function complete(result) {
  return (
    Array.isArray(result?.checks) &&
    result.checks.length > 0 &&
    Array.isArray(result.uncovered) &&
    !result.uncovered.length &&
    Array.isArray(result.issues) &&
    result.checks.every((check) => ['passed', 'failed'].includes(check.status))
  );
}

function annotate(result, evidence) {
  for (const check of result.checks) {
    check.evidence = evidence;
  }
  return result;
}

function readSnapshot(job, options) {
  try {
    const input = snapshot(job, options);
    return { input, reason: reuseRestriction(job, input) };
  } catch (failure) {
    return { reason: 'Evidence inputs could not be read: ' + (failure.code || failure.message) };
  }
}

function reuseRestriction(job, input) {
  if (BUILD_TOOLS.has(job.tool)) {
    return 'External native dependency inputs are managed by the build tool; result reuse is unavailable';
  }
  if (input?.private_inputs_omitted) {
    return 'Private input files were omitted; result reuse is unavailable';
  }
  if (job.tool !== 'typescript' && input?.omittedLinks.size) {
    const first = input.omittedLinks.values().next().value;
    return 'Linked inputs could not be verified for reuse; declare --evidence-input if used: ' + first;
  }
  return input?.ruff?.reason;
}

function inputChanges(before, after) {
  if (!before?.manifest || !after?.manifest) {
    return [];
  }
  const changes = [];
  for (const kind of Object.keys(after.manifest)) {
    const previous = before.manifest[kind] || {};
    const current = after.manifest[kind];
    for (const name of [...new Set([...Object.keys(previous), ...Object.keys(current)])].sort()) {
      if (previous[name] !== current[name]) {
        changes.push({
          kind,
          ...(kind === 'content' || kind === 'installation' ? { path: name } : { name }),
          change: !Object.hasOwn(previous, name) ? 'added' : !Object.hasOwn(current, name) ? 'removed' : 'modified',
        });
      }
    }
  }
  return changes;
}

function changeReason(reason, changes) {
  return changes.length
    ? reason + ': ' + changes.map((entry) => `${entry.kind} ${entry.path || entry.name} (${entry.change})`).join('; ')
    : reason;
}

function reportedInput(input) {
  if (!input) {
    return input;
  }
  return Object.defineProperty({ ...input }, 'manifest', { enumerable: false });
}

function compilerInputRestriction(checks, input) {
  if (!input) {
    return undefined;
  }
  const outside = checks.flatMap((check) => check.input_files || []).find((file) => !input.covers(file));
  if (outside) {
    return (
      'Compiler input is outside the evidence baseline; result reuse is unavailable; declare --evidence-input: ' +
      outside
    );
  }
  const omittedLinks = [...input.omittedLinks.keys()];
  const outsideSearch = checks.some(
    (check) =>
      check.input_inventory_complete === false ||
      check.input_requests?.some((file) => !input.missingTypeLookups?.has(file) && !input.covers(file)) ||
      check.input_directories?.some((directory) => omittedLinks.some((link) => within(directory, link)))
  );
  if (outsideSearch) {
    return 'Compiler resolver searches are outside the baseline or unknown; result reuse is unavailable';
  }
  return undefined;
}

function recordAnalysis(job, analyze, context, request, key, before, reason, previous) {
  const startedAt = new Date().toISOString();
  const result = analyze();
  if (!result) {
    return result;
  }
  const after = readSnapshot(job, context.options);
  const analysisComplete = complete(result);
  const current = Boolean(before.input && after.input && before.input.sha256 === after.input.sha256);
  const changedDuringAnalysis = before.input && after.input && !current;
  const changes = inputChanges(
    changedDuringAnalysis ? before.input : previous?.input,
    changedDuringAnalysis ? after.input : before.input
  );
  reason ||= after.reason;
  if (changedDuringAnalysis) {
    reason = changeReason('Relevant inputs changed during analysis; rerun this check', changes);
  } else {
    reason ||= compilerInputRestriction(result.checks, before.input);
    if (!analysisComplete) {
      reason ||= 'Analysis did not complete; its result is not reusable';
    }
  }
  const recordedAt = new Date().toISOString();
  const reusable = current && analysisComplete && !reason;
  context.pending[key] = {
    kind: 'machine',
    request,
    input: before.input,
    input_after: after.input,
    current,
    reusable,
    reason,
    started_at: startedAt,
    recorded_at: recordedAt,
    result: structuredClone(result),
  };
  return annotate(result, {
    kind: 'machine',
    status: !current ? 'invalidated' : reusable ? 'executed' : 'unavailable',
    current,
    source: context.options.file,
    started_at: startedAt,
    recorded_at: recordedAt,
    input: reportedInput(before.input),
    input_after: reportedInput(after.input),
    request,
    changes,
    reason:
      reason ||
      (previous ? changeReason('Relevant input or tool identity changed', changes) : 'No applicable prior evidence'),
  });
}

function runEvidence(job, analyze, context) {
  const request = {
    tool: job.tool,
    root: job.root,
    files: job.files,
    configs: job.configs,
    config: job.config,
    module: job.modulePath,
    command: job.command,
    commands: job.commands,
    limits: job.limits,
    target_version: job.targetVersion,
    clang_tidy_checks: job.clangTidyChecks,
    clang_tidy_config: job.clangTidyConfig,
  };
  const key = digest(JSON.stringify(request));
  let before = readSnapshot(job, context.options);
  const reason = context.error || before.reason;
  const previous = context.store?.entries[key];
  if (
    !reason &&
    previous?.kind === 'machine' &&
    previous.reusable === true &&
    previous?.input?.sha256 === before.input.sha256 &&
    complete(previous.result)
  ) {
    const current = readSnapshot(job, context.options);
    if (current.input?.sha256 === before.input.sha256) {
      return annotate(structuredClone(previous.result), {
        kind: 'machine',
        status: 'reused',
        current: true,
        source: context.options.file,
        recorded_at: previous.recorded_at,
        input: reportedInput(before.input),
        request,
      });
    }
    before = current;
  }
  return recordAnalysis(job, analyze, context, request, key, before, reason || before.reason, previous);
}

function finalizeInputs(context) {
  for (const { job, result } of context.observations) {
    const evidence = result.checks[0]?.evidence;
    if (!evidence?.current) {
      continue;
    }
    const latest = readSnapshot(job, context.options);
    if (latest.input?.sha256 === evidence.input.sha256) {
      continue;
    }
    const changes = inputChanges(evidence.input, latest.input);
    Object.assign(evidence, {
      status: 'invalidated',
      current: false,
      input_after: reportedInput(latest.input),
      changes,
      reason:
        latest.reason || changeReason('Relevant inputs changed after this subcheck; rerun the affected check', changes),
    });
    const key = digest(JSON.stringify(evidence.request));
    const recorded = context.pending[key] || context.store?.entries[key];
    if (recorded) {
      context.pending[key] = {
        ...recorded,
        current: false,
        reusable: false,
        input_after: latest.input,
        reason: evidence.reason,
      };
    }
  }
}

function createEvidence(file, inputs = [], environment = []) {
  if (!file) {
    return { run: (_job, analyze) => analyze(), finish: () => undefined };
  }
  if (environment.some((name) => !/^[A-Za-z_][A-Za-z_0-9]*$/u.test(name))) {
    throw new Error('--evidence-env requires an environment variable name');
  }
  const context = {
    options: { file: path.resolve(file), inputs: inputs.map((input) => path.resolve(input)), environment },
    pending: {},
    observations: [],
    store: undefined,
    error: undefined,
  };
  try {
    if (PRIVATE_FILES.test(path.basename(context.options.file))) {
      throw new Error('Evidence requires a dedicated report file');
    }
    context.store = readStore(context.options.file);
  } catch (failure) {
    context.error = failure.message;
  }
  return {
    run(job, analyze) {
      const result = runEvidence(job, analyze, context);
      if (result) {
        context.observations.push({ job, result });
      }
      return result;
    },
    finish() {
      finalizeInputs(context);
      if (!context.error && Object.keys(context.pending).length) {
        try {
          saveStore(context.options.file, context.pending);
        } catch (failure) {
          context.error = 'Evidence could not be saved: ' + (failure.code || failure.message);
        }
      }
      return {
        path: context.options.file,
        status: context.error ? 'unavailable' : 'ready',
        ...(context.error ? { reason: context.error } : {}),
      };
    },
  };
}

module.exports = { createEvidence };
