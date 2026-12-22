'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  TIMEOUT,
  FLAT_CONFIGS,
  canonical,
  projectRoot,
  nearest,
  eslintConfig,
  localModule,
  execute,
  issue,
  unavailable,
  checked,
  nativeConfig,
  executable,
  captureExecutions,
} = require('./language-checks-runtime.js');
const { createEvidence } = require('./quality-evidence.js');
const {
  ruff,
  clangTidy,
  shellInterpreter,
  shellSyntax,
  powershellSyntax,
  jsonSyntax,
} = require('./language-checks-native.js');
const { sourceExtension } = require('./shared.js');
const { goVet } = require('./language-checks-go.js');
const { clippy } = require('./language-checks-rust.js');
const { typescriptWorker, typescriptCli } = require('./language-checks-typescript.js');

const JS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts']);
const CPP = new Set(['.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.hxx', '.cu', '.cuh', '.inc']);

function workerTiming(started, phases) {
  const ended = Date.now();
  return {
    budget_ms: TIMEOUT,
    elapsed_ms: ended - started,
    phase: phases.at(-1).phase,
    phases: phases.map((entry, index) => ({
      phase: entry.phase,
      ...(entry.config ? { config: entry.config } : {}),
      duration_ms: (phases[index + 1]?.at || ended) - entry.at,
    })),
  };
}

function readWorkerOutput(result, phases) {
  let output;
  for (const line of String(result.output?.[3] || '')
    .split('\n')
    .filter(Boolean)) {
    const entry = JSON.parse(line);
    if (typeof entry.phase === 'string' && Number.isFinite(entry.at)) {
      phases.push(entry);
    } else {
      output = entry;
    }
  }
  return output;
}

function runWorker(job) {
  const started = Date.now();
  const phases = [{ phase: 'worker-startup', at: started }];
  const result = execute(process.execPath, [__filename, '--language-check-worker'], job.root, JSON.stringify(job), {
    // 独立管道避免工具日志混入诊断，并保留标准输出的回调语义
    stdio: ['pipe', 'ignore', 'ignore', 'pipe'],
  });
  let output;
  try {
    output = readWorkerOutput(result, phases);
    if (result.reason) {
      output = unavailable(job.tool, job.root, job.files, result.reason);
    } else if (job.tool === 'typescript' && output?.compilerApi === false) {
      output = typescriptCli(job, started + TIMEOUT, (phase, config) => phases.push({ phase, config, at: Date.now() }));
    } else if (
      !output ||
      !Array.isArray(output.checks) ||
      !Array.isArray(output.issues) ||
      !Array.isArray(output.uncovered)
    ) {
      output = unavailable(job.tool, job.root, job.files, 'Analysis returned invalid output');
    }
  } catch {
    output = unavailable(job.tool, job.root, job.files, result.reason || 'Analysis returned invalid output');
  }
  for (const check of output.checks) {
    check.tool_entry = job.modulePath;
    check.configuration_files = job.configs;
    check.timing = workerTiming(started, phases);
  }
  return output;
}

function registrationBinding(node, members = []) {
  if (node.type === 'CallExpression') {
    return registrationBinding(node.callee, members);
  }
  if (node.type === 'MemberExpression' && !node.computed) {
    return registrationBinding(node.object, [node.property.name, ...members]);
  }
  return { node, members };
}

function importDefinition(node, context) {
  const source = context.sourceCode || context.getSourceCode();
  let scope = source.getScope ? source.getScope(node) : context.getScope();
  while (scope && !scope.set.has(node.name)) {
    scope = scope.upper;
  }
  return scope?.set.get(node.name)?.defs.find((entry) => entry.type === 'ImportBinding');
}

function registrationName(binding, context) {
  const definition = importDefinition(binding.node, context);
  if (!definition || definition.parent.source.value !== 'vitest') {
    return undefined;
  }
  return definition.node.type === 'ImportNamespaceSpecifier' ? binding.members.shift() : definition.node.imported?.name;
}

function registrationCallback(node, context) {
  const call = node.parent;
  if (call?.type !== 'CallExpression' || call.arguments.length < 2 || call.arguments.at(-1) !== node) {
    return false;
  }
  const binding = registrationBinding(call.callee);
  if (binding.node.type !== 'Identifier') {
    return false;
  }
  const imported = registrationName(binding, context);
  const modifiers = new Set([
    'each',
    'for',
    'only',
    'skip',
    'todo',
    'concurrent',
    'sequential',
    'shuffle',
    'skipIf',
    'runIf',
  ]);
  return ['describe', 'suite'].includes(imported) && binding.members.every((member) => modifiers.has(member));
}

