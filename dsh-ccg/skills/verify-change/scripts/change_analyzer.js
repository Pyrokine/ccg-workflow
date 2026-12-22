#!/usr/bin/env node
'use strict';

const path = require('path');
const fs = require('fs');
const { identifyInlineTests } = require('../../lib/change-tests.js');
const { parseCliArgs, runCli, buildReport, DASH } = require('../../lib/shared.js');
const { git, targetRepositories, readNameStatus, gitFileView } = require('../../lib/git-baseline.js');

const CODE_EXT = new Set([
  '.py',
  '.go',
  '.rs',
  '.ts',
  '.mts',
  '.cts',
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.tsx',
  '.java',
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
  '.pl',
  '.pm',
  '.sh',
  '.bash',
]);
const DOC_EXT = new Set(['.md', '.rst', '.txt', '.adoc']);
const TEST_PATTERNS = [
  /(?:^|\/)(?:tests?|__tests__|specs?)(?:\/|$)/,
  /(?:^|\/)(?:test|spec|smoke)[_.][^/]+$/,
  /[._](?:test|spec|smoke)\.[^/]+$/,
  /_contract\.(?:cc|cpp|cxx)$/u,
];
const CONFIG_FILES = new Set([
  'package.json',
  'pyproject.toml',
  'go.mod',
  'cargo.toml',
  'pom.xml',
  'makefile',
  'dockerfile',
  '.editorconfig',
  '.prettierrc',
]);
const CONFIG_EXT = new Set(['.yaml', '.yml', '.json', '.toml', '.ini']);

function porcelainType(status) {
  if (/[?A]/u.test(status)) {
    return 'added';
  }
  if (status.includes('R')) {
    return 'renamed';
  }
  if (status.includes('M')) {
    return 'modified';
  }
  return status.includes('D') ? 'deleted' : 'modified';
}

function numstatEntries(parts) {
  const stats = new Map();
  for (let index = 0; index < parts.length && parts[index];) {
    const entry = parts[index++];
    const first = entry.indexOf('\t');
    const second = entry.indexOf('\t', first + 1);
    if (first < 0 || second < 0) {
      throw new Error('Invalid git numstat output');
    }
    let name = entry.slice(second + 1);
    if (!name) {
      index++;
      name = parts[index++];
    }
    stats.set(name, [Number(entry.slice(0, first)) || 0, Number(entry.slice(first + 1, second)) || 0]);
  }
  return stats;
}

function addDocument(root, docs, candidate, view) {
  const relative = path.relative(root, candidate);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    return;
  }
  const name = relative.split(path.sep).join('/');
  if (view) {
    if (view.isFile(name)) {
      docs.add(name);
    }
    return;
  }
  try {
    if (fs.lstatSync(candidate).isFile()) {
      docs.add(name);
    }
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') {
      throw error;
    }
  }
}

