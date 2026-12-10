/**
 * 工具规格与类型擦除。
 *
 * 每个工具都有自己的参数类型 S，但注册表要同时装下五个不同 S 的工具。
 * 这里用 defineTool 在注册那一刻把类型擦掉：
 *   - 对外（内核）只暴露 parse / run 两个与 S 无关的入口
 *   - 对内（工具实现）保留完整的 z.infer<S> 类型推导
 * 于是内核不需要 AnyTool，工具作者也不需要 any。
 *
 * zod schema 顺便一物两用：做入参校验，同时生成给模型看的 JSON Schema。
 * 两处若各写一份，迟早漂移。
 */
import { z } from 'zod'

import type { ToolContext, ToolEvent } from '../types.ts'
import { deepFreeze } from '../util/freeze.ts'

export type ToolSpec<S> = {
  name: string
  description: string
  schema: z.ZodType<S>
  readOnly: boolean
  run(args: S, ctx: ToolContext): AsyncIterable<ToolEvent>
}

export type ToolParseOk = { ok: true; value: Readonly<Record<string, unknown>> }
export type ToolParseErr = { ok: false; error: string }
export type ToolParseResult = ToolParseOk | ToolParseErr

export type AnyTool = {
  name: string
  description: string
  readOnly: boolean
  parse(input: unknown): ToolParseResult
  run(value: Readonly<Record<string, unknown>>, ctx: ToolContext): AsyncIterable<ToolEvent>
  jsonSchema(): Record<string, unknown>
}

export function defineTool<S extends Record<string, unknown>>(spec: ToolSpec<S>): AnyTool {
  return {
    name: spec.name,
    description: spec.description,
    readOnly: spec.readOnly,
    parse(input) {
      const result = spec.schema.safeParse(input)
      if (!result.success) {
        const detail = result.error.issues
          .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
          .join('; ')
        return { ok: false, error: detail || '参数不合法' }
      }
      // 先冻结再交出去：工具实现里改参数会抛错，而不是悄悄改掉副作用
      return { ok: true, value: deepFreeze(result.data) as Readonly<Record<string, unknown>> }
    },
    run(value, ctx) {
      return spec.run(value as S, ctx)
    },
    jsonSchema() {
      try {
        return z.toJSONSchema(spec.schema, { io: 'input' }) as Record<string, unknown>
      } catch {
        return { type: 'object' }
      }
    },
  }
}