function registrationCollector(registrations) {
  return {
    meta: { schema: [] },
    create(context) {
      const entry = { source: context.sourceCode || context.getSourceCode(), functions: new Set() };
      // 旧版 ESLint 通过 getFilename() 提供路径
      //noinspection JSDeprecatedSymbols
      registrations.set(context.filename || context.getFilename(), entry);
      const collect = (node) => {
        if (registrationCallback(node, context)) {
          entry.functions.add(node);
        }
      };
      return { FunctionExpression: collect, ArrowFunctionExpression: collect };
    },
  };
}

function registrationMessage(diagnostic, entry) {
  if (diagnostic.ruleId !== 'max-lines-per-function' || !entry) {
    return false;
  }
  const index = entry.source.getIndexFromLoc({ line: diagnostic.line, column: diagnostic.column - 1 });
  let node = entry.source.getNodeByRangeIndex(index);
  while (node && !['ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration'].includes(node.type)) {
    node = node.parent;
  }
  return entry.functions.has(node);
}

function eslintOptions(job, registrations, flat) {
  const plugin = 'ccg-quality-registration';
  return {
    cwd: job.root,
    fix: false,
    cache: false,
    plugins: { [plugin]: { rules: { collect: registrationCollector(registrations) } } },
    overrideConfigFile: job.config,
    errorOnUnmatchedPattern: false,
    overrideConfig: {
      ...(!flat ? { plugins: [plugin] } : {}),
      rules: {
        [`${plugin}/collect`]: 'warn',
        complexity: ['warn', job.limits.maxComplexity],
        'max-lines-per-function': [
          'warn',
          { max: job.limits.maxFunctionLength, skipBlankLines: true, skipComments: true },
        ],
        'max-params': ['warn', job.limits.maxParameters],
      },
    },
  };
}

async function eslintFiles(eslint, files) {
  const active = [];
  for (const file of files) {
    if (!(await eslint.isPathIgnored(file)) && (await eslint.calculateConfigForFile(file))) {
      active.push(file);
    }
  }
  return active;
}

function invalidEslintDiagnostic(diagnostic) {
  return (
    (diagnostic.fatal && !Number.isInteger(diagnostic.line)) ||
    /^Definition for rule /u.test(diagnostic.message) ||
    /TSConfig does not|not found by the project service/u.test(diagnostic.message) ||
    /configured to run.*parserOptions|Cannot read file.*tsconfig/u.test(diagnostic.message)
  );
}

function eslintResults(active, results, registrations) {
  const covered = [];
  const issues = [];
  for (const result of results) {
    const file = active.find((entry) => canonical(entry) === canonical(result.filePath));
    if (!file || !Array.isArray(result.messages)) {
      throw new Error();
    }
    covered.push(file);
    for (const diagnostic of result.messages) {
      if (invalidEslintDiagnostic(diagnostic)) {
        throw new Error();
      }
      // 注册容器的长度包含全部子用例，测试本体仍按相同阈值检查
      if (registrationMessage(diagnostic, registrations.get(result.filePath))) {
        continue;
      }
      issues.push(
        issue(
          'eslint',
          diagnostic.severity === 2 ? 'error' : 'warning',
          file,
          diagnostic.line,
          diagnostic.ruleId || 'parse-error'
        )
      );
    }
  }
  return { covered, issues };
}

async function eslintWorker(job, phase) {
  if (!job.config) {
    return unavailable('eslint', job.root, job.files, 'No project ESLint configuration was found');
  }
  phase('tool-loading');
  const api = require(job.modulePath);
  const flat = FLAT_CONFIGS.includes(path.basename(job.config));
  const ESLint = api.loadESLint ? await api.loadESLint({ useFlatConfig: flat }) : api.ESLint;
  phase('eslint-config', job.config);
  const registrations = new Map();
  const eslint = new ESLint(eslintOptions(job, registrations, flat));
  phase('eslint-file-inventory', job.config);
  const active = await eslintFiles(eslint, job.files);
  phase('eslint-lint', job.config);
  const results = active.length ? await eslint.lintFiles(active) : [];
  phase('eslint-diagnostics', job.config);
  const { covered, issues } = eslintResults(active, results, registrations);
  return checked('eslint', job.root, {
    requested: job.files,
    covered,
    issues,
    reason: 'Project-local ESLint API; project configuration; AST threshold rules are warnings',
  });
}

