# CCG 使用文档

在 Claude Code 中用 `/ccg:go` 描述目标和验收条件，日常工作由主会话完成，需要并行处理独立任务时再使用 Agent，其他模型按明确请求调用

## 从源码安装

准备 Git、可正常使用的 Claude Code CLI、Node.js（22.x 从 22.13.0 起，或 24.19.0 及以上）和 `package.json` 的 `packageManager` 字段指定的 pnpm 版本

```bash
git clone https://github.com/Pyrokine/ccg-workflow.git
cd ccg-workflow
pnpm install --frozen-lockfile
pnpm build
node bin/ccg.mjs init --skip-mcp
```

沿用现有登录时跳过 API 配置，前后端都选 Claude，使用轻量模式、v3 新版和「保留兼容安装」

`--skip-mcp` 会跳过 MCP 配置和向 Codex 的同步

## 第一个任务

在刚克隆的 `ccg-workflow` 目录执行 `claude`，在新会话中输入：

```text
/ccg:go 只读分析源码：doctor --json 只有警告时返回什么退出码？在哪里判断？
```

对照 `src/commands/doctor.ts` 中的 `doctor()` 检查答案：只有警告时返回 `0`，有失败项时返回 `1`

## 检查安装

在源码目录执行：

```bash
node bin/ccg.mjs doctor
```

检查结果包含安装版本、工作流、Hook 文件与注册状态，外部模型通过对应 CLI 调用时，也会检查所需工具

## 更新本地工作流

在现有源码目录更新并构建，再刷新本地安装：

```bash
git pull --ff-only
pnpm install --frozen-lockfile
pnpm build
node bin/ccg.mjs init --force --skip-prompt --skip-mcp
```

非交互更新沿用已保存的路由和安装偏好，`--skip-mcp` 保留现有 MCP 配置

## 使用说明与发布记录

- [中文说明](https://github.com/Pyrokine/ccg-workflow/blob/main/README.zh-CN.md)
- [English README](https://github.com/Pyrokine/ccg-workflow/blob/main/README.md)
- [DeepSeek Harness 插件说明](https://github.com/Pyrokine/ccg-workflow/blob/main/dsh-ccg/README.zh-CN.md)
- [版本发布](https://github.com/Pyrokine/ccg-workflow/releases)
- [更新记录](https://github.com/Pyrokine/ccg-workflow/blob/main/CHANGELOG.md)
- [发布规范](https://github.com/Pyrokine/ccg-workflow/blob/main/RELEASING.md)
