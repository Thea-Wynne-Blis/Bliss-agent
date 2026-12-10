/**
 * 只有五种消息角色之外的第三种东西：数据形状。
 *
 * 这里刻意用 discriminated union 而不是 interface + 可选字段：
 * 一旦某个分支少写字段，编译器立刻报错。harness 出 bug 最多的地方
 * 就是"消息形状对不上"，把它交给编译器比交给运行时断言便宜。
 */

export type ToolCall = {
  id: string
  name: string
  /**
   * 模型产出的原始 JSON 字符串，故意保持"字符串"形态。
   * 它是不可信输入，解析与校验都必须在执行点做一次（fail-closed 入口），
   * 不能在这里提前 parse 成对象——那会让"校验过一次"变成默认假设。
   */
  argumentsJson: string
}

export type Message =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls: ToolCall[] }
  | {
      role: 'tool'
      toolCallId: string
      name: string
      content: string
      /** 落盘时被截断过（SEC-06/SEC-07） */
      truncated: boolean
      /** 这条结果是"被策略拒绝"，不是工具真实输出（SEC-01） */
      denied: boolean
    }

/** 工具执行过程中向 UI 抛的事件 */
export type ToolEvent =
  | { type: 'progress'; text: string }
  | { type: 'result'; text: string; truncated?: boolean }

/** 工具拿到的执行上下文。signal 从第一天就在，后面加中断不用改签名。 */
export type ToolContext = {
  /** 工作区根，已 realpath */
  root: string
  signal: AbortSignal
  limits: ToolLimits
}

export type ToolLimits = {
  bashTimeoutMs: number
  /** 单次工具输出上限（字节），超出截断并标记 */
  maxOutputBytes: number
}

/** 外层（CLI/UI）观察到的事件流 */
export type AgentEvent =
  | { type: 'turn_start'; turn: number }
  | { type: 'text_delta'; text: string }
  | { type: 'assistant_message'; content: string; toolCalls: ToolCall[] }
  | { type: 'tool_start'; tool: string; callId: string }
  | { type: 'tool_progress'; tool: string; text: string }
  | { type: 'tool_end'; tool: string; callId: string; ok: boolean; summary: string }
  | { type: 'usage'; promptTokens: number; completionTokens: number }
  | { type: 'notice'; text: string }
  | { type: 'final'; reason: StopReason; text: string }
  | { type: 'error'; message: string }

export type StopReason =
  | 'completed'
  | 'max_turns'
  | 'no_progress'
  | 'aborted'
  | 'error'
