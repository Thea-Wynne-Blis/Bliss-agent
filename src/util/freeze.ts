/**
 * 深冻结。
 *
 * 为什么值得单独一个文件：审批展示的参数，和工具真正拿到的参数，
 * 必须是同一个东西、且中途谁也改不了。pi 的做法是允许扩展原地改
 * `event.input`，而且改完不重新校验——那正好是"批准 A、执行 B"的
 * 温床。我们反过来：钩子只能回答"放行/拒绝"，放行后对象冻结。
 */
export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  if (Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const key of Object.keys(value as Record<string, unknown>)) {
    const child = (value as Record<string, unknown>)[key]
    if (child !== null && typeof child === 'object') deepFreeze(child)
  }
  return value
}
