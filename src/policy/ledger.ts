/**
 * 决策账本（SEC-09 / P13）。
 *
 * 每一次"放行/拒绝"都留一条记录，而且**先写记录再执行**——顺序反了的话，
 * 进程如果在工具执行中途挂掉，就出现"改了文件但没有任何记录"，事后无法复盘。
 *
 * 只存参数哈希，不存参数原文。原因很实际：账本是第二份落盘副本，
 * 存了路径与命令原文就等于把源码泄了一遍，还绕过了会话文件的截断规则。
 * 需要看原文时，用 sessionId + ts 去对同一会话的 events.jsonl。
 *
 * 用 appendFileSync 而不是异步：写账本必须相对执行有序，代价是一次
 * 几十字节的同步写。
 */
import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import * as path from 'node:path'

import { redact } from './redact.ts'

export type DecisionVerdict = 'allow' | 'deny'

export type DecisionRecord = {
  ts: string
  tool: string
  argsHash: string
  decision: DecisionVerdict
  rule: string
  sessionId: string
}

/** 参数摘要用稳定序列化：同样的参数永远得到同样的哈希 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`)
  return `{${entries.join(',')}}`
}

export function hashArgs(args: unknown): string {
  return createHash('sha256').update(stableStringify(args)).digest('hex').slice(0, 16)
}

export class Ledger {
  readonly #file: string
  readonly #sessionId: string

  constructor(file: string, sessionId: string) {
    this.#file = file
    this.#sessionId = sessionId
    mkdirSync(path.dirname(file), { recursive: true })
  }

  get file(): string {
    return this.#file
  }

  record(input: { tool: string; args: unknown; decision: DecisionVerdict; rule: string }): DecisionRecord {
    const record: DecisionRecord = {
      ts: new Date().toISOString(),
      tool: redact(input.tool),
      argsHash: hashArgs(input.args),
      decision: input.decision,
      rule: redact(input.rule),
      sessionId: this.#sessionId,
    }
    appendFileSync(this.#file, JSON.stringify(record) + '\n', 'utf8')
    return record
  }
}
