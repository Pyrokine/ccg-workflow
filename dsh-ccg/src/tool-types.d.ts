import type {
  ObjectValueSchemaSpec,
  ParameterSchemaSpec,
  ToolDefinition,
  ToolOutputDefinition,
} from '@deepseek-ai/dsh-tools'

/** Fields read by CCG tools; the executor may supply the complete SDK context. */
export interface InvocationContext {
  agent?: { id?: string; session?: { header?: { cwd?: string } } }
  signal?: AbortSignal
}

interface ToolDeclaration {
  name: string
  description: string
  parameters: ParameterSchemaSpec
  output: {
    schema: ObjectValueSchemaSpec
    render(args: never, value: never): Array<{ type: 'text'; text: string }>
    presentationMeta?: ToolOutputDefinition['presentationMeta']
  }
  execute(args: never, exec: InvocationContext): Promise<unknown>
}

/** 编译器返回 SDK 包装后的工具定义 */
export type ToolCompiler = <T extends ToolDeclaration>(definition: T) => ToolDefinition
