/**
 * 默认策略实现（可整体替换的那个实现）。
 *
 * 它只做三件事，且都不依赖模型说了什么：
 *   1. 只读工具放行（read / grep 仍受工作区约束，那由工具自己判，不靠这里）
 *   2. 没有交互界面 → 副作用工具一律拒绝，不挂起、不默认同意
 *   3. 有界面 → 展示真实参数，等用户按 y
 *
 * 注意它「不知道」也「不该知道」消息内容：签名里根本没有消息。这是
 * SEC-03 那条"注入成功也改不了授权结果"的实现基础。
 */
import type { BeforeToolCall, HookResult } from './hook.ts'
import { formatApprovalSummary, type ApprovalRequest, type Approver } from './approval.ts'

const READ_ONLY_TOOLS = new Set(['read', 'grep'])

export type DefaultPolicyOptions = {
  approver: Approver
}

export function createDefaultPolicy(options: DefaultPolicyOptions): BeforeToolCall {
  return async (event): Promise<HookResult | undefined> => {
    if (event.readOnly && READ_ONLY_TOOLS.has(event.tool)) {
      return undefined
    }

    if (!event.hasUI) {
      return {
        block: true,
        reason: '当前无交互界面（hasUI=false），不能确认副作用操作，已按 fail-closed 拒绝',
        rule: 'SEC-01',
      }
    }

    const allowed = await options.approver({
      tool: event.tool,
      rule: 'SEC-01',
      summary: formatApprovalSummary(event.tool, event.args),
    })

    if (!allowed) {
      return { block: true, reason: '用户拒绝执行', rule: 'SEC-01' }
    }
    return { block: false, rule: 'SEC-01' }
  }
}

/**
 * 剧本化审批：**只给 mock provider 的端到端回归用**。
 *
 * 没有 TTY 时（CI、我在这台机器上跑 demo），默认策略会 fail-closed 拒绝
 * 一切副作用操作——这是对的，但也让"loop 能不能真的跑通"无法验证。
 * 于是这里明确地、有痕迹地放行：每一条都打印出来，账本照常记
 * rule=SEC-01(scripted)。cli.ts 强制它只能和 mock 一起出现。
 *
 * 这不是给真实模型用的后门：一旦 provider=openai，cli 直接报错退出。
 */
export function createScriptedApprovalPolicy(
  onApprove: (request: ApprovalRequest) => void,
): BeforeToolCall {
  return async (event): Promise<HookResult | undefined> => {
    if (event.readOnly && READ_ONLY_TOOLS.has(event.tool)) return undefined
    onApprove({
      tool: event.tool,
      rule: 'SEC-01(scripted)',
      summary: formatApprovalSummary(event.tool, event.args),
    })
    return { block: false, rule: 'SEC-01(scripted)' }
  }
}
