import { wholeNumber } from '../util/number.js'
import type { ConcurrencyConfig, ConcurrencyOptions } from './types.js'

const DEFAULT_LIMITS: ConcurrencyConfig = {
  openai: 5,
  mistral: 10,
  ollama: 2,
  google: 10,
  anthropic: 5,
}

const UNKNOWN_PROVIDER_LIMIT = 2
const DEFAULT_QUEUE_SIZE = 100

export class ConcurrencyQueueError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConcurrencyQueueError'
  }
}

class Semaphore {
  private running = 0
  private queue: (() => void)[] = []

  constructor(private max: number, private maxQueueSize: number) {}

  async acquire(signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted()
    if (this.running < this.max) {
      this.running++
      return this.slot()
    }

    if (this.queue.length >= this.maxQueueSize) {
      throw new ConcurrencyQueueError(`Queue size limit of ${this.maxQueueSize} reached`)
    }

    return new Promise((resolve, reject) => {
      const enter = () => {
        signal?.removeEventListener('abort', leave)
        resolve(this.slot())
      }
      const leave = () => {
        this.queue.splice(this.queue.indexOf(enter), 1)
        reject(signal?.reason)
      }
      signal?.addEventListener('abort', leave, { once: true })
      this.queue.push(enter)
    })
  }

  /** The release of one slot. A second call does nothing: the slot may already be someone else's. */
  private slot(): () => void {
    let held = true
    return () => {
      if (!held) return
      held = false
      const next = this.queue.shift()
      if (next) next() // the slot passes on, so `running` stays
      else this.running--
    }
  }
}

export class ConcurrencyGuard {
  private readonly semaphores = new Map<string, Semaphore>()
  private readonly limits = new Map<string, number>()
  private readonly maxQueueSize: number

  constructor(customLimits: ConcurrencyConfig = {}, { maxQueueSize = DEFAULT_QUEUE_SIZE }: ConcurrencyOptions = {}) {
    this.maxQueueSize = wholeNumber('ConcurrencyGuard: `maxQueueSize`', maxQueueSize, 'calls')
    for (const [provider, limit] of [...Object.entries(DEFAULT_LIMITS), ...Object.entries(customLimits)]) {
      this.limits.set(provider.toLowerCase(), wholeNumber(`ConcurrencyGuard: the limit of '${provider}'`, limit, 'calls', 1))
    }
  }

  /**
   * Takes a slot of the provider, waiting in a queue while all are taken, and resolves with the function
   * that gives it back: call it in a `finally`, once is enough. When `signal` aborts, a call still in the
   * queue leaves it and rejects with the signal's reason.
   */
  async acquire(provider: string, { signal }: { signal?: AbortSignal } = {}): Promise<() => void> {
    const key = provider.toLowerCase()
    let semaphore = this.semaphores.get(key)
    if (!semaphore) {
      semaphore = new Semaphore(this.limits.get(key) ?? UNKNOWN_PROVIDER_LIMIT, this.maxQueueSize)
      this.semaphores.set(key, semaphore)
    }
    return semaphore.acquire(signal)
  }

  /**
   * Runs a function guarded by the concurrency limit. The slot is given back when the promise settles, so
   * a stream needs `acquire`: `streamText` returns before the model has answered.
   */
  async run<T>(provider: string, task: () => Promise<T>, options?: { signal?: AbortSignal }): Promise<T> {
    const release = await this.acquire(provider, options)
    try {
      return await task()
    } finally {
      release()
    }
  }
}
