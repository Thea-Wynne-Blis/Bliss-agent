/**
 * OpenAI 兼容端点（SSE 流式）。
 *
 * 这一层只做三件事：把内部消息翻译成 wire 格式、逐行解 SSE、把增量
 * 翻译成 ProviderEvent。所有"协议细节"都关在这个文件里——换 Provider
 * 不动内核，内核也不认识 `choices[0].delta`。
 *
 * 三个真实世界的坑，这里都处理了：
 *   1. tool_call 在流里被拆成多帧，只能按 `index` 归并（id 可能缺席）
 *   2. `data: [DONE]` 之后还可能有 usage 帧，所以不能收到 finish_reason 就 return
 *   3. 非 200 的响应体可能是 HTML 错误页，直接丢给模型会让它开始瞎猜，
 *      必须转成带状态码的异常，并且在抛之前脱敏
 */
import { redact } from '../policy/redact.ts'
import type { Message } from '../types.ts'
import type { ChatRequest, Provider, ProviderEvent } from './types.ts'

export type OpenAiProviderOptions = {
  baseUrl: string
  model: string
  apiKey: string
  name?: string
}

type WireMessage = Record<string, unknown>

type StreamChunk = {
  choices?: Array<{
    delta?: {
      content?: string | null
      tool_calls?: Array<{
        index?: number
        id?: string
        function?: { name?: string; arguments?: string }
      }>
    }
    finish_reason?: string | null
  }>
  usage?: { prompt_tokens?: number; completion_tokens?: number }
}

function toWireMessages(messages: readonly Message[]): WireMessage[] {
  return messages.map((message): WireMessage => {
    switch (message.role) {
      case 'system':
        return { role: 'system', content: message.content }
      case 'user':
        return { role: 'user', content: message.content }
      case 'tool':
        return { role: 'tool', tool_call_id: message.toolCallId, content: message.content }
      case 'assistant':
        if (message.toolCalls.length === 0) {
          return { role: 'assistant', content: message.content }
        }
        return {
          role: 'assistant',
          content: message.content === '' ? null : message.content,
          tool_calls: message.toolCalls.map((call) => ({
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: call.argumentsJson },
          })),
        }
    }
  })
}

function mapFinishReason(reason: string | null | undefined): 'stop' | 'tool_calls' | 'length' {
  if (reason === 'tool_calls' || reason === 'function_call') return 'tool_calls'
  if (reason === 'length') return 'length'
  return 'stop'
}

export function createOpenAiProvider(options: OpenAiProviderOptions): Provider {
  const baseUrl = options.baseUrl.replace(/\/+$/, '')
  if (baseUrl === '') throw new Error('缺少 BLISS_BASE_URL')

  return {
    name: options.name ?? 'openai',
    model: options.model,

    async *stream(request: ChatRequest): AsyncIterable<ProviderEvent> {
      const body = {
        model: request.model,
        messages: toWireMessages(request.messages),
        stream: true,
        stream_options: { include_usage: true },
        ...(request.tools.length > 0
          ? {
              tools: request.tools.map((tool) => ({
                type: 'function',
                function: { name: tool.name, description: tool.description, parameters: tool.parameters },
              })),
            }
          : {}),
        ...(request.maxOutputTokens !== undefined ? { max_tokens: request.maxOutputTokens } : {}),
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      }

      const response = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'text/event-stream',
          authorization: `Bearer ${options.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: request.signal,
      }).catch((error: unknown) => {
        // 连不上时把底层原因带上：只报 "fetch failed" 没法排查
        if (error instanceof Error && error.name === 'AbortError') throw error
        const describe = (value: unknown): string => {
          type Node = { code?: string; message?: string; cause?: unknown }
          let node = value as Node | undefined
          let deepest = ''
          for (let depth = 0; node !== undefined && depth < 5; depth += 1) {
            if (typeof node.code === 'string') return node.code
            if (typeof node.message === 'string' && node.message !== '') deepest = node.message
            node = node.cause as Node | undefined
          }
          return deepest
        }
        throw new Error(`连不上模型端点 ${baseUrl}：${describe(error) || '原因未知'}`)
      })

      if (!response.ok) {
        const detail = await response.text().catch(() => '')
        throw new Error(
          `模型端点返回 HTTP ${response.status}：${redact(detail.slice(0, 300) || response.statusText)}`,
        )
      }
      if (response.body === null) {
        throw new Error('模型端点没有返回响应体（不是流式响应？）')
      }

      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let finishReason: 'stop' | 'tool_calls' | 'length' = 'stop'
      let sawFinish = false

      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break

          buffer += decoder.decode(value, { stream: true })

          let newlineIndex = buffer.indexOf('\n')
          while (newlineIndex >= 0) {
            const line = buffer.slice(0, newlineIndex).trim()
            buffer = buffer.slice(newlineIndex + 1)
            newlineIndex = buffer.indexOf('\n')

            if (line === '' || line.startsWith(':')) continue
            if (!line.startsWith('data:')) continue

            const payload = line.slice(5).trim()
            if (payload === '[DONE]') {
              buffer = ''
              break
            }

            let chunk: StreamChunk
            try {
              chunk = JSON.parse(payload) as StreamChunk
            } catch {
              continue // 半行/脏帧直接跳过，别让解析错误毁掉整轮
            }

            const choice = chunk.choices?.[0]
            const delta = choice?.delta

            if (typeof delta?.content === 'string' && delta.content !== '') {
              yield { type: 'text_delta', text: delta.content }
            }

            if (Array.isArray(delta?.tool_calls)) {
              for (const call of delta.tool_calls) {
                yield {
                  type: 'tool_call_delta',
                  index: typeof call.index === 'number' ? call.index : 0,
                  ...(call.id !== undefined ? { id: call.id } : {}),
                  ...(call.function?.name !== undefined ? { name: call.function.name } : {}),
                  ...(call.function?.arguments !== undefined ? { argumentsDelta: call.function.arguments } : {}),
                }
              }
            }

            if (chunk.usage) {
              yield {
                type: 'usage',
                promptTokens: chunk.usage.prompt_tokens ?? 0,
                completionTokens: chunk.usage.completion_tokens ?? 0,
              }
            }

            if (choice?.finish_reason) {
              finishReason = mapFinishReason(choice.finish_reason)
              sawFinish = true
            }
          }
        }
      } finally {
        reader.cancel().catch(() => {})
      }

      yield { type: 'finish', reason: sawFinish ? finishReason : 'stop' }
    },
  }
}
