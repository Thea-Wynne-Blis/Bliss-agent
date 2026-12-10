/**
 * read：读工作区内一个文件，返回**带行号**的内容。
 *
 * 带行号不是为了好看：模型要改哪一行得先知道哪一行，而 edit 是按
 * 原文精确替换的——给它行号，它复述原文的准确率会明显提高。
 */
import * as fs from 'node:fs/promises'

import { z } from 'zod'

import { resolveInWorkspace } from '../policy/workspace.ts'
import { defineTool } from './spec.ts'

const schema = z.object({
  path: z.string().min(1).describe('工作区内的相对路径'),
  maxBytes: z
    .number()
    .int()
    .min(1)
    .max(1_000_000)
    .optional()
    .describe('最多读多少字节，默认取工具输出上限'),
})

export const readTool = defineTool({
  name: 'read',
  description: '读取工作区内一个文本文件，返回带行号的内容。定位要修改的位置时使用。',
  schema,
  readOnly: true,
  async *run(args, ctx) {
    const abs = await resolveInWorkspace(ctx.root, args.path)
    const stat = await fs.stat(abs)
    if (!stat.isFile()) {
      throw new Error(`不是普通文件：${args.path}`)
    }

    const limit = Math.min(args.maxBytes ?? ctx.limits.maxOutputBytes, ctx.limits.maxOutputBytes)
    const buf = await fs.readFile(abs)
    const truncated = buf.byteLength > limit
    const text = buf.subarray(0, limit).toString('utf8')
    const lines = text.split('\n')
    // 文件以换行结尾时 split 会多出一个空元素；那不是"第 2 行"，别让模型数错
    if (!truncated && lines.length > 1 && lines[lines.length - 1] === '') lines.pop()

    const numbered = lines
      .map((line, index) => `${String(index + 1).padStart(4, ' ')}| ${line}`)
      .join('\n')

    const header = truncated
      ? `[已截断：文件 ${buf.byteLength} 字节，只显示前 ${limit} 字节]\n`
      : ''

    yield { type: 'result', text: header + numbered, truncated }
  },
})
