/**
 * 配置装载（CFG-1 / SEC-05）。
 *
 * 三条规矩：
 *   1. 密钥只从环境变量来。`--api-key` 这种命令行参数一律不提供——
 *      它会进 shell history 和进程列表，等于公开。
 *   2. 日志/报错里只说"已配置/未配置"，永远不打印值本身。
 *   3. 没有配置就明确失败，不猜端点、不猜模型名。
 */
import { existsSync, realpathSync } from 'node:fs'
import * as path from 'node:path'

import { DEFAULT_BUDGET, type ContextBudget } from './agent/context.ts'
import type { ProviderName } from './provider/types.ts'
import type { ToolLimits } from './types.ts'

export type { ProviderName }

/** deepseek = 官方 OpenAI 兼容端点。端点与模型名给默认值，.env 里只填 key。 */
const DEEPSEEK_BASE_URL = 'https://api.deepseek.com'
const DEEPSEEK_MODEL = 'deepseek-v4-pro'

export type Config = {
  root: string
  provider: ProviderName
  model: string
  baseUrl: string
  apiKey: string
  apiKeyConfigured: boolean
  maxTurns: number
  limits: ToolLimits
  budget: ContextBudget
}

export type CliOverrides = {
  provider?: string
  model?: string
  maxTurns?: number
  cwd?: string
}

export function loadDotEnv(cwd: string): void {
  const file = path.join(cwd, '.env')
  if (!existsSync(file)) return
  try {
    process.loadEnvFile(file)
  } catch {
    // .env 有问题不影响运行：环境变量优先，缺了会在后面的校验里明确报出来
  }
}

function readInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  if (!Number.isFinite(value)) return fallback
  return Math.min(Math.max(Math.trunc(value), min), max)
}

export function loadConfig(overrides: CliOverrides = {}): Config {
  const cwd = realpathSync(path.resolve(overrides.cwd ?? process.cwd()))
  const providerRaw = (overrides.provider ?? process.env['BLISS_PROVIDER'] ?? 'mock').trim().toLowerCase()

  if (providerRaw !== 'mock' && providerRaw !== 'deepseek' && providerRaw !== 'openai') {
    throw new Error(`未知 provider：${providerRaw}（可选 mock / deepseek / openai）`)
  }
  const provider: ProviderName = providerRaw
  const isDeepSeek = provider === 'deepseek'

  const baseUrl = (process.env['BLISS_BASE_URL'] ?? (isDeepSeek ? DEEPSEEK_BASE_URL : '')).trim()
  const model = (overrides.model ?? process.env['BLISS_MODEL'] ?? (isDeepSeek ? DEEPSEEK_MODEL : '')).trim()
  const apiKey = (process.env['BLISS_API_KEY'] ?? '').trim()

  if (provider !== 'mock') {
    const missing: string[] = []
    if (baseUrl === '') missing.push('BLISS_BASE_URL')
    if (model === '') missing.push('BLISS_MODEL')
    if (apiKey === '') missing.push('BLISS_API_KEY')
    if (missing.length > 0) {
      throw new Error(
        `provider=${provider} 需要这些环境变量：${missing.join(', ')}（请参考 .env.example，key 不要写进代码或提交）`,
      )
    }
  }

  return {
    root: cwd,
    provider,
    model: model === '' ? 'mock-1' : model,
    baseUrl,
    apiKey,
    apiKeyConfigured: apiKey !== '',
    maxTurns: overrides.maxTurns ?? readInt('BLISS_MAX_TURNS', 25, 1, 200),
    limits: {
      bashTimeoutMs: readInt('BLISS_BASH_TIMEOUT_MS', 120_000, 1_000, 600_000),
      maxOutputBytes: readInt('BLISS_MAX_OUTPUT_BYTES', 32_000, 1_000, 1_000_000),
    },
    budget: {
      maxChars: readInt('BLISS_CONTEXT_CHARS', DEFAULT_BUDGET.maxChars, 20_000, 4_000_000),
      keepTail: DEFAULT_BUDGET.keepTail,
    },
  }
}
