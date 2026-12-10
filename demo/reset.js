// 把 demo 夹具复原成初始状态，让 demo 可以反复跑。
import { writeFileSync } from 'node:fs'

writeFileSync(new URL('./greeting.txt', import.meta.url), 'hello\n')
console.log('demo/greeting.txt 已复原为 hello')
