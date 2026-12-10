/**
 * 上下文预算与压缩（SEC-07）。
 *
 * Stage 0 的压缩是**确定性**的，不调模型：
 *   1. 先省旧工具输出（把正文换成一句占位），因为它们涨得最快
 *   2. 还不够就从最老处整段丢掉，但只在 user 消息边界上切——
 *      OpenAI 兼容端点要求每条 tool 消息都能对上前面 assistant 的
 *      tool_calls，切在中间会直接 400
 *
 * 为什么先不做"模型摘要"：摘要会引入一次额外调用，而 Stage 0 连真端点
 * 都没有。先让"预算—压缩—会话续跑"这条链路在确定性规则下跑通，等
 * Stage 1 有真模型再换成摘要式压缩，接口不变。
 *
 * 首条 system 和首条 user（任务本身）永远钉住：丢了任务的会话没法继续。
 */
import type { Message } from '../types.ts'

export type ContextBudget = {
  /** 字符预算（比 token 好算，误差约 2 倍以内，够用） */
  maxChars: number
  /** 尾部至少保留多少条消息不参与压缩 */
  keepTail: number
}

export const DEFAULT_BUDGET: ContextBudget = { maxChars: 160_000, keepTail: 8 }

/**
 * 插入历史中的压缩说明（P2）：**常量文本**，不含任何外部内容、路径与会话变量。
 * 具体的丢弃条数由 loop 作为 notice 事件推给使用者，不进 system 消息。
 */
const COMPACTION_NOTICE =
  '[上下文压缩] 更早的消息与旧工具输出已省略，任务原文保留在首条 user 消息中。'

export function estimateChars(messages: readonly Message[]): number {
  let total = 0
  for (const message of messages) {
    if (message.role === 'tool') total += message.content.length
    else if (message.role === 'assistant') {
      total += message.content.length
      for (const call of message.toolCalls) total += call.argumentsJson.length + call.name.length + 40
    } else total += message.content.length
    total += 16
  }
  return total
}

export function estimateTokens(messages: readonly Message[]): number {
  return Math.ceil(estimateChars(messages) / 3.5)
}

export type CompactResult = {
  messages: Message[]
  stubbedToolResults: number
  droppedMessages: number
  changed: boolean
}

const STUB = '[旧工具输出已省略：为节省上下文，正文被替换]'

export function compact(messages: readonly Message[], budget: ContextBudget): CompactResult {
  const out = messages.slice()
  const pinned = Math.min(2, out.length) // system + 首条 user
  let stubbed = 0
  let dropped = 0

  const size = (): number => estimateChars(out)
  if (size() <= budget.maxChars) {
    return { messages: out, stubbedToolResults: 0, droppedMessages: 0, changed: false }
  }

  // 第一步：省旧工具输出
  const stubLimit = Math.max(pinned, out.length - budget.keepTail)
  for (let i = pinned; i < stubLimit; i += 1) {
    const message = out[i]
    if (message === undefined) continue
    if (message.role === 'tool' && message.content.length > STUB.length && message.content !== STUB) {
      out[i] = { ...message, content: STUB, truncated: true }
      stubbed += 1
      if (size() <= budget.maxChars) break
    }
  }

  // 第二步：在 user 边界整段丢弃最老的部分
  while (size() > budget.maxChars) {
    let cut = -1
    for (let i = pinned; i < out.length - budget.keepTail; i += 1) {
      if (out[i]?.role === 'user') {
        cut = i
        break
      }
    }
    if (cut <= pinned) break // 找不到可切的边界就停，避免切坏结构

    dropped += cut - pinned
    out.splice(pinned, cut - pinned)
  }

  const changed = stubbed > 0 || dropped > 0
  if (changed && dropped > 0) {
    const notice: Message = {
      role: 'system',
      content: COMPACTION_NOTICE,
    }
    out.splice(pinned, 0, notice)
  }

  return { messages: out, stubbedToolResults: stubbed, droppedMessages: dropped, changed }
}
