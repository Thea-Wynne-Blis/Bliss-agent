/**
 * grep：在工作区内按正则搜代码。
 *
 * 自己走目录而不是调 ripgrep，理由和 Stage 0 的取舍一致：
 * 少一个外部依赖、跨平台行为一致、行为完全可控（超时、大小上限、
 * 符号链接不跟随）。等你真的需要性能（大仓库、语义检索）再换实现，
 * 换的时候工具契约不变——这正是"工具面窄"的收益。
 *
 * 安全点：不跟随符号链接（SEC-02），只从工作区根往下走，不存在越界路径。
 */
import * as fs from 'node:fs/promises'
import * as path from 'node:path'

import { z } from 'zod'

import { defineTool } from './spec.ts'

const SKIP_DIRS = new Set(['node_modules', '.git', '.runs', 'dist', 'coverage', '.pnpm-store', '.next'])
const MAX_FILE_BYTES = 512 * 1024
const MAX_LINE_CHARS = 240

const schema = z.object({
  // RES-1：正则来自模型参数（不是文件内容），仍限长并限制单文件扫描量，
  // 避免模型给出的病态回溯模式把进程拖死
  pattern: z.string().min(1).max(300).describe('JavaScript 正则表达式（最长 300 字符）'),
  include: z.string().optional().describe('只搜以该后缀结尾的文件，例如 ".ts"'),
  ignoreCase: z.boolean().optional().describe('忽略大小写'),
  maxResults: z.number().int().min(1).max(500).optional().describe('最多返回多少条匹配，默认 100'),
})

async function* walkFiles(dir: string): AsyncIterable<string> {
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) yield* walkFiles(full)
    } else if (entry.isFile()) {
      yield full
    }
  }
}

export const grepTool = defineTool({
  name: 'grep',
  description: '在工作区内按正则搜索文件内容，返回 路径:行号: 内容。用于快速定位实现或错误来源。',
  schema,
  readOnly: true,
  async *run(args, ctx) {
    let re: RegExp
    try {
      re = new RegExp(args.pattern, args.ignoreCase ? 'i' : '')
    } catch (error) {
      throw new Error(`正则不合法：${error instanceof Error ? error.message : String(error)}`)
    }

    const maxResults = args.maxResults ?? 100
    const hits: string[] = []
    let truncated = false
    let scanned = 0

    outer: for await (const file of walkFiles(ctx.root)) {
      if (args.include !== undefined && !file.endsWith(args.include)) continue

      let stat
      try {
        stat = await fs.stat(file)
      } catch {
        continue
      }
      if (stat.size > MAX_FILE_BYTES) continue

      let text: string
      try {
        text = await fs.readFile(file, 'utf8')
      } catch {
        continue
      }
      if (text.includes('\0')) continue // 二进制文件跳过
      scanned += 1

      const lines = text.split('\n')
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]
        if (line === undefined) continue
        re.lastIndex = 0
        if (!re.test(line)) continue

        const rel = path.relative(ctx.root, file)
        const shown = line.length > MAX_LINE_CHARS ? line.slice(0, MAX_LINE_CHARS) + '…' : line
        hits.push(`${rel}:${i + 1}: ${shown.trimEnd()}`)
        if (hits.length >= maxResults) {
          truncated = true
          break outer
        }
      }
    }

    if (hits.length === 0) {
      yield { type: 'result', text: `没有匹配（已扫描 ${scanned} 个文件）` }
      return
    }

    const header = `匹配 ${hits.length} 条${truncated ? '（已达上限）' : ''}，扫描 ${scanned} 个文件：`
    yield { type: 'result', text: header + '\n' + hits.join('\n'), truncated }
  },
})
