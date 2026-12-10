/**
 * 执行一次工具调用——**这就是内核侧**，fail-closed 写在这里。
 *
 * 顺序是刻意的，每一步都可能拒绝，而且拒绝的理由要如实回给模型：
 *
 *   工具存在？ → JSON 可解析？ → zod 校验通过？ → 策略放行？
 *        ↓            ↓                ↓              ↓
 *     拒绝          拒绝             拒绝           拒绝
 *                                                        ↓
 *                                              写决策账本 → 冻结参数 → 真执行
 *
 * 与 pi 最大的区别在第 1、3 步：pi 遇到未知工具或非法参数会**跳过**
 * tool_call 钩子——等于放行。我们把这两种"没判断成"的情况当成拒绝。
 * 一个 failing-open 的钩子，比没有钩子更危险。
 *
 * 注意这里的返回值：generator 的 return value 就是最终结果，
 * 中间的 yield 全是给 UI 的进度。这样调用方不需要自己拼状态。
 */
import { CORE_FAIL_CLOSED, isHookResult, READ_ONLY_RULE, type BeforeToolCall } from '../policy/hook.ts'
import type { Ledger } from '../policy/ledger.ts'
import { redact } from '../policy/redact.ts'
import type { ToolRegistry } from '../tools/registry.ts'
import type { ToolContext, ToolEvent } from '../types.ts'

export type ToolRunOutcome = {
  ok: boolean
  denied: boolean
  rule: string
  text: string
  truncated: boolean
}

export type RunToolCallInput = {
  registry: ToolRegistry
  toolName: string
  rawArgumentsJson: string
  policy: BeforeToolCall
  ledger: Ledger
  hasUI: boolean
  ctx: ToolContext
}

export async function* runToolCall(
  input: RunToolCallInput,
): AsyncGenerator<ToolEvent, ToolRunOutcome, void> {
  const deny = (rule: string, reason: string): ToolRunOutcome => ({
    ok: false,
    denied: true,
    rule,
    text: `拒绝执行（${rule}）：${reason}`,
    truncated: false,
  })

  const tool = input.registry.get(input.toolName)
  if (tool === undefined) {
    const outcome = deny(CORE_FAIL_CLOSED, `未知工具 ${input.toolName}，可用工具：${input.registry.list().map((t) => t.name).join('/')}`)
    input.ledger.record({ tool: input.toolName, args: input.rawArgumentsJson, decision: 'deny', rule: outcome.rule })
    return outcome
  }

  let raw: unknown
  try {
    raw = JSON.parse(input.rawArgumentsJson.trim() === '' ? '{}' : input.rawArgumentsJson)
  } catch (error) {
    const outcome = deny(
      CORE_FAIL_CLOSED,
      `参数不是合法 JSON（${error instanceof Error ? error.message : String(error)}）`,
    )
    input.ledger.record({ tool: tool.name, args: input.rawArgumentsJson, decision: 'deny', rule: outcome.rule })
    return outcome
  }

  const parsed = tool.parse(raw)
  if (!parsed.ok) {
    const outcome = deny(CORE_FAIL_CLOSED, `参数校验失败：${parsed.error}`)
    input.ledger.record({ tool: tool.name, args: raw, decision: 'deny', rule: outcome.rule })
    return outcome
  }

  // ── 唯一的策略接缝 ──
  let decision: unknown
  try {
    decision = await input.policy({
      tool: tool.name,
      args: parsed.value,
      readOnly: tool.readOnly,
      hasUI: input.hasUI,
    })
  } catch (error) {
    const outcome = deny(
      CORE_FAIL_CLOSED,
      `策略钩子抛异常（${error instanceof Error ? error.message : String(error)}）`,
    )
    input.ledger.record({ tool: tool.name, args: parsed.value, decision: 'deny', rule: outcome.rule })
    return outcome
  }

  if (decision !== undefined) {
    if (!isHookResult(decision)) {
      const outcome = deny(CORE_FAIL_CLOSED, '策略钩子返回了非法结构，按拒绝处理')
      input.ledger.record({ tool: tool.name, args: parsed.value, decision: 'deny', rule: outcome.rule })
      return outcome
    }
    if (decision.block) {
      input.ledger.record({ tool: tool.name, args: parsed.value, decision: 'deny', rule: decision.rule })
      return deny(decision.rule, decision.reason)
    }
    // 策略显式放行：账本记它给的依据（"谁批的、按哪条规则")
    input.ledger.record({ tool: tool.name, args: parsed.value, decision: 'allow', rule: decision.rule })
  } else {
    // 策略没表态：只读工具按 READ_ONLY 记，其余记为策略默认放过
    input.ledger.record({
      tool: tool.name,
      args: parsed.value,
      decision: 'allow',
      rule: tool.readOnly ? READ_ONLY_RULE : 'POLICY_ALLOWED',
    })
  }

  let last: ToolEvent | undefined
  try {
    for await (const event of tool.run(parsed.value, input.ctx)) {
      if (event.type === 'result') last = event
      yield event
    }
  } catch (error) {
    return {
      ok: false,
      denied: false,
      rule: '',
      text: redact(`工具执行失败：${error instanceof Error ? error.message : String(error)}`),
      truncated: false,
    }
  }

  if (last === undefined || last.type !== 'result') {
    return { ok: true, denied: false, rule: '', text: '（工具没有返回结果）', truncated: false }
  }

  const truncated = last.truncated ?? false
  return { ok: true, denied: false, rule: '', text: last.text, truncated }
}
