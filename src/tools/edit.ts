/**
 * edit：精确原文替换，且要求**唯一匹配**。
 *
 * "唯一匹配"这条约束是刻意加的。允许模糊/多处匹配的编辑器会让模型
 * 在 200 行的文件里改错位置，而错误是静默的——测试跑绿了也不知道改
 * 坏了什么。让它显式失败，比让它猜要便宜。
 */
import * as fs from 'node:fs/promises'

import { z } from 'zod'

import { resolveInWorkspace, toDisplayPath } from '../policy/workspace.ts'
import { defineTool } from './spec.ts'

/** 文件以换行结尾时不把多出来的空元素算成一行 */
function countLines(text: string): number {
  const lines = text.split('\n')
  if (lines.length > 1 && lines[lines.length - 1] === '') return lines.length - 1
  return lines.length
}

const schema = z.object({
  path: z.string().min(1).describe('工作区内的相对路径'),
  oldText: z.string().min(1).describe('要被替换的原文，必须与文件内容逐字一致（含缩进），且在文件中唯一'),
  newText: z.string().describe('替换后的内容；删除若干行时用空字符串'),
})

export const editTool = defineTool({
  name: 'edit',
  description: '把文件里一段原文替换成新内容。原文必须唯一匹配，改多行时把整段贴进来。',
  schema,
  readOnly: false,
  async *run(args, ctx) {
    const abs = await resolveInWorkspace(ctx.root, args.path)
    const before = await fs.readFile(abs, 'utf8')

    const count = before.split(args.oldText).length - 1
    if (count === 0) {
      throw new Error('未找到要替换的原文。请先用 read 确认原文（包含缩进与大小写）后重试。')
    }
    if (count > 1) {
      throw new Error(`原文在文件中出现 ${count} 次，edit 要求唯一匹配。请带上更多上下文行使其唯一。`)
    }

    const after = before.replace(args.oldText, args.newText)
    await fs.writeFile(abs, after, 'utf8')

    const lineNo = before.slice(0, before.indexOf(args.oldText)).split('\n').length
    const beforeLines = countLines(before)
    const afterLines = countLines(after)
    yield {
      type: 'result',
      text: `已修改 ${toDisplayPath(ctx.root, abs)}（自第 ${lineNo} 行起）；行数 ${beforeLines} → ${afterLines}`,
    }
  },
})
