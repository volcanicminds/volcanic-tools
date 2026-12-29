import { expect } from 'expect'
import { MockEmbeddingModelV4 } from 'ai/test'
import { createEmbedder, embedText, embedTexts } from '../../lib/ai/embeddings.js'

describe('AI embedText and embedTexts', () => {
  const providerOptions = { openai: { dimensions: 2 } }

  /** A model that takes one text a call, and records what it is asked and how many calls run at once. */
  function recording() {
    const seen = { calls: [] as Array<{ abortSignal?: AbortSignal; providerOptions?: unknown }>, running: 0, most: 0 }
    const model = new MockEmbeddingModelV4({
      maxEmbeddingsPerCall: 1,
      supportsParallelCalls: true,
      doEmbed: async ({ values, abortSignal, providerOptions: options }) => {
        seen.calls.push({ abortSignal, providerOptions: options })
        seen.most = Math.max(seen.most, ++seen.running)
        await new Promise((resolve) => setTimeout(resolve, 5))
        seen.running--
        return { embeddings: values.map((value) => [value.length, 0]), warnings: [] }
      }
    })
    return { model, seen }
  }

  it('forward the signal and the provider options to the model', async () => {
    for (const work of [
      (model: MockEmbeddingModelV4, options: object) => embedText('ab', model, options),
      (model: MockEmbeddingModelV4, options: object) => embedTexts(['ab'], model, options)
    ]) {
      const { model, seen } = recording()
      const controller = new AbortController()
      expect((await work(model, { abortSignal: controller.signal, providerOptions })).flat()).toEqual([2, 0])
      expect(seen.calls).toHaveLength(1)
      expect(seen.calls[0].providerOptions).toEqual(providerOptions)
      controller.abort()
      expect(seen.calls[0].abortSignal?.aborted).toBe(true)
    }
  })

  it('stop at the retries asked for', async () => {
    let attempts = 0
    const model = new MockEmbeddingModelV4({
      doEmbed: async () => {
        attempts++
        const { APICallError } = await import('ai')
        throw new APICallError({ message: 'busy', url: 'x', requestBodyValues: {}, statusCode: 503, isRetryable: true })
      }
    })
    await expect(embedText('a', model, { maxRetries: 0 })).rejects.toThrow('busy')
    await expect(embedTexts(['a'], model, { maxRetries: 0 })).rejects.toThrow('busy')
    expect(attempts).toBe(2)
  })

  it('run no more parallel calls than asked for', async () => {
    const { model, seen } = recording()
    expect(await embedTexts(['a', 'bb', 'ccc', 'dddd'], model, { maxParallelCalls: 2 })).toHaveLength(4)
    expect(seen.calls).toHaveLength(4)
    expect(seen.most).toBe(2)
  })

  it('refuse a model given as a string', async () => {
    await expect(embedText('a', 'some/model')).rejects.toThrow(/'some\/model' is a string: pass a model object or a config/)
    await expect(embedTexts(['a'], 'some/model')).rejects.toThrow(/pass a model object or a config/)
  })
})

// createEmbedder resolves provider/model/apiKey from config > env and validates
// before importing any provider SDK. We exercise validation only — no network.
describe('AI createEmbedder (config resolution / validation)', () => {
  const saved: Record<string, string | undefined> = {}
  const KEYS = ['AI_EMBEDDING_PROVIDER', 'AI_PROVIDER', 'OPENAI_EMBEDDING_MODEL', 'OPENAI_API_KEY']

  beforeEach(() => {
    for (const k of KEYS) {
      saved[k] = process.env[k]
      delete process.env[k]
    }
  })

  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  })

  it('throws when no provider is set (config nor env)', async () => {
    await expect(createEmbedder({})).rejects.toThrow(/is not set/)
  })

  it('throws on an unsupported provider', async () => {
    await expect(createEmbedder({ provider: 'nope' as never })).rejects.toThrow(/Unsupported AI Provider: nope/)
  })

  it('rejects anthropic (no embeddings API)', async () => {
    await expect(createEmbedder({ provider: 'anthropic' })).rejects.toThrow(/does not provide an embeddings API/)
  })

  it('throws when the model name is missing', async () => {
    await expect(createEmbedder({ provider: 'openai' })).rejects.toThrow(/Embedding model name is required/)
  })

  it('throws when the API key is missing for a key-based provider', async () => {
    await expect(createEmbedder({ provider: 'openai', model: 'text-embedding-3-small' })).rejects.toThrow(
      /Missing API Key/
    )
  })

  it('prefers AI_EMBEDDING_PROVIDER over AI_PROVIDER', async () => {
    process.env.AI_PROVIDER = 'openai'
    process.env.AI_EMBEDDING_PROVIDER = 'mistral'
    // model missing → fails at the model-name check, naming the embedding provider
    await expect(createEmbedder()).rejects.toThrow(/required for provider mistral/)
  })

  it('falls back to AI_PROVIDER when AI_EMBEDDING_PROVIDER is absent', async () => {
    process.env.AI_PROVIDER = 'openai'
    await expect(createEmbedder()).rejects.toThrow(/required for provider openai/)
  })
})
