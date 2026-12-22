/**
 * Regression guard: a sub-agent told to use MCP must be given MCP.
 *
 * The wrapper skips MCP by default. The codex-exec executor does its own
 * retrieval, but its tools can differ from the Claude session's tools.
 */

import { readFileSync } from 'node:fs'
import { join } from 'pathe'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { injectConfigVariables, PACKAGE_ROOT } from '../installer-template'

/** Read command values without executing the template's JavaScript examples. */
function wrapperCalls(template: string): string[] {
  const text = readFileSync(join(PACKAGE_ROOT, 'templates', template), 'utf-8')
  const commands: string[] = []
  const readLiteral = (value: ts.Expression): string => {
    if (ts.isStringLiteralLike(value)) {
      return value.text
    }
    if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      return readLiteral(value.left) + readLiteral(value.right)
    }
    throw new Error(`Expected a literal command line in ${template}`)
  }
  for (const block of text.matchAll(/^ {0,3}```[^\n]*\n(?<code>[\s\S]*?)^ {0,3}```/gm)) {
    const source = ts.createSourceFile('example.js', block.groups!.code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Bash') {
        const argument = node.arguments[0]
        if (!argument || !ts.isObjectLiteralExpression(argument)) {
          throw new Error(`Expected a Bash object in ${template}`)
        }
        const property = argument.properties.find(
          (entry) => ts.isPropertyAssignment(entry) && entry.name.getText(source) === 'command'
        )
        if (!property || !ts.isPropertyAssignment(property)) {
          throw new Error(`Expected a command property in ${template}`)
        }
        const value = property.initializer
        if (ts.isStringLiteralLike(value)) {
          commands.push(value.text)
        } else if (
          ts.isCallExpression(value) &&
          ts.isPropertyAccessExpression(value.expression) &&
          value.expression.name.text === 'join' &&
          ts.isArrayLiteralExpression(value.expression.expression) &&
          value.arguments.length === 1 &&
          ts.isStringLiteralLike(value.arguments[0])
        ) {
          commands.push(value.expression.expression.elements.map(readLiteral).join(value.arguments[0].text))
        } else {
          throw new Error(`Unsupported command expression in ${template}`)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return commands.filter((command) => command.includes('codeagent-wrapper'))
}

/**
 * Lines that are inside a heredoc — i.e. text handed to the sub-agent rather
 * than instructions Claude follows itself.
 *
 * Pair the opener with its own tag in the decoded command value.
 */
function payloadLines(template: string): string[] {
  const lines = wrapperCalls(template).flatMap((command) => command.split('\n'))
  const payload: string[] = []
  let tag: string | undefined
  for (const line of lines) {
    if (tag === undefined) {
      const opener = line.match(/<<'(?<delimiter>[A-Z_]+)'/)
      if (opener) {
        tag = opener[1]
      }
      continue
    }
    if (line.trimStart().startsWith(tag)) {
      tag = undefined
      continue
    }
    payload.push(line)
  }
  return payload
}

describe('sub-agents that are told to use MCP get MCP', () => {
  const CODEX_EXEC = 'commands-legacy/codex-exec.md'

  it('every executor call in codex-exec passes --with-mcp', () => {
    const calls = wrapperCalls(CODEX_EXEC)
    expect(calls.length).toBeGreaterThan(0)

    // The executor is the one carrying the MCP-dependent payload; the reviewer
    // reads a diff and the fixer works from file:line, so neither should pay
    // the startup cost.
    const executors = calls.filter((line) => line.includes('EXEC_EOF'))
    expect(executors.length).toBe(3)
    for (const call of executors) {
      expect(call, `executor call must opt into MCP:\n${call}`).toContain('--with-mcp')
    }

    const others = calls.filter((line) => !line.includes('EXEC_EOF'))
    for (const call of others) {
      expect(call, `only the executor needs MCP:\n${call}`).not.toContain('--with-mcp')
    }
  })

  it('lets the executor use its own MCP tools or search locally', () => {
    const body = payloadLines(CODEX_EXEC).join('\n')
    expect(body).toMatch(/MCP.*search|search.*MCP/i)
    expect(body).toMatch(/\brg\b|\bgrep\b/)
    expect(body).toMatch(/documentation|docs/i)
    expect(body).not.toMatch(/ace-tool|context7|grok-search|mcp__|\{\{MCP_/i)
  })

  it.each(['planner', 'ui-ux-designer'])('keeps %s retrieval within its declared tools', (agent) => {
    const source = readFileSync(join(PACKAGE_ROOT, 'templates/commands/agents', `${agent}.md`), 'utf-8')
    const configured = injectConfigVariables(source, { mcpProvider: 'contextweaver' })
    expect(configured).toContain('tools: Read, Write, mcp__contextweaver__codebase-retrieval')
    expect(configured).toContain('"information_request":')
    expect(configured).not.toContain('ace-tool')

    for (const mcpProvider of ['skip', 'retired', 'constructor']) {
      const rendered = injectConfigVariables(source.replace(/\r?\n/g, '\r\n'), { mcpProvider })
      expect(rendered).toMatch(/^tools: Read, Write$/m)
      expect(rendered).toContain('`Read`')
      expect(rendered).not.toMatch(/ace-tool|mcp__|\{\{MCP_|\bGlob\b|\bGrep\b/)
    }
  })

  it.each([
    ['ace-tool', 'project_root_path', 'query'],
    ['ace-tool-rs', 'project_root_path', 'query'],
    ['contextweaver', 'repo_path', 'information_request'],
    ['fast-context', 'project_path', 'query'],
  ])('renders the path and query parameters for %s', (mcpProvider, root, query) => {
    for (const name of [
      'commands/agents/planner',
      'commands/agents/ui-ux-designer',
      'commands-legacy/plan',
      'commands-legacy/execute',
    ]) {
      const template = readFileSync(join(PACKAGE_ROOT, 'templates', `${name}.md`), 'utf-8')
      const rendered = injectConfigVariables(template, { mcpProvider })
      const quote = name.startsWith('commands/agents/') ? '"' : ''
      expect(rendered).toContain(`${quote}${root}${quote}:`)
      expect(rendered).toContain(`${quote}${query}${quote}:`)
      expect(rendered).not.toContain('{{MCP_')
      expect(injectConfigVariables(template, { mcpProvider: 'skip' })).not.toMatch(/\{\{MCP_|mcp__/)
    }
  })

  it('no other command template asks a sub-agent to call MCP', () => {
    // execute.md also names MCP, but there Claude itself is the caller — it is
    // the one running the slash command, and it holds the servers. This pins
    // the distinction so a future template does not quietly cross it.
    const mcpInPayload = payloadLines('commands-legacy/execute.md').filter((line) => line.includes('MCP'))
    expect(mcpInPayload, 'execute.md must keep MCP on the Claude side').toEqual([])
  })
})
