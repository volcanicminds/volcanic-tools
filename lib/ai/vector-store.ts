import { createHash } from 'node:crypto'
import { wholeNumber } from '../util/number.js'
import type { VectorStoreConfig, VectorDistance, VectorMatch, VectorRow, VectorSearchOptions } from './types.js'

const DISTANCE_OP: Record<VectorDistance, string> = {
  l2: '<->',
  cosine: '<=>',
  ip: '<#>'
}

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/i
const IDENTIFIER_BYTES = 63 // Postgres truncates a longer name

const MAX_DIMENSIONS = 16000 // of a `vector` column
const MAX_K = 1000 // also the ceiling of `hnsw.ef_search`
const INSERT_ROWS = 500 // rows of one INSERT

// What Postgres answers when another session created the same object first: IF NOT EXISTS looks before it
// takes the name.
const LOST_RACE = new Set(['23505', '42P07', '42710'])

/** The SQLSTATE of a database error, also when the executor wrapped it (Drizzle does). */
function sqlState(error: unknown): string | undefined {
  const { code, cause } = (error ?? {}) as { code?: string; cause?: { code?: string } }
  return code ?? cause?.code
}

// pgvector accepts a vector literal in the form '[1,2,3]'.
function toVectorLiteral(embedding: number[]): string {
  return `[${embedding.join(',')}]`
}

function identifier(name: 'schema' | 'table', value: string): string {
  if (!IDENTIFIER.test(value)) throw new Error(`PgVectorStore: \`${name}\` must match ${IDENTIFIER}`)
  return value
}

/** The type an HNSW index takes at this size: none above 4000 dimensions. */
function indexedType(dimensions: number): 'vector' | 'halfvec' | undefined {
  if (dimensions <= 2000) return 'vector'
  return dimensions <= 4000 ? 'halfvec' : undefined
}

/** The pgvector extension as this database has it. */
interface Pgvector {
  schema: string // quoted
  iterativeScan: boolean
}

/**
 * Engine-agnostic pgvector store.
 *
 * Works against ANY pg-compatible executor — a TypeORM `dataSource.query`, an
 * embedded PGlite instance's `query`, or a node-postgres pool's `query` — so the
 * same code runs on a real Postgres server and on PGlite. Everything is
 * parametrizable via config: table name, vector dimensions, distance metric and
 * (optionally) a schema for multi-tenant isolation.
 *
 * Every statement names pgvector's own schema, so the store works on a connection whose
 * `search_path` holds one tenant and nothing else.
 */
export class PgVectorStore {
  private readonly query: VectorStoreConfig['query']
  private readonly table: string
  private readonly dimensions: number
  private readonly distance: VectorDistance
  private readonly schema?: string
  private pgvector?: Promise<Pgvector>

  constructor(config: VectorStoreConfig) {
    if (!config?.query) throw new Error('PgVectorStore: a `query` executor is required')
    this.query = config.query
    this.table = identifier('table', config.table ?? 'embeddings')
    this.dimensions = wholeNumber(
      'PgVectorStore: the size of the embeddings (`dimensions`)',
      config.dimensions,
      'dimensions',
      1,
      MAX_DIMENSIONS
    )
    this.distance = config.distance ?? 'cosine'
    this.schema = config.schema === undefined ? undefined : identifier('schema', config.schema)
  }

  private get ref(): string {
    return this.schema ? `"${this.schema}"."${this.table}"` : `"${this.table}"`
  }

  // Normalizes the different result shapes (TypeORM returns an array,
  // pg/PGlite return `{ rows }`).
  private async run(sql: string, params?: unknown[]): Promise<any[]> {
    const res = await this.query(sql, params)
    if (Array.isArray(res)) return res
    if (res && Array.isArray(res.rows)) return res.rows
    return []
  }

  /** A `... IF NOT EXISTS` statement, sent again when a parallel start won the race for the name. */
  private async create(sql: string): Promise<void> {
    try {
      await this.run(sql)
    } catch (error) {
      if (!LOST_RACE.has(sqlState(error) ?? '')) throw error
      await this.run(sql)
    }
  }

  /** Read once per store, on first use: `init()` may have run in another process. */
  private extension(): Promise<Pgvector> {
    this.pgvector ??= this.readExtension().catch((error) => {
      this.pgvector = undefined
      throw error
    })
    return this.pgvector
  }

