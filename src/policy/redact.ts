/**
 * 输出脱敏（SEC-05 / P7）。
 *
 * 所有"可能被看到"的出口都过这里：终端、日志、错误消息、会话落盘。
 * 这里只做形状匹配的兜底；真正的防线是"key 只存在于 process.env"，
 * 从不进入任何要打印的结构体。
 */

const PATTERNS: Array<{ re: RegExp; replace: (m: string) => string }> = [
  // 各家模型 key 的最常见形状
  { re: /\bsk-[A-Za-z0-9_-]{6,}/g, replace: () => 'sk-***' },
  { re: /\b(?:api[_-]?key|apikey|token|secret)\b(\s*[:=]\s*)["']?[A-Za-z0-9_\-./+=]{8,}/gi, replace: (m) => m.replace(/[:=]\s*["']?.*$/, ': ***') },
  { re: /\bBearer\s+[A-Za-z0-9._-]{8,}/gi, replace: () => 'Bearer ***' },
]

export function redact(text: string): string {
  let out = text
  for (const { re, replace } of PATTERNS) {
    out = out.replace(re, (m) => replace(m))
  }
  return out
}
