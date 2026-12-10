/**
 * 主循环的行为测试：用 mock provider 把"模型"换成一个确定性剧本，
 * 于是可以精确断言循环本身——轮数、停止原因、拒绝后的路径、中断。
 *
 * 这些断言比 demo 更有价值：demo 只证明"能跑通一次"，这里的用例证明
 * "在应该停的时候停"。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'

import { runAgent } from '../src/agent/loop.ts'
import { Session } from '../src/agent/session.ts'
import type { BeforeToolCall } from '../src/policy/hook.ts'
import { Ledger } from '../src/policy/ledger.ts'
import { createMockProvider, type MockPlan } from '../src/provider/mock.ts'
import { createDefaultRegistry } from '../src/tools/registry.ts'
import type { AgentEvent, Message } from '../src/types.ts'

const allowAll: BeforeToolCall = async () => undefined
const denyAll: BeforeToolCall = async () => ({ block: true, reason: '测试拒绝', rule: 'TEST' })

type FinalEvent = Extract<AgentEvent, { type: 'final' }>

function setup(plan: MockPlan, policy: BeforeToolCall = allowAll) {
  const root = mkdtempSync(path.join(tmpdir(), 'bliss-loop-'))
  const session = Session.create(root, root)
  const ledger = new Ledger(session.ledgerFile, session.id)
  const controller = new AbortController()
  const events: AgentEvent[] = []

  const run = async (): Promise<{ final: FinalEvent; events: AgentEvent[] }> => {
    const iterator = runAgent({
      provider: createMockProvider({ plan }),
      registry: createDefaultRegistry(),
      policy,
      ledger,
      session,
      hasUI: true,
      toolContext: { root, signal: controller.signal, limits: { bashTimeoutMs: 5_000, maxOutputBytes: 8_000 } },
      systemPrompt: '测试用系统提示',
      task: '测试任务',
      budget: { maxChars: 200_000, keepTail: 4 },
      maxTurns: 10,
      signal: controller.signal,
      maxToolResultBytes: 8_000,
    })
    for await (const event of iterator) events.push(event)
    const final = events.find((event): event is FinalEvent => event.type === 'final')
    assert.ok(final !== undefined, '循环必须发出 final 事件')
    return { final, events }
  }

  return { run, events, session, root, controller }
}

function readSession(file: string): Message[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as { type: string; message?: Message })
    .filter((entry) => entry.type === 'message' && entry.message !== undefined)
    .map((entry) => entry.message as Message)
}

test('模型不再调用工具时立即收工', async () => {
  const { run, session } = setup(() => ({ final: '做完了' }))
  const { final } = await run()
  assert.equal(final.reason, 'completed')
  assert.equal(final.text, '做完了')

  const messages = readSession(session.eventsFile)
  assert.equal(messages.length, 3) // system + user + assistant
  assert.equal(messages[0]?.role, 'system')
  assert.equal(messages[2]?.role, 'assistant')
})

test('无进展检测：同一操作+同一结果第 3 次就停', async () => {
  const plan: MockPlan = () => ({ toolCalls: [{ name: 'read', args: { path: 'does-not-exist.txt' } }] })
  const { run, events } = setup(plan)
  const { final } = await run()

  assert.equal(final.reason, 'no_progress')
  const turns = events.filter((event) => event.type === 'turn_start').length
  assert.equal(turns, 3)
})

test('策略拒绝后模型看到拒绝原因，账本记为 deny', async () => {
  const plan: MockPlan = (messages) => {
    const sawTool = messages.some((message) => message.role === 'tool')
    if (sawTool) return { final: '被拒了，停手' }
    return { toolCalls: [{ name: 'write', args: { path: 'a.txt', content: 'x' } }] }
  }
  const { run, session } = setup(plan, denyAll)
  const { final } = await run()

  assert.equal(final.reason, 'completed')
  const toolMessage = readSession(session.eventsFile).find((message) => message.role === 'tool')
  assert.ok(toolMessage !== undefined && toolMessage.role === 'tool')
  assert.equal(toolMessage.denied, true)
  assert.match(toolMessage.content, /测试拒绝/)

  const ledger = readFileSync(session.ledgerFile, 'utf8').trim().split('\n')
  assert.equal(ledger.length, 1)
  assert.equal((JSON.parse(ledger[0] ?? '{}') as Record<string, unknown>)['decision'], 'deny')
})

test('已中断的信号不会进入模型调用', async () => {
  const { run, controller, session } = setup(() => ({ final: '不该走到这里' }))
  controller.abort()
  const { final } = await run()

  assert.equal(final.reason, 'aborted')
  // 任务在开跑前就落盘了（system + user），所以中断后仍可 --resume；
  // 但没有任何 assistant/tool 消息——说明一次模型调用都没发生
  assert.equal(readSession(session.eventsFile).length, 2)
})