  private async readExtension(): Promise<Pgvector> {
    const [found] = await this.run(
      `SELECT n.nspname AS schema, e.extversion AS version, has_schema_privilege(n.oid, 'USAGE') AS usable
       FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
       WHERE e.extname = 'vector'`
    )
    if (!found) throw new Error('PgVectorStore: the database has no `vector` extension, run init() first')
    if (!found.usable) {
      throw new Error(
        `PgVectorStore: the \`vector\` extension is in the schema "${found.schema}", which this store's role ` +
          'cannot use. Move it where every role can: ALTER EXTENSION vector SET SCHEMA public'
      )
    }
    const [major = 0, minor = 0] = String(found.version).split('.').map(Number)
    return { schema: `"${found.schema.replaceAll('"', '""')}"`, iterativeScan: major > 0 || minor >= 8 }
  }

  /**
   * Enables the extension and creates the table and its indexes if missing. Idempotent, also when
   * several processes start together.
   */
  async init(): Promise<void> {
    await this.create('CREATE EXTENSION IF NOT EXISTS vector SCHEMA public')
    const { schema } = await this.extension()
    if (this.schema) {
      await this.create(`CREATE SCHEMA IF NOT EXISTS "${this.schema}"`)
    }
    await this.create(
      `CREATE TABLE IF NOT EXISTS ${this.ref} (
         id text PRIMARY KEY,
         content text NOT NULL,
         metadata jsonb,
         embedding ${schema}.vector(${this.dimensions}) NOT NULL
       )`
    )
    await this.assertTable()

    const type = indexedType(this.dimensions)
    if (type) {
      const { distance } = this
      await this.create(
        `CREATE INDEX IF NOT EXISTS "${this.indexName(`embedding_${distance}_idx`)}" ON ${this.ref}
         USING hnsw ((${this.embeddingAs(schema, type)}) ${schema}.${type}_${distance}_ops)`
      )
    }
    await this.create(
      `CREATE INDEX IF NOT EXISTS "${this.indexName('metadata_idx')}" ON ${this.ref} USING gin (metadata jsonb_path_ops)`
    )
  }

  // CREATE TABLE IF NOT EXISTS leaves a table of another size as it is.
  private async assertTable(): Promise<void> {
    const [column] = await this.run(
      `SELECT atttypmod AS dimensions FROM pg_attribute
       WHERE attrelid = to_regclass($1) AND attname = 'embedding' AND NOT attisdropped`,
      [this.ref]
    )
    const found = Number(column?.dimensions ?? -1)
    if (found === this.dimensions) return
    const held = found > 0 ? `embeddings of ${found} dimensions` : 'no `embedding` column of a fixed size'
    throw new Error(`PgVectorStore: the table ${this.ref} has ${held}, the store is configured for ${this.dimensions}`)
  }

  // Cut names keep a digest of the table: two long names that begin alike would share an index name, and
  // IF NOT EXISTS would skip the second index.
  private indexName(suffix: string): string {
    const name = `${this.table}_${suffix}`
    if (name.length <= IDENTIFIER_BYTES) return name
    const digest = createHash('sha256').update(this.table).digest('hex').slice(0, 8)
    return `${this.table.slice(0, IDENTIFIER_BYTES - suffix.length - digest.length - 2)}_${digest}_${suffix}`
  }

  // The index and the search must write the same expression, or the planner does not match them.
  private embeddingAs(schema: string, type: 'vector' | 'halfvec'): string {
    return type === 'halfvec' ? `embedding::${schema}.halfvec(${this.dimensions})` : 'embedding'
  }

  /**
   * Inserts or updates one embedding row.
   */
  async upsert(
    id: string,
    content: string,
    embedding: number[],
    metadata?: Record<string, unknown>
  ): Promise<void> {
    await this.upsertMany([{ id, content, embedding, metadata }])
  }

