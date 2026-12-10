/**
 * UTF-8 安全的截断。
 *
 * 直接 Buffer.subarray 会把一个中文字符切成两半，产出一个 U+FFFD。
 * 工具输出进模型之前必须过这里，否则你会看到模型对着一堆乱码推理。
 */
export function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, 'utf8')
  if (buf.byteLength <= maxBytes) return { text, truncated: false }

  let end = maxBytes
  // 回退到合法的 UTF-8 边界：0b10xxxxxx 是续字节，不能作为结尾
  while (end > 0) {
    const byte = buf[end]
    if (byte === undefined || (byte & 0b1100_0000) !== 0b1000_0000) break
    end -= 1
  }

  const clipped = buf.subarray(0, end).toString('utf8')
  return {
    text: `${clipped}\n…[已截断：原 ${buf.byteLength} 字节，保留前 ${end} 字节]`,
    truncated: true,
  }
}
