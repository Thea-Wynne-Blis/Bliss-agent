/**
 * Mock Provider：按剧本演一个模型，不需要任何端点。
 *
 * 为什么第一个要写它，而不是先接真模型：
 *   接真模型时，一个 bug 可能来自模型、网络、端点兼容、你的循环——
 *   四个变量一起动，你分不清是哪个。mock 把其中三个按死，只剩"你的
 *   循环对不对"。同一条任务跑一次 30 毫秒，改一行立刻能验证。
 *
 * 它刻意**按真实 provider 的协议形状**吐事件（tool_call 拆成多帧、
 * 先 id+name 再 arguments、最后 finish），这样内核的拼装逻辑在 mock
 * 下就被真跑过一遍，换真端点时不用重写。
 *
 * 剧本是函数而不是数组：它能看到上一次工具结果，于是"改完再跑一次
 * 测试"这种真实的多轮行为也被测到了。
 */
import type { Message } from '../types.ts'
import type { ChatRequest, Provider, ProviderEvent } from './types.ts'

export type MockToolCall = { name: string; args: Record<string, unknown> }

export type MockStep = { text?: string; toolCalls?: MockToolCall[] } | { final: string }

export type MockPlan = (messages: readonly Message[]) => MockStep

function* splitText(text: string, size = 24): Generator<string> {
  for (let i = 0; i < text.length; i += size) {
    yield text.slice(i, i + size)
  }
}

function lastToolContent(messages: readonly Message[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message?.role === 'tool') return message.content
  }
  return ''
}

function assistantTurns(messages: readonly Message[]): number {
  return messages.filter((message) => message.role === 'assistant').length
}

/** Stage 0 的验收剧本：读 → 改 → 跑 → 收工 */
export const greetingPlan: MockPlan = (messages) => {
  const seen = lastToolContent(messages)
  const turns = assistantTurns(messages)

  if (seen.includes('PASS')) {
    return { final: '已把 demo/greeting.txt 改成 world，`node demo/check.js` 退出码 0，任务完成。' }
  }
  if (turns === 0) {
    return { text: '先读一下文件再动手。', toolCalls: [{ name: 'read', args: { path: 'demo/greeting.txt' } }] }
  }
  // 已经是对的（重复跑时）：直接验证
  if (seen.includes('world')) {
    return { text: '文件已经是 world，直接跑检查。', toolCalls: [{ name: 'bash', args: { argv: ['node', 'demo/check.js'] } }] }
  }
  if (turns === 1) {
    return {
      text: '把 hello 换成 world。',
      toolCalls: [{ name: 'edit', args: { path: 'demo/greeting.txt', oldText: 'hello', newText: 'world' } }],
    }
  }
  if (turns === 2) {
    return { text: '跑检查。', toolCalls: [{ name: 'bash', args: { argv: ['node', 'demo/check.js'] } }] }
  }
  return { final: `检查没通过。最后一次工具输出：\n${seen.slice(0, 400)}` }
}

export type MockProviderOptions = {
  plan?: MockPlan
  model?: string
}

export function createMockProvider(options: MockProviderOptions = {}): Provider {
  const plan = options.plan ?? greetingPlan

  return {
    name: 'mock',
    model: options.model ?? 'mock-1',

    async *stream(request: ChatRequest): AsyncIterable<ProviderEvent> {
      if (request.signal.aborted) return

      const step = plan(request.messages)

      if ('final' in step) {
        for (const piece of splitText(step.final)) {
          if (request.signal.aborted) return
          yield { type: 'text_delta', text: piece }
        }
        yield {
          type: 'usage',
          promptTokens: Math.ceil(JSON.stringify(request.messages).length / 4),
          completionTokens: Math.ceil(step.final.length / 4),
        }
        yield { type: 'finish', reason: 'stop' }
        return
      }

      if (step.text !== undefined) {
        for (const piece of splitText(step.text)) {
          if (request.signal.aborted) return
          yield { type: 'text_delta', text: piece }
        }
      }

      const toolCalls = step.toolCalls ?? []
      // 与真实端点一致：第一帧带 id + name，参数分两帧吐
      for (let index = 0; index < toolCalls.length; index += 1) {
        const call = toolCalls[index]
        if (call === undefined) continue
        const id = `mock_${index}_${Math.random().toString(36).slice(2, 8)}`
        const argsJson = JSON.stringify(call.args)
        const head = argsJson.slice(0, Math.ceil(argsJson.length / 2))
        const tail = argsJson.slice(head.length)

        yield { type: 'tool_call_delta', index, id, name: call.name }
        yield { type: 'tool_call_delta', index, argumentsDelta: head }
        if (tail !== '') yield { type: 'tool_call_delta', index, argumentsDelta: tail }
      }

      yield {
        type: 'usage',
        promptTokens: Math.ceil(JSON.stringify(request.messages).length / 4),
        completionTokens: 32,
      }
      yield { type: 'finish', reason: toolCalls.length > 0 ? 'tool_calls' : 'stop' }
    },
  }
}