  /**
   * Batch upsert, in statements of 500 rows. Every embedding is checked before the first one; of an
   * `id` given more than once, the last row is kept.
   */
  async upsertMany(rows: VectorRow[]): Promise<void> {
    for (const { embedding } of rows) this.assertEmbedding(embedding)
    // ON CONFLICT DO UPDATE refuses to touch a row twice in one statement. In id order: two calls that
    // write the same rows wait for one another, and in different orders the server would end one of them.
    const unique = [...new Map(rows.map((row) => [row.id, row])).values()].sort((a, b) => (a.id < b.id ? -1 : 1))
    if (!unique.length) return
    const { schema } = await this.extension()
    for (let start = 0; start < unique.length; start += INSERT_ROWS) {
      const batch = unique.slice(start, start + INSERT_ROWS)
      const values = batch.map((_, row) => {
        const at = row * 4
        return `($${at + 1}, $${at + 2}, $${at + 3}::jsonb, $${at + 4}::${schema}.vector)`
      })
      await this.run(
        `INSERT INTO ${this.ref} (id, content, metadata, embedding)
         VALUES ${values.join(', ')}
         ON CONFLICT (id) DO UPDATE
           SET content = EXCLUDED.content,
               metadata = EXCLUDED.metadata,
               embedding = EXCLUDED.embedding`,
        batch.flatMap(({ id, content, metadata, embedding }) => [
          id,
          content,
          metadata ? JSON.stringify(metadata) : null,
          toVectorLiteral(embedding)
        ])
      )
    }
  }

  /**
   * Returns the `k` nearest rows to the query vector, closest first and equal distances by `id`. With
   * `metadata`, only among the rows whose metadata contains it.
   */
  async search(embedding: number[], k = 5, { metadata }: VectorSearchOptions = {}): Promise<VectorMatch[]> {
    this.assertEmbedding(embedding)
    wholeNumber('PgVectorStore: `k`', k, 'rows', 1, MAX_K)
    const params: unknown[] = [toVectorLiteral(embedding)]
    if (metadata !== undefined) params.push(toFilter(metadata))

    const { schema, iterativeScan } = await this.extension()
    const type = indexedType(this.dimensions)
    const probe = `$1::${schema}.${type ?? 'vector'}`
    const conditions = [
      ...(type ? [scanSettings(k, iterativeScan)] : []),
      ...(metadata !== undefined ? ['metadata @> $2::jsonb'] : [])
    ]
    const rows = await this.run(
      `SELECT id, content, metadata,
              ${this.embeddingAs(schema, type ?? 'vector')} OPERATOR(${schema}.${DISTANCE_OP[this.distance]}) ${probe} AS distance
       FROM ${this.ref}
       ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
       ORDER BY distance ASC, id ASC
       LIMIT ${k}`,
      params
    )
    return rows.map((r: any) => ({
      id: r.id,
      content: r.content,
      metadata: typeof r.metadata === 'string' ? JSON.parse(r.metadata) : (r.metadata ?? null),
      distance: Number(r.distance)
    }))
  }

  async delete(id: string): Promise<void> {
    await this.run(`DELETE FROM ${this.ref} WHERE id = $1`, [id])
  }

  async count(): Promise<number> {
    const rows = await this.run(`SELECT count(*)::int AS c FROM ${this.ref}`)
    return rows[0]?.c ?? 0
  }

  private assertEmbedding(embedding: number[]): void {
    if (!Array.isArray(embedding) || embedding.length !== this.dimensions) {
      throw new Error(
        `PgVectorStore: embedding length ${embedding?.length} does not match configured dimensions ${this.dimensions}`
      )
    }
    const at = embedding.findIndex((value) => !Number.isFinite(value))
    if (at !== -1) throw new Error(`PgVectorStore: the embedding holds a value that is not a finite number, at index ${at}`)
  }
}

// JSON leaves out an undefined value, and a filter that lost its tenant or owner would match every row.
function toFilter(metadata: Record<string, unknown>): string {
  return JSON.stringify(metadata, (key, value) => {
    if (value === undefined) throw new Error(`PgVectorStore: the metadata filter has no value for '${key}'`)
    return value
  })
}

/**
 * A condition, always true, that prepares the HNSW scan inside the statement itself, as an executor may
 * give each statement another connection. Without it a scan stops at `hnsw.ef_search` candidates (40),
 * whatever `k` is, and a filter thins those out. It holds no column, so Postgres evaluates it once,
 * before the scan; the settings last until the end of the transaction.
 */
function scanSettings(k: number, iterativeScan: boolean): string {
  const settings = [
    `set_config('hnsw.ef_search', greatest(current_setting('hnsw.ef_search', true)::int, 40, ${k})::text, true)`,
    // `strict_order`, because the ties are sorted on top of an index scan that must come out in order.
    ...(iterativeScan ? [`set_config('hnsw.iterative_scan', 'strict_order', true)`] : [])
  ]
  return `(SELECT ${settings.join(' || ')}) IS NOT NULL`
}
