/**
 * 审批界面（SEC-01 / P4：展示「真实参数」）。
 *
 * 一条铁律：展示的东西必须是即将执行的**同一个对象**。所以这里只读
 * 已经过 zod 校验、并且马上要被冻结的 args——不接受"另算一份摘要"。
 *
 * 长内容（write 的整个文件）会做展示截断，但会同时打印内容的 sha256
 * 前 8 位；同一个哈希也会进决策账本。事后比对"我批准的是不是它"靠这个，
 * 而不是靠记忆。这条已在安全文档的剩余风险里登记。
 */
import { createHash } from 'node:crypto'
import * as readline from 'node:readline/promises'

const MAX_PREVIEW_CHARS = 6000
const MAX_PREVIEW_LINES = 120

export type ApprovalRequest = {
  tool: string
  rule: string
  summary: string
}

export type Approver = (request: ApprovalRequest) => Promise<boolean>

export function sha8(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 8)
}

function preview(text: string): string {
  const lines = text.split('\n')
  const byLine = lines.slice(0, MAX_PREVIEW_LINES).join('\n')
  const clipped = byLine.length > MAX_PREVIEW_CHARS ? byLine.slice(0, MAX_PREVIEW_CHARS) : byLine
  const truncated = lines.length > MAX_PREVIEW_LINES || byLine.length > MAX_PREVIEW_CHARS
  return truncated
    ? `${clipped}\n[展示截断：完整内容 ${Buffer.byteLength(text, 'utf8')} 字节 / ${lines.length} 行，sha256:${sha8(text)}]`
    : clipped
}

/** 把参数变成人看得懂的一小段——只读，不改变任何东西 */
export function formatApprovalSummary(tool: string, args: Readonly<Record<string, unknown>>): string {
  const get = (key: string): unknown => args[key]
  const str = (key: string): string => (typeof get(key) === 'string' ? (get(key) as string) : '')

  if (tool === 'bash') {
    const argv = Array.isArray(get('argv')) ? (get('argv') as unknown[]).map(String) : []
    const timeout = get('timeoutMs')
    return `argv: ${JSON.stringify(argv)}\n超时: ${typeof timeout === 'number' ? timeout : '(默认上限)'} ms`
  }

  if (tool === 'write') {
    const content = str('content')
    return `path: ${str('path')}\ncontent: ${Buffer.byteLength(content, 'utf8')} 字节 / ${content.split('\n').length} 行\n${preview(content)}`
  }

  if (tool === 'edit') {
    return `path: ${str('path')}\n--- 原 ---\n${preview(str('oldText'))}\n--- 新 ---\n${preview(str('newText'))}`
  }

  return Object.entries(args)
    .map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`)
    .join('\n')
}

export function createConsoleApprover(): Approver {
  let rl: readline.Interface | undefined

  const ask = async (question: string): Promise<string> => {
    rl ??= readline.createInterface({ input: process.stdin, output: process.stdout })
    return rl.question(question)
  }

  return async (request) => {
    const bar = '─'.repeat(60)
    process.stdout.write(`\n${bar}\n需要确认：${request.tool}   规则：${request.rule}\n${bar}\n`)
    process.stdout.write(request.summary + '\n')
    process.stdout.write(`${bar}\n`)
    const answer = await ask('允许执行？(y/N) ')
    return /^y(es)?$/i.test(answer.trim())
  }
}
