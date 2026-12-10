// Stage 0 的验收检查：demo/greeting.txt 必须是 world。
// 这是「跑绿」这条主线的第一个 oracle：退出码 0 = 通过。
import { readFileSync } from 'node:fs'

const text = readFileSync(new URL('./greeting.txt', import.meta.url), 'utf8').trim()

if (text === 'world') {
  console.log('PASS: greeting is world')
  process.exit(0)
}

console.log(`FAIL: expected "world", got "${text}"`)
process.exit(1)