function languageTool(extension) {
  if (JS.has(extension)) {
    return 'eslint';
  }
  if (extension === '.py' || extension === '.pyi') {
    return 'ruff';
  }
  if (extension === '.sh' || extension === '.bash') {
    return 'shell-syntax';
  }
  if (extension === '.ps1') {
    return 'powershell-syntax';
  }
  if (extension === '.json') {
    return 'json-syntax';
  }
  if (extension === '.go') {
    return 'go-vet';
  }
  if (extension === '.rs') {
    return 'clippy';
  }
  return CPP.has(extension) ? 'clang-tidy' : 'unsupported';
}

function javascriptJobs(file, add, append, explicitConfig) {
  const config = explicitConfig || eslintConfig(file);
  const root = explicitConfig ? process.cwd() : config ? path.dirname(config) : projectRoot(file);
  add('eslint', root, file, config);
  const tsconfig = nearest(file, ['tsconfig.json']);
  if (tsconfig) {
    add('typescript', path.dirname(tsconfig), file, tsconfig);
  } else if (/\.[cm]?tsx?$/u.test(path.extname(file).toLowerCase())) {
    append(unavailable('typescript', root, [file], 'No tsconfig.json was found'));
  }
}

function nativeJob(file, tool, add, append) {
  const names = tool === 'go-vet' ? ['go.mod', 'go.work'] : ['Cargo.toml'];
  const config = nativeConfig(file, names);
  if (config) {
    return add(tool, path.dirname(config), file, config);
  }
  return append(unavailable(tool, path.dirname(file), [file], 'No native project manifest was found'));
}

function languageJobs(file, tool, add, append, explicitConfig, compilationDatabase) {
  if (tool === 'go-vet' || tool === 'clippy') {
    return nativeJob(file, tool, add, append);
  }
  if (tool === 'eslint') {
    return javascriptJobs(file, add, append, explicitConfig);
  }
  if (tool === 'shell-syntax' || tool === 'powershell-syntax' || tool === 'json-syntax') {
    return add(tool, projectRoot(file), file);
  }
  if (tool === 'ruff') {
    const config = nearest(file, ['.ruff.toml', 'ruff.toml', 'pyproject.toml']);
    return add('ruff', config ? path.dirname(config) : projectRoot(file), file, config);
  }
  if (tool === 'clang-tidy') {
    const database =
      compilationDatabase !== undefined
        ? path.resolve(compilationDatabase)
        : nearest(file, ['compile_commands.json', 'build/compile_commands.json']);
    if (database) {
      return add('clang-tidy', path.dirname(database), file, database);
    }
    return append(unavailable('clang-tidy', projectRoot(file), [file], 'No compilation database was found'));
  }
  return append(unavailable('unsupported', projectRoot(file), [file], 'No language analyzer supports this file type'));
}

/** @param {{tool: string, modulePath?: string, files: string[], configs: string[]}} job */
function unmanagedJavaScript(job) {
  if (job.tool !== 'typescript' || job.modulePath || job.files.some((file) => /\.[cm]?tsx?$/u.test(file))) {
    return false;
  }
  return job.configs.every((config) => {
    const raw = JSON.parse(fs.readFileSync(config, { encoding: 'utf8' }));
    return raw.compilerOptions?.allowJs === false || (!raw.extends && !raw.compilerOptions?.allowJs);
  });
}

function languageJob(job) {
  if (job.tool === 'go-vet') {
    return goVet(job);
  }
  if (job.tool === 'clippy') {
    return clippy(job);
  }
  if (job.tool === 'ruff') {
    return ruff(job.root, job.files, job.targetVersion);
  }
  if (job.tool === 'shell-syntax') {
    return shellSyntax(job.root, job.files);
  }
  if (job.tool === 'powershell-syntax') {
    return powershellSyntax(job.root, job.files);
  }
  if (job.tool === 'json-syntax') {
    return jsonSyntax(job.root, job.files);
  }
  if (job.tool === 'clang-tidy') {
    return clangTidy(job.config, job.files, job);
  }
  if (unmanagedJavaScript(job)) {
    return null;
  }
  return job.modulePath
    ? runWorker(job)
    : unavailable(job.tool, job.root, job.files, 'Project-local tool dependency was not found');
}

