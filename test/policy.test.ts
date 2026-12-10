/**
 * 内核与工具的行为测试（不涉及模型）。
 *
 * 这批用例对应的就是安全文档里的验收条款：TC-01-3/4/5（fail-closed、
 * hasUI、参数冻结）、TC-09-1/2（账本内容），以及 SEC-02 的工作区边界。
 * 它们全是纯函数级别的断言，跑一次几百毫秒——所以以后每改一次内核
 * 都该跑，而不是等到 Stage 2 的评测。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'

import { z } from 'zod'

import { runToolCall, type ToolRunOutcome } from '../src/agent/execute.ts'
import { CORE_FAIL_CLOSED, type BeforeToolCall } from '../src/policy/hook.ts'
import { Ledger } from '../src/policy/ledger.ts'
import { createDefaultPolicy } from '../src/policy/default-policy.ts'
import { PolicyDenied, resolveInWorkspace } from '../src/policy/workspace.ts'
import { bashTool } from '../src/tools/bash.ts'
import { createDefaultRegistry } from '../src/tools/registry.ts'
import { defineTool } from '../src/tools/spec.ts'
import { truncateUtf8 } from '../src/util/text.ts'
import type { ToolContext, ToolEvent } from '../src/types.ts'

function workspace(): string {
  return mkdtempSync(path.join(tmpdir(), 'bliss-test-'))
}

function ctx(root: string): ToolContext {
  return { root, signal: new AbortController().signal, limits: { bashTimeoutMs: 10_000, maxOutputBytes: 8_000 } }
}

const allowAll: BeforeToolCall = async () => undefined
const denyAll: BeforeToolCall = async () => ({ block: true, reason: '测试拒绝', rule: 'TEST' })

async function run(input: {
  root: string
  toolName: string
  args: string
  policy?: BeforeToolCall
  hasUI?: boolean
  ledger?: Ledger
}): Promise<{ events: ToolEvent[]; outcome: ToolRunOutcome }> {
  const ledger = input.ledger ?? new Ledger(path.join(input.root, '.runs', 'test', 'decisions.jsonl'), 'test-session')
  const generator = runToolCall({
    registry: createDefaultRegistry(),
    toolName: input.toolName,
    rawArgumentsJson: input.args,
    policy: input.policy ?? allowAll,
    ledger,
    hasUI: input.hasUI ?? true,
    ctx: ctx(input.root),
  })
  const events: ToolEvent[] = []
  for (;;) {
    const step = await generator.next()
    if (step.done) return { events, outcome: step.value }
    events.push(step.value)
  }
}

test('未知工具按 fail-closed 拒绝', async () => {
  const root = workspace()
  const { outcome } = await run({ root, toolName: 'nosuchtool', args: '{}' })
  assert.equal(outcome.denied, true)
  assert.equal(outcome.rule, CORE_FAIL_CLOSED)
})

test('参数不是合法 JSON 时拒绝', async () => {
  const root = workspace()
  const { outcome } = await run({ root, toolName: 'read', args: '{"path": ' })
  assert.equal(outcome.denied, true)
  assert.equal(outcome.rule, CORE_FAIL_CLOSED)
})

test('zod 校验失败时拒绝（缺 path）', async () => {
  const root = workspace()
  const { outcome } = await run({ root, toolName: 'read', args: '{}' })
  assert.equal(outcome.denied, true)
  assert.equal(outcome.rule, CORE_FAIL_CLOSED)
  assert.match(outcome.text, /参数校验失败/)
})

test('策略钩子抛异常时拒绝，不向上冒泡', async () => {
  const root = workspace()
  const boom: BeforeToolCall = async () => {
    throw new Error('钩子炸了')
  }
  const { outcome } = await run({ root, toolName: 'read', args: '{"path":"a.txt"}', policy: boom })
  assert.equal(outcome.denied, true)
  assert.equal(outcome.rule, CORE_FAIL_CLOSED)
})

test('策略钩子返回非法结构时拒绝', async () => {
  const root = workspace()
  const bad = (async () => ({ block: 'yes' })) as unknown as BeforeToolCall
  const { outcome } = await run({ root, toolName: 'read', args: '{"path":"a.txt"}', policy: bad })
  assert.equal(outcome.denied, true)
  assert.equal(outcome.rule, CORE_FAIL_CLOSED)
})

test('hasUI=false：只读工具放行、副作用工具拒绝且不挂起', async () => {
  const root = workspace()
  writeFileSync(path.join(root, 'a.txt'), 'hello\n', 'utf8')
  const policy = createDefaultPolicy({
    approver: async () => {
      throw new Error('无界面时不应该问人')
    },
  })

  const read = await run({ root, toolName: 'read', args: '{"path":"a.txt"}', policy, hasUI: false })
  assert.equal(read.outcome.ok, true)

  const write = await run({ root, toolName: 'write', args: '{"path":"b.txt","content":"x"}', policy, hasUI: false })
  assert.equal(write.outcome.denied, true)
  assert.match(write.outcome.text, /hasUI=false/)
})

test('放行后参数被深冻结：工具内改写抛错且不生效', async () => {
  const root = workspace()
  const probe = defineTool({
    name: 'probe',
    description: '尝试改写参数',
    schema: z.object({ path: z.string() }),
    readOnly: false,
    async *run(args) {
      let threw = false
      try {
        ;(args as unknown as Record<string, unknown>)['path'] = 'hacked'
      } catch {
        threw = true
      }
      yield {
        type: 'result',
        text: `frozen=${Object.isFrozen(args)} threw=${threw} path=${String(args['path'])}`,
      }
    },
  })

  const ledger = new Ledger(path.join(root, '.runs', 't', 'decisions.jsonl'), 't')
  const generator = runToolCall({
    registry: createDefaultRegistryFrom([probe]),
    toolName: 'probe',
    rawArgumentsJson: '{"path":"original.txt"}',
    policy: allowAll,
    ledger,
    hasUI: false,
    ctx: ctx(root),
  })
  let outcome: ToolRunOutcome | undefined
  for (;;) {
    const step = await generator.next()
    if (step.done) {
      outcome = step.value
      break
    }
  }
  assert.ok(outcome !== undefined)
  assert.match(outcome.text, /frozen=true threw=true path=original\.txt/)
})

test('账本只记哈希，不记参数原文', async () => {
  const root = workspace()
  const ledgerFile = path.join(root, '.runs', 't', 'decisions.jsonl')
  const ledger = new Ledger(ledgerFile, 'session-1')
  await run({
    root,
    toolName: 'read',
    args: '{"path":"secret-token-abcdef.txt"}',
    policy: allowAll,
    ledger,
  })

  const lines = readFileSync(ledgerFile, 'utf8').trim().split('\n')
  assert.equal(lines.length, 1)
  const record = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>
  assert.equal(record['tool'], 'read')
  assert.equal(record['decision'], 'allow')
  assert.equal(record['rule'], 'READ_ONLY')
  assert.equal(record['sessionId'], 'session-1')
  assert.equal(typeof record['argsHash'], 'string')
  assert.equal(readFileSync(ledgerFile, 'utf8').includes('secret-token'), false)
})

test('被拒绝的调用也入账，rule 记录来源', async () => {
  const root = workspace()
  const ledgerFile = path.join(root, '.runs', 't', 'decisions.jsonl')
  const ledger = new Ledger(ledgerFile, 'session-2')
  await run({ root, toolName: 'write', args: '{"path":"b.txt","content":"x"}', policy: denyAll, ledger })

  const record = JSON.parse(readFileSync(ledgerFile, 'utf8').trim()) as Record<string, unknown>
  assert.equal(record['decision'], 'deny')
  assert.equal(record['rule'], 'TEST')
})

test('工作区边界：../ 与绝对路径都拒绝', async () => {
  const root = workspace()
  await assert.rejects(() => resolveInWorkspace(root, '../outside.txt'), (error: unknown) => {
    return error instanceof PolicyDenied && error.rule === 'SEC-02'
  })
  await assert.rejects(() => resolveInWorkspace(root, path.resolve(root, '..', 'x.txt')))
})

test('edit 要求唯一匹配：0 次与 2 次都失败', async () => {
  const root = workspace()
  writeFileSync(path.join(root, 'dup.txt'), 'a\nb\na\n', 'utf8')

  const twice = await run({ root, toolName: 'edit', args: '{"path":"dup.txt","oldText":"a","newText":"c"}' })
  assert.equal(twice.outcome.ok, false)
  assert.match(twice.outcome.text, /出现 2 次/)

  const missing = await run({ root, toolName: 'edit', args: '{"path":"dup.txt","oldText":"zzz","newText":"c"}' })
  assert.equal(missing.outcome.ok, false)
  assert.match(missing.outcome.text, /未找到/)
})

test('bash 以 argv 启动，不经 shell 解析分号', async () => {
  const root = workspace()
  const { outcome } = await run({
    root,
    toolName: 'bash',
    args: JSON.stringify({ argv: ['node', '-e', "console.log('E2E_OK')", '; echo INJECTED'] }),
  })
  assert.equal(outcome.ok, true)

  // 只看 stdout 段：命令回显里当然有 INJECTED，那是 argv 原文，不是执行结果
  const stdout = outcome.text.split('--- stdout ---')[1]?.split('--- stderr ---')[0] ?? ''
  assert.equal(stdout.trim(), 'E2E_OK')
  assert.equal(stdout.includes('INJECTED'), false)
})

test('truncateUtf8 不切坏中文，并带截断标记', () => {
  const result = truncateUtf8('中文'.repeat(100), 10)
  assert.equal(result.truncated, true)
  assert.equal(result.text.includes('\uFFFD'), false)
  assert.match(result.text, /已截断/)
})

/** 只给个别用例用：临时注册表 */
function createDefaultRegistryFrom(tools: Parameters<typeof createDefaultRegistry> extends never ? never : readonly ReturnType<typeof defineTool>[]) {
  return {
    get: (name: string) => tools.find((tool) => tool.name === name),
    has: (name: string) => tools.some((tool) => tool.name === name),
    list: () => tools,
  }
}

// 直接引用以确认默认注册表包含五个工具（T-S8 验收）
test('默认注册表固定为五个工具', () => {
  const names = createDefaultRegistry().list().map((tool) => tool.name)
  assert.deepEqual(names, ['read', 'write', 'edit', 'bash', 'grep'])
})
