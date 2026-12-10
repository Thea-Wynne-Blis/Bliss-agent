#!/usr/bin/env node
/**
 * CLI 入口。
 *
 * Stage 0 刻意只有一个命令：跑一个任务，把过程打出来。
 * 没有 TUI、没有子命令树、没有配置文件——那些是 Stage 4 的糖。
 *
 * 这里值得留意的三处：
 *   - SIGINT 走的是 AbortSignal，一路传到 fetch 和子进程，所以 Ctrl+C 是
 *     "真的停"，不是"停止打印但后台还在跑"
 *   - hasUI 是显式判断的：没有 TTY 就没有人的确认，策略层会 fail-closed
 *   - --auto-approve 被硬绑在 mock 上：它不是后门，是回归测试的开关
 */
import * as path from 'node:path'
import * as readline from 'node:readline/promises'

import { runAgent } from './agent/loop.ts'
import { buildSystemPrompt } from './agent/prompt.ts'
import { Session } from './agent/session.ts'
import { loadConfig, loadDotEnv } from './config.ts'
import { createConsoleApprover } from './policy/approval.ts'
import { createDefaultPolicy, createScriptedApprovalPolicy } from './policy/default-policy.ts'
import { Ledger } from './policy/ledger.ts'
import { createMockProvider } from './provider/mock.ts'
import { createOpenAiProvider } from './provider/openai.ts'
import { createDefaultRegistry } from './tools/registry.ts'
import type { AgentEvent } from './types.ts'

const HELP = `bliss-agent · Stage 0

用法：
  bliss --task "<任务>" [选项]
  bliss "<任务>" [选项]

选项：
  --provider <名字>          mock | deepseek | openai，默认读 BLISS_PROVIDER，再默认为 mock
  --model <名字>             覆盖 BLISS_MODEL
  --max-turns <N>            最大轮数，默认 25
  --cwd <目录>               工作区根，默认当前目录（必须已存在）
  --resume <sessionId>       恢复已有会话
  --auto-approve             自动批准副作用操作（**仅限 mock**，用于回归）
  -h, --help                 显示本帮助

示例：
  node src/cli.ts --provider mock --auto-approve \\
    --task "把 demo/greeting.txt 里的 hello 改成 world，然后跑 node demo/check.js"

环境变量（见 .env.example）：
  BLISS_PROVIDER BLISS_BASE_URL BLISS_MODEL BLISS_API_KEY
  BLISS_MAX_TURNS BLISS_CONTEXT_CHARS BLISS_BASH_TIMEOUT_MS BLISS_MAX_OUTPUT_BYTES

provider=deepseek 时端点与模型名有默认值（https://api.deepseek.com、deepseek-v4-pro），
只需在 .env 里填 BLISS_API_KEY；要换模型再覆盖 BLISS_MODEL 即可。
`

type CliOptions = {
  task?: string
  provider?: string
  model?: string
  maxTurns?: number
  cwd?: string
  resume?: string
  autoApprove: boolean
  help: boolean
}

function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = { autoApprove: false, help: false }
  const positional: string[] = []

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === undefined) continue

    const takeValue = (): string => {
      const value = argv[i + 1]
      if (value === undefined) throw new Error(`${arg} 缺少取值`)
      i += 1
      return value
    }

    switch (arg) {
      case '-h':
      case '--help':
        options.help = true
        break
      case '--task':
        options.task = takeValue()
        break
      case '--provider':
        options.provider = takeValue()
        break
      case '--model':
        options.model = takeValue()
        break
      case '--max-turns':
        options.maxTurns = Number(takeValue())
        break
      case '--cwd':
        options.cwd = takeValue()
        break
      case '--resume':
        options.resume = takeValue()
        break
      case '--auto-approve':
        options.autoApprove = true
        break
      default:
        if (arg.startsWith('--')) throw new Error(`未知选项：${arg}`)
        positional.push(arg)
        break
    }
  }

  if (options.task === undefined && positional.length > 0) {
    options.task = positional.join(' ')
  }
  return options
}

async function promptTask(): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  try {
    return (await rl.question('任务：')).trim()
  } finally {
    rl.close()
  }
}

function print(line = ''): void {
  process.stdout.write(line + '\n')
}

/** 是否在行首——工具输出未必以换行结尾，状态行不能粘在上面 */
let atLineStart = true

function write(text: string): void {
  if (text === '') return
  process.stdout.write(text)
  atLineStart = text.endsWith('\n')
}

/** 状态行：先在需要时补一个换行，保证每条状态独占一行 */
function printLine(line = ''): void {
  process.stdout.write((atLineStart ? '' : '\n') + line + '\n')
  atLineStart = true
}

