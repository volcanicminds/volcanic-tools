import { expect } from 'expect'
import { ConcurrencyGuard, ConcurrencyQueueError } from '../../lib/ai/concurrency.js'

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

describe('ConcurrencyGuard', () => {
  it('caps concurrent executions per provider', async () => {
    const guard = new ConcurrencyGuard({ openai: 2 })
    let active = 0
    let maxActive = 0
    const task = async () => {
      active++
      maxActive = Math.max(maxActive, active)
      await delay(20)
      active--
    }
    await Promise.all(Array.from({ length: 6 }, () => guard.run('openai', task)))
    expect(maxActive).toBeLessThanOrEqual(2)
    expect(maxActive).toBeGreaterThan(0)
  })

  it('returns the task result', async () => {
    const guard = new ConcurrencyGuard()
    expect(await guard.run('unknown-provider', async () => 42)).toBe(42)
  })

  it('releases the slot when the task throws', async () => {
    const guard = new ConcurrencyGuard({ openai: 1 })
    await expect(guard.run('openai', async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom')
    // If the slot leaked, this would deadlock and time out.
    expect(await guard.run('openai', async () => 'ok')).toBe('ok')
  })

  /** Whether a call of the provider would have to wait, without leaving a trace of the question. */
  async function full(guard: ConcurrencyGuard, provider: string): Promise<boolean> {
    const controller = new AbortController()
    const slot = guard.acquire(provider, { signal: controller.signal }).then(
      (release) => (release(), false),
      () => true
    )
    await delay(0)
    controller.abort()
    return slot
  }

  it('frees one slot however many times its release is called', async () => {
    const guard = new ConcurrencyGuard({ openai: 1 })
    const first = await guard.acquire('openai')
    first()
    const second = await guard.acquire('openai')
    first()
    expect(await full(guard, 'openai')).toBe(true)
    second()
    expect(await full(guard, 'openai')).toBe(false)
  })

  it('serves the queue in order, handing the slot on', async () => {
    const guard = new ConcurrencyGuard({ openai: 1 })
    const order: number[] = []
    await Promise.all([1, 2, 3].map((n) => guard.run('openai', async () => void order.push(n))))
    expect(order).toEqual([1, 2, 3])
  })

  it('takes an aborted call out of the queue, with the reason of its signal', async () => {
    const guard = new ConcurrencyGuard({ openai: 1 }, { maxQueueSize: 1 })
    const release = await guard.acquire('openai')
    const controller = new AbortController()
    let ran = false
    const waiting = guard.run('openai', async () => void (ran = true), { signal: controller.signal })
    const gone = new Error('client gone')
    controller.abort(gone)
    await expect(waiting).rejects.toBe(gone)

    const next = guard.acquire('openai') // the only place in the queue is free again
    release()
    ;(await next)()
    expect(ran).toBe(false)
    expect(await full(guard, 'openai')).toBe(false)
  })

  it('takes no slot for a signal that has already aborted, and ignores an abort after the slot', async () => {
    const guard = new ConcurrencyGuard({ openai: 1 })
    await expect(guard.acquire('openai', { signal: AbortSignal.abort(new Error('late')) })).rejects.toThrow('late')

    const first = await guard.acquire('openai')
    const controller = new AbortController()
    const queued = guard.acquire('openai', { signal: controller.signal })
    const behind = guard.acquire('openai')
    first()
    const second = await queued
    controller.abort()
    expect(await full(guard, 'openai')).toBe(true)
    second()
    ;(await behind)() // still in the queue: the abort was of the call that had left it
    expect(await full(guard, 'openai')).toBe(false)
  })

  it('refuses a call when the queue is full: 100 by default, or the size given', async () => {
    for (const [guard, size] of [
      [new ConcurrencyGuard({ openai: 1 }), 100],
      [new ConcurrencyGuard({ openai: 1 }, { maxQueueSize: 0 }), 0]
    ] as const) {
      await guard.acquire('openai')
      for (let i = 0; i < size; i++) void guard.acquire('openai')
      await expect(guard.acquire('openai')).rejects.toThrow(ConcurrencyQueueError)
    }
  })

  it('refuses a limit that would block every call, or none', () => {
    for (const limit of [0, -1, 1.5, NaN, undefined as unknown as number]) {
      expect(() => new ConcurrencyGuard({ openai: limit })).toThrow(/limit of 'openai' must be a whole number of calls, 1 or more/)
    }
    expect(() => new ConcurrencyGuard({}, { maxQueueSize: -1 })).toThrow(/`maxQueueSize` must be a whole number of calls/)
  })

  it('reads a provider name whatever its case, one that names an Object member too', async () => {
    const guard = new ConcurrencyGuard({ OpenAI: 1 })
    await guard.acquire('openai')
    expect(await full(guard, 'OPENAI')).toBe(true)
    expect(await full(guard, 'constructor')).toBe(false)
  })
})
