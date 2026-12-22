#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const {
  parseCliArgs,
  runCli,
  collectSourceFiles,
  POWERSHELL_EXTENSIONS,
  BATCH_EXTENSIONS,
  windowsScriptSource,
  buildReport,
  reportBaselines,
  hasFatal,
} = require('../../lib/shared.js');
const { compareBaseline } = require('../../lib/git-baseline.js');

// 质量规则配置
const MAX_LINE_LENGTH = 120;
const MAX_FUNCTION_LENGTH = 50;
const MAX_FILE_LENGTH = 500;
const MAX_COMPLEXITY = 10;
const MAX_PARAMETERS = 5;
const MIN_FUNCTION_NAME_LENGTH = 2;

const EXCLUDE_DIRS = new Set([
  '.git',
  '.ccg',
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
  'dist',
  'build',
  'target',
  'vendor',
  'third_party',
  'third-party',
  '.tox',
]);
const CODE_EXTENSIONS = new Set([
  '.py',
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.ts',
  '.mts',
  '.cts',
  '.tsx',
  '.go',
  '.java',
  '.rs',
  '.c',
  '.cc',
  '.cpp',
  '.cxx',
  '.h',
  '.hh',
  '.hpp',
  '.hxx',
  '.cu',
  '.cuh',
  '.inc',
  '.sh',
  '.bash',
  ...POWERSHELL_EXTENSIONS,
  ...BATCH_EXTENSIONS,
  '.json',
]);

const COMMENT_PREFIXES = {
  '.js': '//',
  '.ts': '//',
  '.go': '//',
  '.java': '//',
  '.c': '//',
  '.cpp': '//',
  '.rs': '//',
  '.sh': '#',
  '.bash': '#',
};

// --- Analysis ---

function sourceMetrics(filePath, lines) {
  return {
    path: filePath,
    lines: lines.length,
    code_lines: 0,
    comment_lines: 0,
    blank_lines: 0,
    functions: 0,
    classes: 0,
    max_complexity: 0,
    avg_function_length: 0,
  };
}

function metricIssues(filePath, metrics, lines, skipLineLength) {
  const issues = [];
  for (const [index, line] of lines.entries()) {
    if (!skipLineLength && line.length > MAX_LINE_LENGTH) {
      issues.push({
        severity: 'info',
        category: '格式',
        rule_id: 'LINE_LENGTH',
        message: '行过长 (' + line.length + ' > ' + MAX_LINE_LENGTH + ')',
        file_path: filePath,
        line_number: index + 1,
        suggestion: null,
      });
    }
  }
  if (metrics.code_lines > MAX_FILE_LENGTH) {
    issues.push({
      severity: 'warning',
      category: '复杂度',
      rule_id: 'FILE_LENGTH',
      message: '文件过长 (' + metrics.code_lines + ' 行代码 > ' + MAX_FILE_LENGTH + ')',
      file_path: filePath,
      suggestion: '考虑拆分为多个模块',
      line_number: null,
    });
  }
  return issues;
}