function readModuleDocuments(root, directory, docs, view) {
  for (const entry of directoryEntries(directory, view)) {
    if (!entry.isFile() || !MODULE_DOC.test(entry.name)) {
      continue;
    }
    const file = path.join(directory, entry.name);
    addDocument(root, docs, file, view);
    const name = path.relative(root, file).split(path.sep).join('/');
    const content = view ? view.read(name) : fs.readFileSync(file, { encoding: 'utf8' });
    for (const match of content.matchAll(/\[[^\]\n]*]\((?<target>[^\s)#?]+)(?:#[^\s)]*)?\)/g)) {
      if (!/^[\w+.-]+:|^\/\//.test(match[1]) && DOC_EXT.has(path.extname(match[1]).toLowerCase())) {
        addDocument(root, docs, path.resolve(directory, match[1]), view);
      }
    }
  }
}

function moduleDocumentationIssue(mod, changes, docs, updated) {
  const total = changes.reduce((sum, change) => sum + change.additions + change.deletions, 0);
  if (total <= 50 || docs.some((doc) => updated.has(doc))) {
    return null;
  }
  return {
    severity: docs.length ? 'warning' : 'info',
    message: docs.length
      ? '模块 ' + mod + ' 变更 ' + total + ' 行，相关文档未更新，请确认说明是否需要调整'
      : '模块 ' + mod + ' 变更 ' + total + ' 行，未找到关联文档，请人工判断说明需求',
    related_files: [...changes.map((change) => change.path), ...docs],
  };
}

function formatChanges(changes) {
  const lines = ['\n' + DASH, '变更文件列表:', DASH];
  const icons = { added: '➕', modified: '📝', deleted: '➖', renamed: '📋' };
  for (const change of changes) {
    const tags = [
      ['is_code', '代码'],
      ['is_doc', '文档'],
      ['is_test', '测试'],
      ['is_config', '配置'],
    ]
      .filter(([field]) => change[field])
      .map(([, label]) => label);
    const suffix = tags.length ? ' [' + tags.join(', ') + ']' : '';
    lines.push(
      '  ' +
        (icons[change.type] || '📝') +
        ' ' +
        change.path +
        suffix +
        ' (+' +
        change.additions +
        '/-' +
        change.deletions +
        ')'
    );
  }
  return lines.join('\n');
}

function assertRequestedChange(group, changes, requested, view) {
  const relative = path.relative(group.root, requested).split(path.sep).join('/');
  const found = changes.some((change) =>
    [change.path, change.old_path].some((name) => name && (name === relative || name.startsWith(relative + '/')))
  );
  if (found) {
    return;
  }
  if (view) {
    if (view.has(relative)) {
      return;
    }
    throw new Error('Target does not exist in the selected Git tree or changes: ' + requested);
  }
  if (fs.existsSync(requested)) {
    if (relative) {
      let ignored = false;
      try {
        ignored = Boolean(git(group.root, '--no-literal-pathspecs', 'check-ignore', '--', relative));
      } catch (error) {
        if (error.status !== 1) {
          throw error;
        }
      }
      if (ignored) {
        throw new Error('Target is ignored by Git and excluded from change analysis: ' + requested);
      }
    }
    return;
  }
  if (!git(group.root, 'ls-files', '-z', '--', relative)) {
    throw new Error('Target does not exist in the repository or selected changes: ' + requested);
  }
}

function commitComparison(root, refs) {
  const resolve = (ref) => git(root, 'rev-parse', '--verify', '--end-of-options', ref + '^{commit}').trim();
  const base = resolve(refs.base ?? 'HEAD~1');
  const target = resolve(refs.targetRef ?? 'HEAD');
  return { base, target, view: gitFileView(root, target) };
}

function analyzeRepository(group, mode, refs) {
  const comparison = mode === 'committed' ? commitComparison(group.root, refs) : undefined;
  const result = analyzeChanges(mode, group.root, group.pathspecs, comparison, group.requested);
  for (const requested of group.requested) {
    assertRequestedChange(group, result.changes, requested, comparison?.view);
  }
  return {
    repository_root: group.root,
    requested_paths: group.requested,
    ...(comparison ? { comparison: { base: comparison.base, target: comparison.target } } : {}),
    complete: true,
    passed: result.passed,
    total_additions: result.totalAdd,
    total_deletions: result.totalDel,
    affected_modules: [...result.modules],
    changes: result.changes,
    issues: result.issues,
    doc_sync_status: result.docStatus,
    doc_sync: result.docSync,
    report: result,
  };
}

function normalizePath(p) {
  let s = p.trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    s = s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  if (s.startsWith('./')) {
    s = s.slice(2);
  }
  return s;
}

function classifyFile(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const name = path.basename(filePath).toLowerCase();
  const lower = '/' + filePath.toLowerCase();
  return {
    path: filePath,
    type: 'modified',
    additions: 0,
    deletions: 0,
    is_code: CODE_EXT.has(ext),
    is_doc: DOC_EXT.has(ext),
    is_test: TEST_PATTERNS.some((pattern) => pattern.test(lower)),
    is_config: CONFIG_FILES.has(name) || CONFIG_EXT.has(ext),
  };
}

function parseNameStatusLine(line) {
  const parts = Array.isArray(line) ? line : line.split('\t');
  if (parts.length < 2) {
    return null;
  }
  const status = parts[0][0];
  const p = Array.isArray(line) ? parts[parts.length - 1] : normalizePath(parts[parts.length - 1]);
  if (!p) {
    return null;
  }
  const c = classifyFile(p);
  const map = { A: 'added', M: 'modified', D: 'deleted', R: 'renamed' };
  if (map[status]) {
    c.type = map[status];
  }
  return c;
}

function parsePorcelainLine(line) {
  const array = Array.isArray(line);
  if (!array && line.length < 3) {
    return null;
  }
  const status = array ? line[0] : line.slice(0, 2);
  const raw = array ? line[1] : line.slice(3);
  if (!raw) {
    return null;
  }
  const name = array ? raw : normalizePath(raw.includes(' -> ') ? raw.split(' -> ')[1] : raw);
  if (!name) {
    return null;
  }
  return { ...classifyFile(name), type: porcelainType(status) };
}

function readGitChanges(root, args, pathspecs) {
  const changes = readNameStatus(root, args, pathspecs).map((entry) => {
    const change = parseNameStatusLine([entry.status, entry.path]);
    if (!change) {
      throw new Error('Invalid git name-status output');
    }
    if (entry.old_path) {
      change.old_path = entry.old_path;
    }
    return change;
  });
  applyNumstat(changes, args, root, pathspecs);
  return changes;
}

function getGitChanges(base = 'HEAD~1', target = 'HEAD', root = process.cwd(), pathspecs = []) {
  return readGitChanges(root, [base, target], pathspecs);
}

function applyNumstat(changes, args, root = process.cwd(), pathspecs = []) {
  const parts = git(root, 'diff', '--no-ext-diff', '--numstat', '-z', ...args, '--', ...pathspecs).split('\0');
  const stats = numstatEntries(parts);
  for (const change of changes) {
    if (stats.has(change.path)) {
      [change.additions, change.deletions] = stats.get(change.path);
    }
  }
}

function countFileLines(filePath) {
  const stat = fs.lstatSync(filePath);
  if (stat.isDirectory()) {
    return 0;
  }
  const content = stat.isSymbolicLink() ? fs.readlinkSync(filePath) : fs.readFileSync(filePath, { encoding: 'utf8' });
  if (!content) {
    return 0;
  }
  const newlines = (content.match(/\n/g) || []).length;
  return content.endsWith('\n') ? newlines : newlines + 1;
}

function explicitIgnoredChanges(root, requested) {
  const files = [];
  for (const file of requested) {
    try {
      if (fs.lstatSync(file).isFile()) {
        files.push(path.relative(root, file).split(path.sep).join('/'));
      }
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) {
        throw error;
      }
    }
  }
  if (!files.length) {
    return [];
  }
  return git(root, 'ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', ...files)
    .split('\0')
    .filter(Boolean)
    .map((file) => ({
      ...classifyFile(file),
      type: 'added',
      additions: countFileLines(path.join(root, file)),
      is_ignored: true,
    }));
}

function getStagedChanges(root = process.cwd(), pathspecs = []) {
  return readGitChanges(root, ['--cached'], pathspecs);
}

function getWorkingChanges(root = process.cwd(), pathspecs = []) {
  const parts = git(root, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--', ...pathspecs).split('\0');
  const changes = [];
  const untracked = new Set();
  for (let i = 0; i < parts.length && parts[i];) {
    const entry = parts[i++];
    const status = entry.slice(0, 2);
    const change = parsePorcelainLine([status, entry.slice(3)]);
    if (!change) {
      throw new Error('Invalid git status output');
    }
    if (/[RC]/.test(status)) {
      change.old_path = parts[i++];
    }
    if (status === '??') {
      untracked.add(change.path);
    }
    changes.push(change);
  }
  const staged = changes.map((change) => ({ ...change, additions: 0, deletions: 0 }));
  const unstaged = changes.map((change) => ({ ...change, additions: 0, deletions: 0 }));
  applyNumstat(staged, ['--cached'], root, pathspecs);
  applyNumstat(unstaged, [], root, pathspecs);
  for (let i = 0; i < changes.length; i++) {
    const change = changes[i];
    change.additions = staged[i].additions + unstaged[i].additions;
    change.deletions = staged[i].deletions + unstaged[i].deletions;
    if (untracked.has(change.path)) {
      change.additions = countFileLines(path.join(root, change.path));
    }
  }
  return changes;
}

const MODULE_DOC = /^(?:(?:README|DESIGN)(?:[._-][\w-]+)?\.(?:md|rst|txt|adoc)|SKILL\.md)$/i;

function directoryEntries(directory, view) {
  if (view) {
    return view.entries(path.relative(view.root, directory).split(path.sep).join('/'));
  }
  try {
    if (!fs.lstatSync(directory).isDirectory()) {
      return [];
    }
    return fs.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      return [];
    }
    throw error;
  }
}

function moduleForPath(filePath, root, view) {
  let directory = path.posix.dirname(filePath);
  while (true) {
    if (
      directoryEntries(path.join(root, directory), view).some((entry) => entry.isFile() && MODULE_DOC.test(entry.name))
    ) {
      return directory;
    }
    if (directory === '.') {
      break;
    }
    directory = path.posix.dirname(directory);
  }
  return filePath.includes('/') ? filePath.split('/')[0] : '.';
}

function identifyModules(changes, root = process.cwd(), view) {
  return new Set(changes.map((change) => moduleForPath(change.path, root, view)));
}

function explicitDocuments(root, mode, requested, view) {
  const files = requested.filter(
    (file) => path.basename(path.dirname(file)) === 'docs' && DOC_EXT.has(path.extname(file).toLowerCase())
  );
  const docs = new Set();
  if (mode !== 'staged' || !files.length) {
    for (const file of files) {
      addDocument(root, docs, file, view);
    }
    return docs;
  }
  const targets = new Set(files.map((file) => path.relative(root, file).split(path.sep).join('/')));
  for (const record of git(root, 'ls-files', '--stage', '-z', '--', ...targets).split('\0')) {
    const match = /^100(?:644|755) [\da-f]+ 0\t(.+)$/su.exec(record);
    if (match && targets.has(match[1])) {
      docs.add(match[1]);
    }
  }
  return docs;
}

function matchesDocumentPath(stem, changes) {
  const title = stem.replace(/_/gu, '-').replace(/-v\d+$/u, '');
  return changes.some((change) => {
    const { dir, name } = path.posix.parse(change.path.toLowerCase().replace(/_/gu, '-'));
    if (name === title) {
      return true;
    }
    const parts = dir ? [...dir.split('/'), name] : [name];
    return parts.some((first, i) => parts.some((second, j) => i !== j && `${first}-${second}` === title));
  });
}

function relatedDocuments(root, mod, changes, view, explicit) {
  const directory = path.join(root, mod);
  const docs = new Set();
  readModuleDocuments(root, directory, docs, view);
  const names = new Set(['readme', 'design', 'index', path.basename(directory).toLowerCase()]);
  for (const change of changes) {
    names.add(path.basename(change.path, path.extname(change.path)).toLowerCase());
  }
  const docsDir = path.posix.join(mod, 'docs');
  for (const entry of directoryEntries(path.join(root, docsDir), view)) {
    const { name, ext } = path.parse(entry.name.toLowerCase());
    if (entry.isFile() && DOC_EXT.has(ext) && names.has(name)) {
      addDocument(root, docs, path.join(root, docsDir, entry.name), view);
    }
  }
  for (const file of explicit) {
    const { dir, name } = path.posix.parse(file);
    const stem = name.toLowerCase();
    if (dir === docsDir && (names.has(stem) || matchesDocumentPath(stem, changes))) {
      docs.add(file);
    }
  }
  return [...docs].sort();
}

function selectedChanges(mode, root, pathspecs, comparison) {
  if (mode === 'staged') {
    return getStagedChanges(root, pathspecs);
  }
  if (mode === 'committed') {
    return getGitChanges(comparison.base, comparison.target, root, pathspecs);
  }
  return getWorkingChanges(root, pathspecs);
}

function checkDocSync(changes, modules, root, { mode, comparison, requested }) {
  const docStatus = {},
    docSync = {},
    issues = [];
  const codeChanges = changes.filter((change) => change.is_code && !change.is_test && !change.test_only);
  const explicit = codeChanges.length ? explicitDocuments(root, mode, requested, comparison?.view) : [];
  for (const mod of modules) {
    const modCode = codeChanges.filter((change) => moduleForPath(change.path, root, comparison?.view) === mod);
    if (!modCode.length) {
      continue;
    }
    const docs = relatedDocuments(root, mod, modCode, comparison?.view, explicit);
    const docChanges = docs.length ? selectedChanges(mode, root, docs, comparison) : [];
    const docPaths = new Set(
      [...docChanges, ...changes.filter((change) => docs.includes(change.path))]
        .filter((change) => change.type !== 'deleted')
        .map((change) => change.path)
    );
    for (const doc of docs) {
      docStatus[doc] = docPaths.has(doc);
      docSync[doc] = { exists: true, updated: docPaths.has(doc) };
    }
    const issue = moduleDocumentationIssue(mod, modCode, docs, docPaths);
    if (issue) {
      issues.push(issue);
    }
  }
  return { docStatus, docSync, issues };
}

function analyzeImpact(changes) {
  const issues = [];
  const code = changes.filter((c) => c.is_code && !c.is_test && !c.test_only);
  const tests = changes.filter((c) => c.is_test || c.has_test_changes);
  if (code.length && !tests.length) {
    const total = code.reduce((s, c) => s + c.additions + c.deletions, 0);
    if (total > 30) {
      issues.push({
        severity: 'warning',
        message: `本次检查范围内代码变更 ${total} 行，未包含测试变更；对应测试位于其他目录时，将测试目录加入检查范围`,
        related_files: code.map((c) => c.path),
      });
    }
  }
  const ignored = changes.filter((change) => change.is_ignored);
  if (ignored.length) {
    issues.push({
      severity: 'info',
      message: '显式指定的 Git 忽略文件已纳入工作区分析，未跟踪内容按当前完整文件计为新增行',
      related_files: ignored.map((change) => change.path),
    });
  }
  const configs = changes.filter((c) => c.is_config);
  if (configs.length) {
    issues.push({
      severity: 'info',
      message: '配置文件有变更，请确认是否需要更新文档',
      related_files: configs.map((c) => c.path),
    });
  }
  const deleted = changes.filter((c) => c.type === 'deleted');
  if (deleted.length) {
    issues.push({
      severity: 'info',
      message: `删除了 ${deleted.length} 个文件，请确认相关引用已清理`,
      related_files: deleted.map((c) => c.path),
    });
  }
  return issues;
}

function analyzeChanges(mode, root, pathspecs, comparison, requested) {
  const changes = selectedChanges(mode, root, pathspecs, comparison);
  if (mode === 'working') {
    for (const ignored of explicitIgnoredChanges(root, requested)) {
      const existing = changes.find((change) => change.path === ignored.path);
      if (existing) {
        existing.additions += ignored.additions;
        existing.type = 'modified';
        existing.is_ignored = true;
      } else {
        changes.push(ignored);
      }
    }
  }
  identifyInlineTests(changes, mode, root, comparison);

  const issues = [];
  let modules = new Set(),
    docStatus = {},
    docSync = {};
  if (changes.length) {
    modules = identifyModules(changes, root, comparison?.view);
    const ds = checkDocSync(changes, modules, root, { mode, comparison, requested });
    docStatus = ds.docStatus;
    docSync = ds.docSync;
    issues.push(...ds.issues, ...analyzeImpact(changes));
  }
  const passed = !issues.some((i) => i.severity === 'error');
  const totalAdd = changes.reduce((s, c) => s + c.additions, 0);
  const totalDel = changes.reduce((s, c) => s + c.deletions, 0);
  return { changes, issues, modules, docStatus, docSync, passed, totalAdd, totalDel };
}

function formatReport(result, verbose) {
  // 中文字段名是文本报告的标题
  //noinspection NonAsciiCharacters
  const fields = {
    变更文件: result.changes.length,
    新增行数: '+' + result.totalAdd,
    删除行数: '-' + result.totalDel,
    受影响模块: [...result.modules].join(', ') || '无',
    分析结果: result.passed ? '✓ 通过' : '✗ 需要关注',
  };
  let report = buildReport('变更分析报告', fields, result.issues, verbose);
  if (result.changes.length && verbose) {
    report += '\n' + formatChanges(result.changes);
  }
  if (verbose && Object.keys(result.docStatus).length) {
    const lines = ['\n' + DASH, '文档变更状态:', DASH];
    for (const [doc, updated] of Object.entries(result.docStatus)) {
      lines.push('  ' + (updated ? '本次已修改' : '本次未修改') + ' ' + doc);
    }
    report += '\n' + lines.join('\n');
  }
  return report;
}

// CLI
function main() {
  const opts = parseCliArgs(process.argv, { base: undefined, targetRef: undefined });
  if (opts.help) {
    console.log('Usage: change_analyzer.js [paths...] [--mode working|staged|committed]');
    console.log('  [--base <revision> --target-ref <revision>] [-v] [--json]');
    return;
  }
  const mode = opts.mode || 'working';
  if (!['working', 'staged', 'committed'].includes(mode)) {
    throw new Error('Unknown change mode: ' + mode);
  }
  if (opts.exclude) {
    throw new Error('verify-change uses target path scopes, not --exclude');
  }
  if ((opts.base === undefined) !== (opts.targetRef === undefined)) {
    throw new Error('--base and --target-ref must be supplied together');
  }
  if (opts.base !== undefined && mode !== 'committed') {
    throw new Error('--base and --target-ref require --mode committed');
  }
  const results = targetRepositories(opts.targets).map((group) => {
    let error = group.error;
    if (!error) {
      try {
        return analyzeRepository(group, mode, opts);
      } catch (failure) {
        error = failure;
      }
    }
    return {
      repository_root: group.root,
      requested_paths: group.requested,
      complete: false,
      passed: false,
      error: error.message || String(error),
    };
  });
  const complete = results.every((result) => result.complete);
  const passed = complete && results.every((result) => result.passed);
  if (opts.json) {
    const clean = results.filter((result) => result.repository_root).map(({ report: _report, ...result }) => result);
    const output = complete && clean.length === 1 ? clean[0] : { passed, complete, repositories: clean };
    if (!complete) {
      output.error = results.find((result) => !result.complete).error;
      output.coverage = opts.targets.map((requested) => {
        const result = results.find((entry) => entry.requested_paths.includes(requested));
        return {
          path: requested,
          repository_root: result.repository_root,
          complete: result.complete,
          passed: result.passed,
          ...(result.error ? { error: result.error } : {}),
        };
      });
    }
    console.log(JSON.stringify(output, null, 2));
  } else {
    for (const result of results) {
      if (result.complete) {
        console.log('Repository: ' + result.repository_root + '\n' + formatReport(result.report, opts.verbose));
      } else {
        console.error(
          result.requested_paths.map((requested) => 'Target: ' + requested).join('\n') + '\n' + result.error
        );
      }
    }
  }
  process.exitCode = complete ? (passed ? 0 : 1) : 2;
}

if (require.main === module) {
  runCli(main);
}

module.exports = {
  classifyFile,
  getGitChanges,
};
