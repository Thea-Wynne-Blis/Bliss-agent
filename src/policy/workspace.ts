/**
 * 工作区边界（SEC-02 / ACL-2 / INJ-5）。
 *
 * 判据只有一个：把"真实路径"算出来，再问它在不在根里面。
 * 不能用字符串前缀匹配——`G:\ai-code\bliss-agent-evil` 就是以
 * `G:\ai-code\bliss-agent` 为前缀的越界路径。
 *
 * 难点在于 write 一个还不存在的文件：realpath 会失败。做法一路向上
 * 找到最近的已存在祖先做 realpath（这一步会把符号链接解开），再把
 * 剩下的路径段接回去——于是"符号链接指向工作区外"也会被这里拦下。
 */
import * as fs from 'node:fs/promises'
import * as path from 'node:path'

export class PolicyDenied extends Error {
  readonly rule: string
  constructor(rule: string, message: string) {
    super(message)
    this.name = 'PolicyDenied'
    this.rule = rule
  }
}

export async function resolveInWorkspace(rootReal: string, requested: string): Promise<string> {
  if (requested.includes('\0')) {
    throw new PolicyDenied('SEC-02', '路径含非法字符')
  }

  const abs = path.resolve(rootReal, requested)

  let existing = abs
  const tail: string[] = []
  for (;;) {
    try {
      await fs.lstat(existing)
      break
    } catch {
      const parent = path.dirname(existing)
      if (parent === existing) break
      tail.unshift(path.basename(existing))
      existing = parent
    }
  }

  let realExisting: string
  try {
    realExisting = await fs.realpath(existing)
  } catch {
    throw new PolicyDenied('SEC-02', `无法解析路径：${requested}`)
  }

  const target = path.resolve(realExisting, ...tail)
  const rel = path.relative(rootReal, target)
  const inside = rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))
  if (!inside) {
    throw new PolicyDenied('SEC-02', `路径在工作区外：${requested}`)
  }

  return target
}

/** 只用于展示：把绝对路径缩回工作区相对路径 */
export function toDisplayPath(rootReal: string, absolute: string): string {
  const rel = path.relative(rootReal, absolute)
  return rel === '' ? '.' : rel
}
