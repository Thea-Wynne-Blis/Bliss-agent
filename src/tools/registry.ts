/**
 * 工具注册表（SEC-03：清单启动时冻结）。
 *
 * 注意这里没有返回 Map，而是返回一个只有 get/has/list 的普通对象。
 * 原因：Object.freeze(new Map()) 冻不住 .set()——Map 的内部槽位不受
 * 属性冻结影响。要真正让"会话内不能增删工具"成立，就别把可写的
 * 结构暴露出去。
 */
import { bashTool } from './bash.ts'
import { editTool } from './edit.ts'
import { grepTool } from './grep.ts'
import { readTool } from './read.ts'
import type { AnyTool } from './spec.ts'
import { writeTool } from './write.ts'

export type ToolRegistry = {
  get(name: string): AnyTool | undefined
  has(name: string): boolean
  list(): readonly AnyTool[]
}

export function createToolRegistry(tools: readonly AnyTool[]): ToolRegistry {
  const map = new Map<string, AnyTool>()
  for (const tool of tools) {
    if (map.has(tool.name)) throw new Error(`工具重名：${tool.name}`)
    map.set(tool.name, tool)
  }
  const frozen = [...map.values()]

  return Object.freeze({
    get: (name: string) => map.get(name),
    has: (name: string) => map.has(name),
    list: () => frozen,
  })
}

/** Stage 0 的五个工具。没有网络工具、没有 MCP。 */
export function createDefaultRegistry(): ToolRegistry {
  return createToolRegistry([readTool, writeTool, editTool, bashTool, grepTool])
}