function measurePythonLines(lines, metrics) {
  let inMultiline = false;
  for (const line of lines) {
    const stripped = line.trim();
    if (!stripped) {
      metrics.blank_lines++;
    } else if (stripped.startsWith('#')) {
      metrics.comment_lines++;
    } else if (/"""|'''/u.test(stripped)) {
      const double = (stripped.match(/"""/gu) || []).length;
      const single = (stripped.match(/'''/gu) || []).length;
      if (double !== 2 && single !== 2) {
        inMultiline = !inMultiline;
      }
      metrics.comment_lines++;
    } else if (inMultiline) {
      metrics.comment_lines++;
    } else {
      metrics.code_lines++;
    }
  }
}

function pythonFunctionLength(funcLines, indent) {
  // Calculate function length by finding next line at same or lesser indent
  let length = 1;
  for (let index = 1; index < funcLines.length; index++) {
    const line = funcLines[index];
    if (line.trim() === '') {
      length++;
      continue;
    }
    const currentIndent = line.match(/^(?<indent>\s*)/u)[1].length;
    if (currentIndent <= indent && line.trim() !== '') {
      break;
    }
    length++;
  }
  return length;
}

function pythonComplexity(lines) {
  // Estimate complexity from function body
  let complexity = 1;
  for (const line of lines) {
    const text = line.trim();
    if (/^(?:if|elif|while|for)[\s(]/u.test(text)) {
      complexity++;
    }
    if (/^except[\s:]/u.test(text)) {
      complexity++;
    }
    if (/\s(?:and|or)\s/u.test(text)) {
      complexity++;
    }
    if (/\sfor\s/u.test(text) && /\sin\s/u.test(text) && (text.includes('[') || text.includes('('))) {
      complexity++;
    }
  }
  return complexity;
}

function pythonStringEnd(content, index) {
  if (content[index] === '#') {
    const end = content.indexOf('\n', index);
    return end < 0 ? content.length : end;
  }
  if (!['"', "'"].includes(content[index])) {
    return index;
  }
  const quote = content.startsWith(content[index].repeat(3), index) ? content[index].repeat(3) : content[index];
  for (let end = index + quote.length; end < content.length; end++) {
    if (content[end] === '\\') {
      end++;
    } else if (content.startsWith(quote, end)) {
      return end + quote.length;
    } else if (quote.length === 1 && /[\r\n]/u.test(content[end])) {
      break;
    }
  }
  throw new Error('Unterminated Python string in function signature');
}

function pythonBrackets(stack, token) {
  if ('([{'.includes(token)) {
    stack.push(token);
  } else if (')]}'.includes(token)) {
    const opening = '([{'.charAt(')]}'.indexOf(token));
    if (stack.pop() !== opening) {
      throw new Error('Unbalanced Python function signature');
    }
  }
  return stack.length === 0;
}

const PYTHON_IDENTIFIER = /[_\p{ID_Start}][_\p{ID_Continue}]*/uy;

function pythonParameterToken(content, index, state) {
  PYTHON_IDENTIFIER.lastIndex = index;
  const word = PYTHON_IDENTIFIER.exec(content);
  if (word) {
    if (word[0] === 'lambda') {
      state.lambdas++;
    }
    return PYTHON_IDENTIFIER.lastIndex - 1;
  }
  if (content[index] === ':' && state.lambdas) {
    state.lambdas--;
  }
  if (content[index] === ',' && !state.lambdas) {
    state.parts.push(content.slice(state.start, index));
    state.start = index + 1;
  }
  return index;
}

function pythonSignature(content, start) {
  const stack = ['('];
  const state = { start, parts: [], lambdas: 0 };
  for (let index = start; index < content.length; index++) {
    const quotedEnd = pythonStringEnd(content, index);
    if (quotedEnd !== index) {
      index = quotedEnd - 1;
      continue;
    }
    if (pythonBrackets(stack, content[index])) {
      if (state.lambdas) {
        throw new Error('Incomplete Python lambda in function signature');
      }
      state.parts.push(content.slice(state.start, index));
      return { parts: state.parts, end: index + 1 };
    }
    if (stack.length === 1) {
      index = pythonParameterToken(content, index, state);
    }
  }
  throw new Error('Python function signature is incomplete');
}

function pythonParameterCount(parts) {
  return parts.reduce((count, source, index) => {
    const parameter = source.replace(/#[^\r\n]*/gu, '').trim();
    if (!parameter && index === parts.length - 1) {
      return count;
    }
    if (['/', '*'].includes(parameter)) {
      return count;
    }
    const name = /^(?<stars>\*{0,2})(?<name>[_\p{ID_Start}][_\p{ID_Continue}]*)/u.exec(parameter);
    if (!name) {
      throw new Error('Python parameter could not be analyzed');
    }
    return count + (!name[1] && ['self', 'cls'].includes(name[2]) ? 0 : 1);
  }, 0);
}

function pythonFunction(match, content, lines, signature) {
  const line = content.substring(0, match.index).split('\n').length;
  const headerEnd = content.substring(0, signature.end).split('\n').length;
  const bodyLength = pythonFunctionLength(lines.slice(headerEnd), match[1].length);
  return {
    name: match[2],
    line,
    length: bodyLength + headerEnd - line,
    complexity: pythonComplexity(lines.slice(headerEnd, headerEnd + bodyLength - 1)),
    parameters: pythonParameterCount(signature.parts),
  };
}

function pythonFunctionIssues(filePath, fn) {
  const { name, line, length, complexity, parameters } = fn;
  const issues = [];
  // Check function length
  if (length > MAX_FUNCTION_LENGTH) {
    issues.push({
      severity: 'warning',
      category: '复杂度',
      rule_id: 'FUNCTION_LENGTH',
      message: "函数 '" + name + "' 过长 (" + length + ' 行 > ' + MAX_FUNCTION_LENGTH + ')',
      file_path: filePath,
      line_number: line,
      suggestion: '考虑拆分为多个小函数',
    });
  }
  // Check complexity
  if (complexity > MAX_COMPLEXITY) {
    issues.push({
      severity: 'warning',
      category: '复杂度',
      rule_id: 'FUNCTION_COMPLEXITY',
      message: "函数 '" + name + "' 圈复杂度估算过高 (" + complexity + ' > ' + MAX_COMPLEXITY + ')',
      file_path: filePath,
      line_number: line,
      suggestion: '减少嵌套层级，提取子函数',
    });
  }
  // Check parameter count
  if (parameters > MAX_PARAMETERS) {
    issues.push({
      severity: 'warning',
      category: '设计',
      rule_id: 'FUNCTION_PARAMETERS',
      message: "函数 '" + name + "' 参数过多 (" + parameters + ' > ' + MAX_PARAMETERS + ')',
      file_path: filePath,
      line_number: line,
      suggestion: '考虑使用配置对象或数据类封装参数',
    });
  }
  return issues;
}

function pythonNamingIssues(filePath, fn) {
  // Check naming
  const { name, line } = fn;
  const special = new Set(['setUp', 'tearDown', 'setUpClass', 'tearDownClass', 'setUpModule', 'tearDownModule']);
  const issues = [];
  const exempt = name.startsWith('_') || special.has(name) || name.startsWith('visit_');
  if (!exempt && !/^[a-z][a-z0-9_]*$/u.test(name)) {
    issues.push({
      severity: 'info',
      category: '命名',
      rule_id: 'FUNCTION_NAME_STYLE',
      message: "函数名 '" + name + "' 不符合 snake_case 规范",
      file_path: filePath,
      line_number: line,
      suggestion: '函数名应使用 snake_case',
    });
  }
  if (name.length < MIN_FUNCTION_NAME_LENGTH) {
    issues.push({
      severity: 'warning',
      category: '命名',
      rule_id: 'FUNCTION_NAME_LENGTH',
      message: "函数名 '" + name + "' 过短",
      file_path: filePath,
      line_number: line,
      suggestion: '使用更具描述性的函数名',
    });
  }
  return issues;
}

function pythonClasses(filePath, content) {
  const classes = [...content.matchAll(/^(?<indent> *)class\s+(?<name>\w+)/gm)];
  const issues = [];
  for (const match of classes) {
    if (!/^_*[A-Z][a-zA-Z0-9]*$/u.test(match[2])) {
      issues.push({
        severity: 'warning',
        category: '命名',
        rule_id: 'CLASS_NAME_STYLE',
        message: "类名 '" + match[2] + "' 不符合 PascalCase 规范",
        file_path: filePath,
        line_number: content.substring(0, match.index).split('\n').length,
        suggestion: '类名应使用 PascalCase，如 MyClassName',
      });
    }
  }
  return { count: classes.length, issues };
}

function sourceIdentity(file) {
  const stat = fs.statSync(file, { bigint: true });
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(':');
}

function scanSelectedFiles(files, result, options) {
  const contents = new Map();
  const identities = new Map();
  for (const file of files) {
    try {
      identities.set(file, sourceIdentity(file));
      const content = fs.readFileSync(file, { encoding: 'utf8' });
      contents.set(file, content);
      const { metrics, issues } = analyzeFile(file, content, options);
      result.files_scanned++;
      result.file_metrics.push(metrics);
      result.issues.push(...issues);
      result.total_lines += metrics.lines;
      result.total_code_lines += metrics.code_lines;
    } catch (error) {
      result.scan_errors.push({ path: file, code: error.code || 'READ_FAILED', message: error.message });
    }
  }
  return { contents, identities };
}

function validateInputs(selected, contents, identities, result, excludeDirs, options) {
  for (const file of contents.keys()) {
    try {
      if (sourceIdentity(file) === identities.get(file)) {
        continue;
      }
      result.scan_errors.push({
        path: file,
        code: 'INPUT_CHANGED',
        message: 'Source changed during analysis; rerun this check',
      });
    } catch (error) {
      result.scan_errors.push({
        path: file,
        code: 'INPUT_CHANGED',
        message: 'Source became unavailable during analysis: ' + error.code,
      });
    }
  }
  const current = collectSourceFiles(
    selected.requested_paths,
    CODE_EXTENSIONS,
    excludeDirs,
    undefined,
    options.evidenceFile ? [options.evidenceFile] : []
  );
  if (JSON.stringify([...current.files].sort()) !== JSON.stringify([...selected.files].sort())) {
    result.scan_errors.push({
      path: result.scan_path,
      code: 'COVERAGE_CHANGED',
      message: 'Requested file inventory changed during analysis',
    });
  }
}

function analyzeLanguages(files, result, options) {
  const { runLanguageChecks } = require('../../lib/language-checks.js');
  const language = runLanguageChecks(
    files,
    { maxComplexity: MAX_COMPLEXITY, maxFunctionLength: MAX_FUNCTION_LENGTH, maxParameters: MAX_PARAMETERS },
    options.targetVersion,
    options.eslintConfig,
    options.compilationDatabase,
    options
  );
  result.checks = language.checks;
  result.uncovered = language.uncovered;
  result.issues.push(...language.issues);
  if (language.evidence_store) {
    result.evidence_store = language.evidence_store;
    if (language.evidence_store.status === 'unavailable') {
      result.scan_errors.push({
        path: options.evidenceFile,
        code: 'EVIDENCE_UNAVAILABLE',
        message: language.evidence_store.reason,
      });
    }
  }
}

function languageComplete(result) {
  return (
    result.checks.length > 0 &&
    result.uncovered.length === 0 &&
    result.checks.every((check) => ['passed', 'failed'].includes(check.status) && check.evidence?.current !== false)
  );
}

/**
 * @param {string} filePath
 * @param {string} [content]
 * @param {boolean} [skipLineLength]
 */
function analyzeGenericFile(
  filePath,
  content = fs.readFileSync(filePath, { encoding: 'utf-8' }),
  skipLineLength = false
) {
  const lines = content.split('\n');
  const metrics = sourceMetrics(filePath, lines);
  const ext = path.extname(filePath).toLowerCase();
  const script = windowsScriptSource(ext, content)?.split('\n');
  const prefix = COMMENT_PREFIXES[ext] || '//';
  for (const [index, line] of lines.entries()) {
    const stripped = line.trim();
    if (!stripped) {
      metrics.blank_lines++;
    } else if (script ? !script[index].trim() : stripped.startsWith(prefix) || /^\/?\*/u.test(stripped)) {
      metrics.comment_lines++;
    } else {
      metrics.code_lines++;
    }
  }
  return { metrics, issues: metricIssues(filePath, metrics, lines, skipLineLength) };
}

/**
 * @param {string} filePath
 * @param {string} [content]
 * @param {boolean} [skipLineLength]
 */
function analyzePythonFile(
  filePath,
  content = fs.readFileSync(filePath, { encoding: 'utf-8' }),
  skipLineLength = false
) {
  const lines = content.split('\n');
  const metrics = sourceMetrics(filePath, lines);
  measurePythonLines(lines, metrics);
  const issues = metricIssues(filePath, metrics, lines, skipLineLength);
  // Collect balanced signatures without requiring a Python runtime.
  const functions = [];
  const pattern = /^(?<indent>[ \t]*)(?:async\s+)?def\s+(?<name>[_\p{ID_Start}][_\p{ID_Continue}]*)\s*\(/gmu;
  let match;
  while ((match = pattern.exec(content))) {
    try {
      const signature = pythonSignature(content, pattern.lastIndex);
      functions.push(pythonFunction(match, content, lines, signature));
      pattern.lastIndex = signature.end;
    } catch (error) {
      const line = content.substring(0, match.index).split('\n').length;
      error.code = 'PARSE_FAILED';
      error.message = `Python function ${match.groups.name} at line ${line}: ${error.message}`;
      throw error;
    }
  }
  for (const fn of functions) {
    metrics.max_complexity = Math.max(metrics.max_complexity, fn.complexity);
    issues.push(...pythonFunctionIssues(filePath, fn), ...pythonNamingIssues(filePath, fn));
  }
  const classes = pythonClasses(filePath, content);
  metrics.classes = classes.count;
  issues.push(...classes.issues);
  metrics.functions = functions.length;
  if (functions.length) {
    metrics.avg_function_length = functions.reduce((sum, fn) => sum + fn.length, 0) / functions.length;
  }
  return { metrics, issues };
}

// --- Directory scan ---

function analyzeFile(file, content, options) {
  return path.extname(file).toLowerCase() === '.py'
    ? analyzePythonFile(file, content, options.skipLineLength)
    : analyzeGenericFile(file, content, options.skipLineLength);
}

function scanDirectory(targets, excludeDirs, options = {}) {
  const selected = collectSourceFiles(
    targets,
    CODE_EXTENSIONS,
    excludeDirs,
    undefined,
    options.evidenceFile ? [options.evidenceFile] : []
  );
  const result = {
    scan_path:
      selected.requested_paths.length === 1 ? selected.requested_paths[0] : `${selected.requested_paths.length} 个目标`,
    requested_paths: selected.requested_paths,
    coverage: selected.coverage,
    scan_errors: selected.errors,
    analysis_mode: options.languageChecks ? 'language' : 'text',
    disabled_rules: options.skipLineLength ? ['LINE_LENGTH'] : [],
    supported_file_types: [...CODE_EXTENSIONS].sort(),
    checks: [],
    uncovered: [],
    complete: false,
    files_scanned: 0,
    total_lines: 0,
    total_code_lines: 0,
    issues: [],
    file_metrics: [],
  };
  const { contents, identities } = scanSelectedFiles(selected.files, result, options);
  const files = [...contents.keys()];
  if (options.languageChecks && files.length) {
    analyzeLanguages(files, result, options);
  }
  const compared = compareBaseline(
    files,
    result.issues,
    (file, content) => analyzeFile(file, content, options).issues,
    options.base,
    contents
  );
  result.baseline = compared.baseline;
  result.origin_counts = compared.origin_counts;
  result.scan_errors.push(...compared.errors);
  validateInputs(selected, contents, identities, result, excludeDirs, options);
  result.complete =
    result.files_scanned > 0 &&
    result.scan_errors.length === 0 &&
    (!options.languageChecks || languageComplete(result));
  return result;
}

// --- Reporting ---

function passed(result) {
  return result.complete && !hasFatal(result.issues) && !result.checks.some((check) => check.status === 'failed');
}

function reportUncovered(result) {
  const groups = new Map();
  for (const entry of result.uncovered) {
    const check = result.checks.find(
      (item) => item.skipped_files.includes(entry.path) && entry.reason.startsWith(item.tool + ':')
    );
    const root = check?.project_root || path.dirname(entry.path);
    const label = `${root}: ${entry.reason}`;
    groups.set(label, (groups.get(label) || 0) + 1);
  }
  return [...groups].map(([label, count]) => `${label} (${count} 个文件)`).join('\n') || '无';
}

function formatReport(result, verbose) {
  const errs = result.issues.filter((i) => i.severity === 'error').length;
  const warns = result.issues.filter((i) => i.severity === 'warning').length;
  // 中文字段名是文本报告的标题
  //noinspection NonAsciiCharacters
  const fields = {
    扫描路径: result.scan_path,
    扫描文件: result.files_scanned,
    检查范围: result.analysis_mode === 'language' ? '文本规则与语言工具' : '文本规则（未请求语言检查）',
    行长规则: result.disabled_rules.includes('LINE_LENGTH')
      ? '已关闭（LINE_LENGTH），调用方需另行运行排版器检查'
      : '已启用（LINE_LENGTH，120 字符）',
    支持类型: result.supported_file_types.join(', '),
    阶段耗时:
      result.checks
        .filter((check) => check.timing)
        .map(
          (check) => `${check.tool}: ${check.timing.phase}，${check.timing.elapsed_ms} / ${check.timing.budget_ms} ms`
        )
        .join('\n') || '未记录',
    语言工具:
      [
        ...new Set(
          result.checks.map(
            (check) =>
              `${check.tool} (${check.project_root}): ${check.status}` +
              (check.reason && check.status !== 'unavailable' ? ' (' + check.reason + ')' : '')
          )
        ),
      ].join('\n') || '未执行',
    语言未覆盖: reportUncovered(result),
    ...(result.evidence_store
      ? {
          证据复用: result.checks
            .map(
              (check) =>
                `${check.tool}: ${check.evidence?.status || 'unavailable'}` +
                (check.evidence?.reason ? ` (${check.evidence.reason})` : '')
            )
            .join('\n'),
          证据文件: `${result.evidence_store.path}: ${result.evidence_store.status}`,
        }
      : {}),
    比较基线: reportBaselines(result.baseline, result.requested_paths),
    分析完整性: result.complete ? '完整' : '未完成',
    未分析: result.scan_errors.map((error) => error.path + ': ' + error.message).join('\n') || '无',
    总行数: result.total_lines,
    代码行数: result.total_code_lines,
    检查结果: passed(result) ? '✓ 通过' : '✗ 需要关注',
    统计: `错误: ${errs} | 警告: ${warns}`,
  };
  let report = buildReport('代码质量检查报告', fields, result.issues, verbose, 'category');

  if (verbose && result.file_metrics.length) {
    const complex = result.file_metrics
      .filter((m) => m.max_complexity > 0)
      .sort((a, b) => b.max_complexity - a.max_complexity)
      .slice(0, 5);
    if (complex.length) {
      const lines = ['\n' + '-'.repeat(40), 'Python 启发式复杂度估算:', '-'.repeat(40)];
      for (const m of complex) {
        lines.push(`  ${m.path}: 复杂度 ${m.max_complexity}, ${m.functions} 个函数`);
      }
      report += '\n' + lines.join('\n');
    }
  }
  return report;
}

// --- CLI ---

function main() {
  const opts = parseCliArgs(process.argv, {
    languageChecks: false,
    skipLineLength: false,
    base: undefined,
    targetVersion: undefined,
    eslintConfig: undefined,
    compilationDatabase: undefined,
    clangTidyChecks: undefined,
    clangTidyConfig: undefined,
    evidenceFile: undefined,
    evidenceInputs: [],
    evidenceEnvironment: [],
  });
  if (opts.help) {
    console.log(
      'Usage: quality_checker.js [paths...] [--language-checks] [--skip-line-length] [--target-version py38] ' +
        '[--eslint-config file] [--compilation-database compile_commands.json] ' +
        '[--clang-tidy-checks globs] [--clang-tidy-config file] ' +
        '[--evidence file] [--evidence-input path] [--evidence-env name] ' +
        '[--base ref] [-v] [--json] [--exclude dirs...]'
    );
    return;
  }
  if (opts.mode) {
    throw new Error('--mode is only supported by verify-change');
  }
  if (opts.evidenceFile !== undefined && !opts.languageChecks) {
    throw new Error('--evidence requires --language-checks');
  }
  if ((opts.evidenceInputs.length || opts.evidenceEnvironment.length) && opts.evidenceFile === undefined) {
    throw new Error('--evidence-input and --evidence-env require --evidence');
  }
  if (opts.eslintConfig !== undefined) {
    if (!opts.languageChecks) {
      throw new Error('--eslint-config requires --language-checks');
    }
    opts.eslintConfig = path.resolve(opts.eslintConfig);
    if (!fs.statSync(opts.eslintConfig).isFile()) {
      throw new Error('--eslint-config must name a regular configuration file');
    }
  }
  if (opts.compilationDatabase !== undefined) {
    if (!opts.languageChecks) {
      throw new Error('--compilation-database requires --language-checks');
    }
    opts.compilationDatabase = path.resolve(opts.compilationDatabase);
    if (path.basename(opts.compilationDatabase) !== 'compile_commands.json') {
      throw new Error('--compilation-database must be named compile_commands.json');
    }
    if (!fs.statSync(opts.compilationDatabase).isFile()) {
      throw new Error('--compilation-database must name a regular file');
    }
  }
  if ((opts.clangTidyChecks !== undefined || opts.clangTidyConfig !== undefined) && !opts.languageChecks) {
    throw new Error('--clang-tidy-checks and --clang-tidy-config require --language-checks');
  }
  if (opts.clangTidyConfig !== undefined) {
    opts.clangTidyConfig = path.resolve(opts.clangTidyConfig);
    if (!fs.statSync(opts.clangTidyConfig).isFile()) {
      throw new Error('--clang-tidy-config must name a regular configuration file');
    }
  }
  const result = scanDirectory(opts.targets, new Set([...EXCLUDE_DIRS, ...(opts.exclude || [])]), opts);

  if (opts.json) {
    const output = {
      complete: result.complete,
      passed: passed(result),
      analysis_mode: result.analysis_mode,
      error_count: result.issues.filter((i) => i.severity === 'error').length,
      warning_count: result.issues.filter((i) => i.severity === 'warning').length,
      issues: result.issues,
      scan_errors: result.scan_errors,
      ...result,
      file_metrics: undefined,
    };
    console.log(JSON.stringify(output, null, 2));
  } else {
    console.log(formatReport(result, opts.verbose));
  }

  process.exitCode = !result.complete ? 2 : passed(result) ? 0 : 1;
}

if (require.main === module) {
  runCli(main);
}
