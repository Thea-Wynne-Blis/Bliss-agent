/**
 * bash：执行一条命令，**以参数数组启动，不经 shell**（SEC-04 / INJ-1）。
 *
 * 为什么强制 argv：
 *   1. 展示给用户审批的东西，就是实际 exec 的 argv，中间没有 shell 再解析一遍，
 *      不会出现"批准的是 echo a，执行的是 echo a && rm -rf"。
 *   2. 模型不能靠 `;` `|` `$()` 隐藏第二条命令。
 *   3. 需要 shell 特性时不禁止，但必须显式写出来：Windows 用 `cmd /c`，
 *      类 Unix 用 `bash -c`——这样"用到了 shell"这件事在审批界面上是可见的。
 *
 * Windows 注意：`cmd /c` 只能跑 .cmd/.exe 之类，`npm`、`pnpm` 在本机是 .cmd，
 * 所以要写 ['cmd','/c','pnpm test']。这条约束是刻意保留的：让"调用外部脚本"
 * 这件事永远显式。
 */
import { spawn } from 'node:child_process'

import { z } from 'zod'

import { AsyncQueue } from '../util/async-queue.ts'
import { defineTool } from './spec.ts'

const schema = z.object({
  argv: z
    .array(z.string().min(1))
    .min(1)
    .max(64)
    .describe('命令与参数数组，第一个元素是可执行文件名，例如 ["node","demo/check.js"]'),
  timeoutMs: z.number().int().min(1000).max(600_000).optional().describe('超时毫秒，默认取策略上限'),
})

type ExitInfo = { code: number | null; signal: NodeJS.Signals | null; error?: Error }

export const bashTool = defineTool({
  name: 'bash',
  description:
    '在工作区根目录执行一条命令（argv 数组，不经 shell；需要 shell 时显式写 cmd /c 或 bash -c）。返回退出码与输出。',
  schema,
  readOnly: false,
  async *run(args, ctx) {
    const cmd = args.argv[0]
    if (cmd === undefined) throw new Error('argv 不能为空')
    const rest = args.argv.slice(1)

    const limit = ctx.limits.maxOutputBytes
    const timeoutMs = Math.min(args.timeoutMs ?? ctx.limits.bashTimeoutMs, ctx.limits.bashTimeoutMs)
    const startedAt = Date.now()

    const queue = new AsyncQueue<{ stream: 'stdout' | 'stderr'; text: string }>()

    const child = spawn(cmd, rest, {
      cwd: ctx.root,
      shell: false,
      windowsHide: true,
      signal: ctx.signal,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    let stored = 0
    let truncated = false

    const collect = (stream: 'stdout' | 'stderr') => (chunk: Buffer) => {
      const room = limit - stored
      if (room <= 0) {
        truncated = true
        return
      }
      const slice = chunk.byteLength > room ? chunk.subarray(0, room) : chunk
      if (chunk.byteLength > room) truncated = true
      if (stream === 'stdout') outChunks.push(slice)
      else errChunks.push(slice)
      stored += slice.byteLength
      // 进度只送没被截掉的部分，保证"看到的"与"落盘的"一致
      queue.push({ stream, text: slice.toString('utf8') })
    }

    child.stdout?.on('data', collect('stdout'))
    child.stderr?.on('data', collect('stderr'))

    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, timeoutMs)

    const exited = new Promise<ExitInfo>((resolve) => {
      let settled = false
      const settle = (info: ExitInfo) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        queue.close()
        resolve(info)
      }
      child.on('error', (error) => settle({ code: null, signal: null, error }))
      child.on('close', (code, signal) => settle({ code, signal }))
    })

    for await (const chunk of queue) {
      yield { type: 'progress', text: chunk.text }
    }

    const info = await exited
    const durationMs = Date.now() - startedAt
    const stdout = Buffer.concat(outChunks).toString('utf8')
    const stderr = Buffer.concat(errChunks).toString('utf8')

    const parts: string[] = [`$ ${args.argv.join(' ')}`]
    if (info.error) {
      parts.push(`启动失败：${info.error.message}`)
    } else if (timedOut) {
      parts.push(`超时：${timeoutMs}ms 后终止（exit=${info.code ?? 'null'}）`)
    } else if (ctx.signal.aborted) {
      parts.push(`已中断（exit=${info.code ?? 'null'}）`)
    } else {
      parts.push(`exit=${info.code ?? 'null'}${info.signal ? ` signal=${info.signal}` : ''} ${durationMs}ms`)
    }
    if (stdout.trim() !== '') parts.push(`--- stdout ---\n${stdout.trimEnd()}`)
    if (stderr.trim() !== '') parts.push(`--- stderr ---\n${stderr.trimEnd()}`)
    if (truncated) parts.push(`[输出已截断：仅保留前 ${limit} 字节]`)

    yield { type: 'result', text: parts.join('\n'), truncated }
  },
})
