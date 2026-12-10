/**
 * Provider 契约。
 *
 * 这一层的唯一职责：把"模型"变成一个 AsyncIterable<ProviderEvent>。
 * 内核不知道 SSE 存在，也不知道 OpenAI 的 tool_calls 增量长什么样。
 *
 * 为什么 tool_call 用 index 而不是 id：OpenAI 兼容端点在流式里把同一个
 * tool_call 拆成多帧，靠 index 归并；id 可能只在第一帧出现，后面的帧
 * 只带 id 的一部分或干脆没有。按 id 归并会在真实端点上出错，
 * 这是接真模型时最常踩的坑之一。
 */
import type { Message } from '../types.ts'

export type ToolSchemaForModel = {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export type ChatRequest = {
  model: string
  messages: readonly Message[]
  tools: readonly ToolSchemaForModel[]
  signal: AbortSignal
  maxOutputTokens?: number
  temperature?: number
}

export type ProviderEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'tool_call_delta'; index: number; id?: string; name?: string; argumentsDelta?: string }
  | { type: 'usage'; promptTokens: number; completionTokens: number }
  | { type: 'finish'; reason: 'stop' | 'tool_calls' | 'length' }

export type ProviderName = 'mock' | 'deepseek' | 'openai'

export type Provider = {
  name: string
  model: string
  stream(request: ChatRequest): AsyncIterable<ProviderEvent>
}
