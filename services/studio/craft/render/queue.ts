export class Queue {
  private running = 0
  private waiting: Array<() => void> = []

  constructor(private readonly slots: number) {}

  get depth() {
    return this.waiting.length
  }

  get active() {
    return this.running
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.running >= this.slots) await new Promise<void>((resolve) => this.waiting.push(resolve))
    this.running++
    try {
      return await fn()
    } finally {
      this.running--
      this.waiting.shift()?.()
    }
  }
}