function analyzeJob(job, evidence) {
  try {
    const names = { ruff: 'ruff', 'go-vet': 'go', clippy: 'cargo', 'clang-tidy': 'clang-tidy' };
    job.command =
      job.modulePath || job.tool === 'json-syntax'
        ? process.execPath
        : job.tool === 'powershell-syntax'
          ? executable('pwsh') || executable('powershell')
          : names[job.tool]
            ? executable(names[job.tool])
            : undefined;
    job.commands =
      job.tool === 'shell-syntax'
        ? [...new Set(job.files.map((file) => executable(shellInterpreter(file))).filter(Boolean))]
        : [];
    return evidence.run(job, () =>
      captureExecutions(() => {
        try {
          return languageJob(job);
        } catch {
          return unavailable(job.tool, job.root, job.files, 'Language analysis could not complete');
        }
      })
    );
  } catch {
    return unavailable(job.tool, job.root, job.files, 'Language analysis could not inspect its inputs');
  }
}

function runLanguageChecks(files, limits, targetVersion, explicitConfig, compilationDatabase, options = {}) {
  const output = { checks: [], issues: [], uncovered: [] };
  const evidence = createEvidence(options.evidenceFile, options.evidenceInputs, options.evidenceEnvironment);
  const groups = new Map();
  const append = (result) => {
    output.checks.push(...result.checks);
    output.issues.push(...result.issues);
    output.uncovered.push(...result.uncovered);
  };
  const add = (tool, root, file, config) => {
    const explicitEslint = tool === 'eslint' && explicitConfig;
    const modulePath =
      tool === 'eslint' || tool === 'typescript'
        ? localModule(explicitEslint || file, tool, explicitEslint ? path.dirname(explicitConfig) : root)
        : undefined;
    const key = `${tool}\0${modulePath || root}\0${tool === 'typescript' ? '' : config || root}`;
    if (!groups.has(key)) {
      groups.set(key, {
        tool,
        root,
        files: [],
        configs: [],
        config,
        modulePath,
        limits: tool === 'eslint' ? limits : undefined,
        targetVersion: tool === 'ruff' ? targetVersion : undefined,
        ...(tool === 'clang-tidy'
          ? { clangTidyChecks: options.clangTidyChecks, clangTidyConfig: options.clangTidyConfig }
          : {}),
      });
    }
    const job = groups.get(key);
    job.files.push(file);
    if (config && !job.configs.includes(config)) {
      job.configs.push(config);
    }
  };
  const seen = new Set();
  for (const file of files) {
    let tool = 'unsupported';
    try {
      const real = canonical(file);
      if (seen.has(real)) {
        continue;
      }
      seen.add(real);
      tool = languageTool(sourceExtension(file));
      languageJobs(file, tool, add, append, explicitConfig, compilationDatabase);
    } catch {
      append(unavailable(tool, path.dirname(file), [file], 'Language analysis could not inspect the requested path'));
    }
  }
  for (const job of groups.values()) {
    job.recordInputs = Boolean(options.evidenceFile);
    const result = analyzeJob(job, evidence);
    if (result) {
      append(result);
    }
  }
  const storage = evidence.finish();
  if (storage) {
    output.evidence_store = storage;
  }
  return output;
}

module.exports = { runLanguageChecks };

if (require.main === module && process.argv[2] === '--language-check-worker') {
  let job;
  const phase = (name, config) => fs.writeSync(3, JSON.stringify({ phase: name, config, at: Date.now() }) + '\n');
  Promise.resolve()
    .then(async () => {
      job = JSON.parse(fs.readFileSync(0, { encoding: 'utf8' }));
      return job.tool === 'eslint' ? await eslintWorker(job, phase) : typescriptWorker(job, phase);
    })
    .catch(() =>
      unavailable(
        job ? job.tool : 'unsupported',
        job ? job.root : process.cwd(),
        job ? job.files : [],
        'Project tool or configuration could not be analyzed'
      )
    )
    .then((result) => fs.writeFileSync(3, JSON.stringify(result) + '\n'));
}
