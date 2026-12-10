/**
 * 内核里唯一的策略接缝（SEC-01 / P4）。
 *
 * 关键设计：策略不是一个"层"，而是一个**接缝**。
 * 层意味着判定点不止一处，有第二处就有绕过它的路。这里只有 one：
 * 内核在 zod 校验之后、工具执行之前调用它，返回 undefined = 放行，
 * 返回 { block:true } = 拒绝，别的返回值一律按拒绝处理。
 *
 * 将来要换成"容器/微 VM 里跑工具"这种硬隔离，只需换实现，内核不动。
 */

export type ToolCallEvent = {
  tool: string
  /** 已通过 zod 校验的类型化参数 */
  args: Readonly<Record<string, unknown>>
  /** 工具自声明是否只读——只用于默认实现的免审批判定，不是授权依据 */
  readOnly: boolean
  /** false 表示没有人能按 y（批量评测、CI） */
  hasUI: boolean
}

export type HookDecision = {
  block: true
  reason: string
  rule: string
}

/**
 * 显式放行。
 *
 * 为什么放行也要带 rule：决策账本（SEC-09）要能回答"这条为什么被执行"。
 * 只有 allow/deny 两个词而没有依据，出了事查不出是"人批的"还是
 * "策略默认放过"——那样账本就只是装饰。
 */
export type HookAllowance = {
  block: false
  rule: string
}

export type HookResult = HookDecision | HookAllowance

export type BeforeToolCall = (event: ToolCallEvent) => Promise<HookResult | undefined>

/** 内核自己判死时用的规则名，与任何业务规则无关 */
export const CORE_FAIL_CLOSED = 'CORE_FAIL_CLOSED'

/** 策略没表态、但工具自声明只读时，账本记这个 */
export const READ_ONLY_RULE = 'READ_ONLY'

export function isHookDecision(value: unknown): value is HookDecision {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  return v['block'] === true && typeof v['reason'] === 'string' && typeof v['rule'] === 'string'
}

export function isHookAllowance(value: unknown): value is HookAllowance {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  return v['block'] === false && typeof v['rule'] === 'string'
}

export function isHookResult(value: unknown): value is HookResult {
  return isHookDecision(value) || isHookAllowance(value)
}
