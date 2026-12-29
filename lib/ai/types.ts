import type { embed, embedMany, LanguageModel, ToolLoopAgentSettings, ToolSet } from 'ai'
import type { ToolDefinition } from './tool.js'
import type { AiTools, CallerContext } from './tool-set.js'

export type ProviderName = 'openai' | 'mistral' | 'ollama' | 'google' | 'anthropic'

export interface ModelConfig {
  provider: ProviderName
  model: string              // the provider's own model id
  apiKey?: string            // for the cloud providers (ollama needs none)
  baseUrl?: string           // for ollama or a custom endpoint
}

// The SDK's own default for an agent's tools, so an agent without tools has the SDK's type.
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export type NoTools = {}

// The settings of the SDK's `ToolLoopAgent`, with a name in place of `id` and a model that may
// be a config.
export type AgentConfig<CALL_OPTIONS = never, TOOLS extends ToolSet = NoTools> = Omit<
  ToolLoopAgentSettings<CALL_OPTIONS, TOOLS>,
  'id' | 'model'
> & {
  name: string
  model: LanguageModel | ModelConfig
}

// An agent whose tools come from `defineTool`. The caller is an option of each call, so the
// settings hold no identity; `createAgent` writes the wiring it takes out.
export type CallerAgentConfig<DEFS extends readonly ToolDefinition[]> = Omit<
  ToolLoopAgentSettings<CallerContext, AiTools<DEFS>>,
  'id' | 'model' | 'tools' | 'toolsContext' | 'callOptionsSchema' | 'prepareCall'
> & {
  name: string
  model: LanguageModel | ModelConfig
  tools: DEFS
}

export interface ConcurrencyConfig {
  [provider: string]: number   // whole numbers from 1, e.g. { mistral: 10, ollama: 2 }
}

export interface ConcurrencyOptions {
  maxQueueSize?: number      // calls that may wait for each provider, default 100; 0 refuses instead of waiting
}

// --- Embeddings & vector search -------------------------------------------

export interface EmbedderConfig {
  provider?: ProviderName     // default: process.env.AI_EMBEDDING_PROVIDER ?? AI_PROVIDER
  model?: string             // default: per-provider env (e.g. OPENAI_EMBEDDING_MODEL)
  apiKey?: string
  baseUrl?: string
}

// The options of the SDK's `embed`, forwarded as they are.
export type EmbedOptions = Pick<Parameters<typeof embed>[0], 'abortSignal' | 'maxRetries' | 'providerOptions'>

// The options of the SDK's `embedMany`, forwarded as they are.
export type EmbedManyOptions = EmbedOptions & Pick<Parameters<typeof embedMany>[0], 'maxParallelCalls'>

// Distance operators exposed by pgvector.
//   'l2'     -> '<->'  (Euclidean)
//   'cosine' -> '<=>'
//   'ip'     -> '<#>'  (negative inner product)
export type VectorDistance = 'l2' | 'cosine' | 'ip'

export interface VectorStoreConfig {
  // Any pg-compatible executor: TypeORM `dataSource.query`, a PGlite instance's
  // `query`, or a node-postgres pool's `query`. Keeps this layer engine-agnostic
  // (works the same on a real Postgres and on embedded PGlite). Each call is one statement, and its
  // placeholders are `$1`, `$2`, ... in order, each written once: an executor for a driver with another
  // syntax may split the text on them and interleave the parameters.
  query: (sql: string, params?: unknown[]) => Promise<any>
  table?: string             // default 'embeddings'
  dimensions: number         // size of the embedding vectors (provider-dependent), from 1 to 16000
  distance?: VectorDistance  // default 'cosine'
  schema?: string            // optional schema qualifier (multi-tenant)
}

export interface VectorRow {
  id: string
  content: string
  embedding: number[]
  metadata?: Record<string, unknown>
}

export interface VectorSearchOptions {
  metadata?: Record<string, unknown> // only the rows whose metadata contains it (`@>`)
}

export interface VectorMatch {
  id: string
  content: string
  metadata: Record<string, unknown> | null
  distance: number
}