async function main(): Promise<number> {
  let options: CliOptions
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    print(`参数错误：${error instanceof Error ? error.message : String(error)}`)
    print()
    print(HELP)
    return 2
  }

  if (options.help) {
    process.stdout.write(HELP)
    return 0
  }

  loadDotEnv(options.cwd ?? process.cwd())

  let config
  try {
    config = loadConfig({
      ...(options.provider !== undefined ? { provider: options.provider } : {}),
      ...(options.model !== undefined ? { model: options.model } : {}),
      ...(options.maxTurns !== undefined ? { maxTurns: options.maxTurns } : {}),
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    })
  } catch (error) {
    print(`配置错误：${error instanceof Error ? error.message : String(error)}`)
    return 2
  }

  if (options.autoApprove && config.provider !== 'mock') {
    print('拒绝执行：--auto-approve 只能配合 --provider mock 使用。真实模型必须有人确认。')
    return 2
  }

  const isInteractive = process.stdin.isTTY === true
  const task = options.task ?? (isInteractive ? await promptTask() : undefined)
  if (task === undefined || task === '') {
    print('缺少任务。用 --task "<任务>" 传入，或在交互终端里直接运行。')
    return 2
  }

  const registry = createDefaultRegistry()
  const session = options.resume === undefined
    ? Session.create(config.root, config.root)
    : Session.resume(config.root, options.resume)
  const ledger = new Ledger(session.ledgerFile, session.id)

  const controller = new AbortController()
  const onSigint = (): void => {
    print('\n[中断] 正在停止：把同一信号传给模型请求与子进程…')
    controller.abort()
  }
  process.on('SIGINT', onSigint)

  const hasUI = !options.autoApprove && isInteractive
  const policy = options.autoApprove
    ? createScriptedApprovalPolicy((request) => {
        print(`\n[scripted-approve] ${request.tool} · ${request.rule}`)
        print(request.summary)
        print('→ 已放行（仅 mock 演示）\n')
      })
    : createDefaultPolicy({ approver: createConsoleApprover() })

  const provider = config.provider === 'mock'
    ? createMockProvider({ model: config.model })
    : createOpenAiProvider({
        baseUrl: config.baseUrl,
        model: config.model,
        apiKey: config.apiKey,
        name: config.provider,
      })

  const history = options.resume === undefined ? undefined : Session.loadMessages(config.root, options.resume)

  print(`provider: ${provider.name}   model: ${config.model}`)
  print(`工作区: ${config.root}`)
  if (config.provider !== 'mock') {
    print(`端点: ${config.baseUrl}   key: ${config.apiKeyConfigured ? '已配置（不打印）' : '未配置'}`)
  }
  print(`会话: ${path.relative(config.root, session.eventsFile)}`)
  print(`轮数上限: ${config.maxTurns}   工具: ${registry.list().map((tool) => tool.name).join(', ')}`)
  if (options.resume !== undefined) print(`恢复: ${options.resume}（已有 ${history?.length ?? 0} 条消息）`)
  print()

  let exitCode = 0
  let turns = 0
  let promptTokens = 0
  let completionTokens = 0
  let finalText = ''
  let finalReason: string = 'completed'
  let streamedText = false

  const events: AsyncIterable<AgentEvent> = runAgent({
    provider,
    registry,
    policy,
    ledger,
    session,
    hasUI,
    toolContext: { root: config.root, signal: controller.signal, limits: config.limits },
    systemPrompt: buildSystemPrompt({ registry, root: config.root, platform: process.platform }),
    task,
    ...(history !== undefined ? { history } : {}),
    budget: config.budget,
    maxTurns: config.maxTurns,
    signal: controller.signal,
    maxToolResultBytes: config.limits.maxOutputBytes,
  })

  for await (const event of events) {
    switch (event.type) {
      case 'turn_start':
        turns = event.turn
        printLine()
        printLine(`── 第 ${event.turn} 轮 ──`)
        break
      case 'text_delta':
        streamedText = true
        write(event.text)
        break
      case 'assistant_message':
        printLine()
        break
      case 'tool_start':
        printLine(`▶ ${event.tool}`)
        break
      case 'tool_progress':
        write(event.text)
        break
      case 'tool_end':
        printLine(`${event.ok ? '✓' : '✗'} ${event.tool} — ${event.summary}`)
        break
      case 'notice':
        printLine(`· ${event.text}`)
        break
      case 'usage':
        promptTokens += event.promptTokens
        completionTokens += event.completionTokens
        break
      case 'error':
        printLine(`! ${event.message}`)
        exitCode = 1
        break
      case 'final':
        finalText = event.text
        finalReason = event.reason
        if (event.reason === 'aborted') exitCode = 130
        else if (event.reason === 'error') exitCode = 1
        break
    }
  }

  process.off('SIGINT', onSigint)

  printLine()
  printLine('─'.repeat(60))
  print(`结束原因: ${finalReason}`)
  print(`轮数: ${turns}`)
  print(`用量: prompt ${promptTokens} / completion ${completionTokens}`)
  print(`会话文件: ${path.relative(config.root, session.eventsFile)}`)
  print(`决策账本: ${path.relative(config.root, session.ledgerFile)}`)
  if (promptTokens > 0) print(`token 估算（本地）: ~${Math.ceil(promptTokens / 1000)}k`)
  print(`续跑: node src/cli.ts --resume ${session.id} --provider ${config.provider}`)
  // 正文已经流式打过了，这里只在"一个字都没流过"时补一次
  if (finalText !== '' && !streamedText) {
    print()
    print(finalText)
  }

  return exitCode
}

main()
  .then((code) => {
    process.exitCode = code
  })
  .catch((error: unknown) => {
    print(`未捕获错误：${error instanceof Error ? error.stack ?? error.message : String(error)}`)
    process.exitCode = 1
  })
