/**
 * write：整体覆盖一个文件（父目录不存在时创建）。
 *
 * 副作用最大，所以走审批。注意它**不**做"智能合并"——覆盖语义要
 * 极端明确，否则模型会以为自己在打补丁。
 */
import * as fs from 'node:fs/promises'
import * as path from 'node:path'

import { z } from 'zod'

import { resolveInWorkspace, toDisplayPath } from '../policy/workspace.ts'
import { defineTool } from './spec.ts'

const schema = z.object({
  path: z.string().min(1).describe('工作区内的相对路径'),
  content: z.string().describe('文件的完整新内容'),
})

export const writeTool = defineTool({
  name: 'write',
  description: '整体写入一个文件（覆盖）。只用于新建文件或整文件替换；改几行请用 edit。',
  schema,
  readOnly: false,
  async *run(args, ctx) {
    const abs = await resolveInWorkspace(ctx.root, args.path)
    await fs.mkdir(path.dirname(abs), { recursive: true })
    await fs.writeFile(abs, args.content, 'utf8')

    const bytes = Buffer.byteLength(args.content, 'utf8')
    const lines = args.content === '' ? 0 : args.content.split('\n').length
    yield { type: 'result', text: `已写入 ${toDisplayPath(ctx.root, abs)}（${bytes} 字节，${lines} 行）` }
  },
})
