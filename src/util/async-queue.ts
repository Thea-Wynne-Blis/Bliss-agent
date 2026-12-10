/**
 * 最小异步队列：把"回调驱动的数据源"变成 `for await` 能消费的流。
 *
 * 子进程的 stdout 是事件回调，而工具契约是 AsyncIterable。中间需要
 * 一个桥。这个桥只有 40 行，比引一个流库更适合"边学边写"的目标——
 * 你以后要在工具里接任何流式源（SSE、pty、MCP notification），
 * 用的都是同一个模式。
 */
export class AsyncQueue<T> implements AsyncIterable<T> {
  #items: T[] = []
  #waiters: Array<(result: IteratorResult<T>) => void> = []
  #closed = false

  push(item: T): void {
    if (this.#closed) return
    const waiter = this.#waiters.shift()
    if (waiter) {
      waiter({ value: item, done: false })
      return
    }
    this.#items.push(item)
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    for (const waiter of this.#waiters.splice(0)) {
      waiter({ value: undefined, done: true })
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => this.#next(),
    }
  }

  #next(): Promise<IteratorResult<T>> {
    const item = this.#items.shift()
    if (item !== undefined) {
      return Promise.resolve({ value: item, done: false })
    }
    if (this.#closed) {
      return Promise.resolve({ value: undefined, done: true })
    }
    return new Promise((resolve) => {
      this.#waiters.push(resolve)
    })
  }
}
