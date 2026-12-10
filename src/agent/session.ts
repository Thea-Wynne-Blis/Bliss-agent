/**
 * 会话落盘（SEC-06 / SEC-10 等价、P13）。
 *
 * 一个会话 = 一个目录 `.runs/<id>/`：
 *   events.jsonl    恢复用的事件流（含消息）
 *   decisions.jsonl 决策账本（谁被放行、谁被拒绝、为什么）
 *
 * 为什么是 JSONL 而不是一个 JSON 数组：
 *   - 追加写不会破坏已写内容，进程被杀时最多丢最后一行
 *   - 可以逐行读、逐行 grep，不需要先解析整个文件
 *   - 和 pi 的 session 格式同源，以后要做 fork/branch 只需在每行加
 *     id/parentId，格式不用换
 *
 * sessionId 必须过字符集校验：`--resume ../../etc/passwd` 这种输入
 * 不能变成路径穿越。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import * as path from 'node:path'

import type { Message } from '../types.ts'

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

export type SessionHeader = {
  type: 'session'
  version: 1
  id: string
  timestamp: string
  cwd: string
}

export type SessionEvent =
  | { type: 'message'; seq: number; timestamp: string; message: Message }
  | { type: 'notice'; seq: number; timestamp: string; text: string }

export function assertSessionId(id: string): string {
  if (!SESSION_ID_RE.test(id) || id.includes('..')) {
    throw new Error(`非法 sessionId：${id}`)
  }
  return id
}

export class Session {
  readonly id: string
  readonly dir: string
  readonly eventsFile: string
  readonly ledgerFile: string
  #seq = 0

  private constructor(root: string, id: string) {
    this.id = id
    this.dir = path.join(root, '.runs', id)
    this.eventsFile = path.join(this.dir, 'events.jsonl')
    this.ledgerFile = path.join(this.dir, 'decisions.jsonl')
  }

  static create(root: string, cwd: string): Session {
    const id = `${new Date().toISOString().replace(/[-:.]/g, '').slice(0, 15)}-${randomUUID().slice(0, 8)}`
    const session = new Session(root, id)
    mkdirSync(session.dir, { recursive: true })
    const header: SessionHeader = {
      type: 'session',
      version: 1,
      id,
      timestamp: new Date().toISOString(),
      cwd,
    }
    appendFileSync(session.eventsFile, JSON.stringify(header) + '\n', 'utf8')
    return session
  }

  /** 恢复一个会话；只读事件流，不重放副作用 */
  static resume(root: string, id: string): Session {
    assertSessionId(id)
    const session = new Session(root, id)
    if (!existsSync(session.eventsFile)) {
      throw new Error(`会话不存在：${id}`)
    }
    return session
  }

  static loadMessages(root: string, id: string): Message[] {
    assertSessionId(id)
    const file = path.join(root, '.runs', id, 'events.jsonl')
    if (!existsSync(file)) return []
    const messages: Message[] = []
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (line.trim() === '') continue
      let record: unknown
      try {
        record = JSON.parse(line)
      } catch {
        continue // 被中断的最后一行不算错
      }
      const event = record as Partial<SessionEvent>
      if (event.type === 'message' && 'message' in event && event.message !== undefined) {
        messages.push(event.message)
      }
    }
    return messages
  }

  appendMessage(message: Message): void {
    this.#seq += 1
    const event: SessionEvent = { type: 'message', seq: this.#seq, timestamp: new Date().toISOString(), message }
    appendFileSync(this.eventsFile, JSON.stringify(event) + '\n', 'utf8')
  }

  appendNotice(text: string): void {
    this.#seq += 1
    const event: SessionEvent = { type: 'notice', seq: this.#seq, timestamp: new Date().toISOString(), text }
    appendFileSync(this.eventsFile, JSON.stringify(event) + '\n', 'utf8')
  }
}
