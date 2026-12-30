/* eslint-disable @typescript-eslint/no-explicit-any */
import { expect } from 'expect'
import { PgVectorStore } from '../../lib/ai/vector-store.js'

// Integration test for the engine-agnostic vector store, backed by embedded
// PGlite + pgvector. Uses a deterministic local embedder (no network) so it
// runs anywhere. This is exactly how the store works on a real Postgres too —
// only the `query` executor differs.
describe('PgVectorStore (pgvector on PGlite)', () => {
  let pg: any
  let store: PgVectorStore

  // Tiny deterministic "embedder": 3 axes ~ [animal, vehicle, plant].
  const VECTORS: Record<string, number[]> = {
    cat: [1, 0, 0],
    dog: [0.9, 0.1, 0],
    car: [0, 1, 0],
    truck: [0.1, 0.9, 0],
    rose: [0, 0, 1]
  }

  before(async () => {
    const { PGlite } = await import('@electric-sql/pglite')
    const { vector } = await import('@electric-sql/pglite-pgvector')
    pg = await PGlite.create({ extensions: { vector } })

    store = new PgVectorStore({
      query: (sql: string, params?: unknown[]) => pg.query(sql, params),
      table: 'doc_embeddings',
      dimensions: 3,
      distance: 'cosine'
    })
    await store.init()
    await store.upsertMany(
      Object.entries(VECTORS).map(([content, embedding]) => ({
        id: content,
        content,
        embedding,
        metadata: { kind: content }
      }))
    )
  })

  after(async () => {
    if (pg) await pg.close()
  })

  it('persists all rows', async () => {
    expect(await store.count()).toBe(5)
  })

  it('returns the nearest neighbour first', async () => {
    const matches = await store.search([1, 0, 0], 2)
    expect(matches[0].id).toBe('cat')
    expect(matches[1].id).toBe('dog') // second-closest animal
    expect(matches[0].distance).toBeLessThanOrEqual(matches[1].distance)
  })

  it('groups semantically similar items (vehicles)', async () => {
    const matches = await store.search([0, 1, 0], 2)
    expect(matches.map((m) => m.id).sort()).toEqual(['car', 'truck'])
  })

  it('round-trips metadata', async () => {
    const [top] = await store.search([0, 0, 1], 1)
    expect(top.id).toBe('rose')
    expect(top.metadata).toEqual({ kind: 'rose' })
  })

  it('upsert updates an existing row in place', async () => {
    await store.upsert('cat', 'cat (updated)', [1, 0, 0], { kind: 'feline' })
    expect(await store.count()).toBe(5) // no duplicate
    const [top] = await store.search([1, 0, 0], 1)
    expect(top.content).toBe('cat (updated)')
    expect(top.metadata).toEqual({ kind: 'feline' })
  })

  it('delete removes a row', async () => {
    await store.delete('rose')
    expect(await store.count()).toBe(4)
  })

  it('honours a different distance metric (l2)', async () => {
    const l2 = new PgVectorStore({
      query: (sql: string, params?: unknown[]) => pg.query(sql, params),
      table: 'doc_embeddings',
      dimensions: 3,
      distance: 'l2'
    })
    const matches = await l2.search([1, 0, 0], 1)
    expect(matches[0].id).toBe('cat')
  })

  it('rejects vectors with the wrong dimensionality', async () => {
    await expect(store.search([1, 0])).rejects.toThrow(/dimensions/)
    await expect(store.upsert('x', 'x', [1, 2, 3, 4])).rejects.toThrow(/dimensions/)
  })

  it('isolates data per schema (multi-tenant)', async () => {
    const tenantStore = new PgVectorStore({
      query: (sql: string, params?: unknown[]) => pg.query(sql, params),
      table: 'doc_embeddings',
      dimensions: 3,
      schema: 'tenant_x'
    })
    await tenantStore.init()
    await tenantStore.upsert('only-here', 'tenant doc', [1, 1, 1])
    expect(await tenantStore.count()).toBe(1) // isolated from the public table (4 rows)
  })
})

type Statement = { sql: string; params?: unknown[] }

const pgError = (code: string) => Object.assign(new Error(`SQLSTATE ${code}`), { code })

describe('PgVectorStore configuration', () => {
  const query = async () => []

  it('refuses a table or a schema that is not a plain identifier', () => {
    for (const name of ['a"b', 'a.b', 'a b', '1a', '', 'a'.repeat(64)]) {
      expect(() => new PgVectorStore({ query, dimensions: 3, table: name })).toThrow(/`table` must match/)
      expect(() => new PgVectorStore({ query, dimensions: 3, schema: name })).toThrow(/`schema` must match/)
    }
    expect(() => new PgVectorStore({ query, dimensions: 3, table: 'Docs_1', schema: '_t' })).not.toThrow()
  })

  it('refuses dimensions a vector column cannot have', () => {
    for (const dimensions of [0, -1, 1.5, NaN, 16001, '3); DROP TABLE x; --' as unknown as number]) {
      expect(() => new PgVectorStore({ query, dimensions })).toThrow(/whole number of dimensions, from 1 to 16000/)
    }
  })
})

// Two calls that lock the same rows in different orders can wait for one another, and the server ends one.
describe('PgVectorStore.upsertMany beside another call', () => {
  it('writes the rows in id order, whatever the order they come in, and the last of two with one id', async () => {
    const written: unknown[][] = []
    const store = new PgVectorStore({
      query: async (sql: string, params?: unknown[]) => {
        if (/INSERT INTO/.test(sql)) written.push(params!)
        return { rows: [{ schema: 'public', version: '0.8.1', usable: true }] }
      },
      dimensions: 2
    })
    const row = (id: string, content = id) => ({ id, content, embedding: [1, 0] })
    await store.upsertMany([row('b', 'old'), row('c'), row('a'), row('b', 'new')])
    await store.upsertMany([row('a'), row('b'), row('c')])
    const each = (field: number) => written.map((params) => params.filter((_, i) => i % 4 === field))
    expect(each(0)).toEqual([['a', 'b', 'c'], ['a', 'b', 'c']])
    expect(each(1)[0]).toEqual(['a', 'new', 'c'])
  })
})

describe('PgVectorStore checks its input before any statement', () => {
  const statements: Statement[] = []
  const store = new PgVectorStore({
    query: async (sql, params) => {
      statements.push({ sql, params })
      return []
    },
    dimensions: 2
  })

  afterEach(() => expect(statements).toEqual([]))

  it('refuses a batch for one wrong row, whatever its place', async () => {
    const good = { id: 'a', content: 'a', embedding: [1, 2] }
    await expect(store.upsertMany([good, { ...good, id: 'b', embedding: [1] }])).rejects.toThrow(/length 1 .* dimensions 2/)
    await expect(store.upsertMany([good, { ...good, id: 'b', embedding: [1, NaN] }])).rejects.toThrow(/finite number, at index 1/)
    await expect(store.search([Infinity, 0])).rejects.toThrow(/finite number, at index 0/)
  })

  it('sends nothing for an empty batch', async () => {
    await store.upsertMany([])
  })

  it('refuses a k that is not a whole number from 1 to 1000', async () => {
    for (const k of [0, -1, 1.5, 1001, NaN, '5; DROP TABLE x' as unknown as number]) {
      await expect(store.search([1, 0], k)).rejects.toThrow(/`k` must be a whole number of rows, from 1 to 1000/)
    }
  })

  it('refuses a filter with an undefined value, which JSON would drop', async () => {
    await expect(store.search([1, 0], 5, { metadata: { owner: undefined } })).rejects.toThrow(/no value for 'owner'/)
  })
})

describe('PgVectorStore.init when several processes start together', () => {
  // Answers `failures` to the first CREATE TABLE statements, then as a database that has everything.
  function racing(...failures: unknown[]) {
    const statements: string[] = []
    const store = new PgVectorStore({
      query: async (sql) => {
        statements.push(sql)
        if (sql.startsWith('CREATE TABLE') && failures.length) throw failures.shift()
        if (sql.includes('pg_extension')) return [{ schema: 'public', version: '0.8.1', usable: true }]
        if (sql.includes('pg_attribute')) return [{ dimensions: 3 }]
        return []
      },
      dimensions: 3
    })
    return { store, tables: () => statements.filter((sql) => sql.startsWith('CREATE TABLE')).length }
  }

  it('sends a statement again when another start created the object first', async () => {
    for (const code of ['23505', '42P07', '42710']) {
      for (const error of [pgError(code), new Error('Failed query', { cause: pgError(code) })]) {
        const { store, tables } = racing(error)
        await store.init()
        expect(tables()).toBe(2)
      }
    }
  })

  it('gives up on the second failure, and at once on any other error', async () => {
    const twice = racing(pgError('23505'), pgError('23505'))
    await expect(twice.store.init()).rejects.toThrow('SQLSTATE 23505')
    expect(twice.tables()).toBe(2)

    const denied = racing(pgError('42501'))
    await expect(denied.store.init()).rejects.toThrow('SQLSTATE 42501')
    expect(denied.tables()).toBe(1)
  })
})

describe('PgVectorStore on a database of its own', () => {
  let pg: any
  let statements: Statement[]
  const query = (sql: string, params?: unknown[]) => {
    statements.push({ sql, params })
    return pg.query(sql, params)
  }
  const last = () => statements[statements.length - 1]
  const row = (id: string, embedding: number[], metadata?: Record<string, unknown>) => ({ id, content: id, embedding, metadata })
  /** The plan of the last statement, with the planner kept off a sequential scan of a small table. */
  const plan = async () => {
    const { sql, params } = last()
    const { rows } = await pg.transaction(async (tx: any) => {
      await tx.exec('SET LOCAL enable_seqscan = off; SET LOCAL enable_bitmapscan = off')
      return tx.query(`EXPLAIN ${sql}`, params)
    })
    return rows.map((r: any) => r['QUERY PLAN']).join('\n')
  }
  const indexes = async (table: string) =>
    (await pg.query('SELECT indexname, indexdef FROM pg_indexes WHERE tablename = $1', [table])).rows as Array<{
      indexname: string
      indexdef: string
    }>

  before(async () => {
    const { PGlite } = await import('@electric-sql/pglite')
    const { vector } = await import('@electric-sql/pglite-pgvector')
    pg = await PGlite.create({ extensions: { vector } })
  })
  after(() => pg.close())

  // An empty database for each test: starting an engine takes longer than any of them.
  beforeEach(async () => {
    statements = []
    await pg.exec(`
      RESET ROLE; RESET ALL;
      DROP EXTENSION IF EXISTS vector CASCADE;
      DO $$ DECLARE s name; BEGIN
        FOR s IN SELECT nspname FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname <> 'information_schema' LOOP
          EXECUTE format('DROP SCHEMA %I CASCADE', s);
        END LOOP;
      END $$;
      CREATE SCHEMA public;
      DROP ROLE IF EXISTS tenant_b;`)
  })

  it('serves tenants whose search_path holds their schema only, and outlives any of them', async () => {
    const tenant = (name: string) =>
      new PgVectorStore({
        query: async (sql, params) => {
          await pg.exec(`SET search_path TO ${name}`)
          return pg.query(sql, params)
        },
        table: 'docs',
        dimensions: 2
      })
    await pg.exec('CREATE SCHEMA tenant_a; CREATE SCHEMA tenant_b')
    const [a, b] = [tenant('tenant_a'), tenant('tenant_b')]
    for (const store of [a, b]) {
      await store.init()
      await store.init()
      await store.upsert('x', 'x', [1, 0])
    }
    await pg.exec('DROP SCHEMA tenant_a CASCADE')
    await b.upsert('y', 'y', [0, 1])
    expect((await b.search([1, 0])).map((match) => match.id)).toEqual(['x', 'y'])
  })

  it('finds an extension that lives in another schema', async () => {
    await pg.exec('CREATE SCHEMA "ext ""1"; CREATE EXTENSION vector SCHEMA "ext ""1"')
    const store = new PgVectorStore({ query, dimensions: 2 })
    await store.init()
    await store.upsert('x', 'x', [1, 0])
    expect(await store.search([1, 0])).toHaveLength(1)
  })

  it('refuses an extension in a schema its role cannot use, and says how to move it', async () => {
    await pg.exec('CREATE SCHEMA tenant_a; CREATE EXTENSION vector SCHEMA tenant_a; CREATE ROLE tenant_b; SET ROLE tenant_b')
    const store = new PgVectorStore({ query, dimensions: 2 })
    await expect(store.search([1, 0])).rejects.toThrow(/schema "tenant_a".*ALTER EXTENSION vector SET SCHEMA public/)
  })

  it('works without init() when another process ran it, and says so when none did', async () => {
    const store = new PgVectorStore({ query, dimensions: 2 })
    await expect(store.upsert('x', 'x', [1, 0])).rejects.toThrow(/run init\(\) first/)
    await new PgVectorStore({ query, dimensions: 2 }).init()
    await store.upsert('x', 'x', [1, 0])
    statements = []
    expect(await store.search([1, 0])).toHaveLength(1)
    expect(statements).toHaveLength(1) // the extension is read once
  })

  it('refuses a table made for another size, naming both', async () => {
    await new PgVectorStore({ query, dimensions: 2 }).init()
    await expect(new PgVectorStore({ query, dimensions: 3 }).init()).rejects.toThrow(/2 dimensions.*configured for 3/)
  })

  for (const distance of ['l2', 'cosine', 'ip'] as const) {
    it(`searches by ${distance} through its own index`, async () => {
      const store = new PgVectorStore({ query, dimensions: 2, distance })
      await store.init()
      await store.upsertMany([row('b', [1, 0]), row('a', [1, 0]), row('c', [0, 1])])
      expect((await store.search([1, 0], 3)).map((match) => match.id)).toEqual(['a', 'b', 'c'])
      expect(await plan()).toContain(`Index Scan using embeddings_embedding_${distance}_idx`)
    })
  }

  it('indexes up to 4000 dimensions in half precision, and none above', async () => {
    const unit = (size: number, at: number) => Array.from({ length: size }, (_, i) => (i === at ? 1 : 0))
    const half = new PgVectorStore({ query, table: 'half', dimensions: 3072 })
    await half.init()
    await half.upsertMany([row('a', unit(3072, 0)), row('b', unit(3072, 1))])
    expect((await half.search(unit(3072, 1), 1))[0].id).toBe('b')
    expect(await plan()).toContain('Index Scan using half_embedding_cosine_idx')

    const large = new PgVectorStore({ query, table: 'large', dimensions: 4001 })
    await large.init()
    await large.upsert('a', 'a', unit(4001, 0))
    expect(await large.search(unit(4001, 0), 1)).toHaveLength(1)
    expect((await indexes('large')).some(({ indexdef }) => indexdef.includes('hnsw'))).toBe(false)
  })

  it('returns k rows through the index, with a filter too, and leaves the session settings alone', async () => {
    const store = new PgVectorStore({ query, dimensions: 2 })
    await store.init()
    await store.upsertMany(
      Array.from({ length: 1200 }, (_, i) => row(`r${i}`, [Math.cos(i / 800), Math.sin(i / 800)], { half: i % 2, tags: ['t', i] }))
    )
    await pg.exec('SET enable_seqscan = off; SET enable_bitmapscan = off')
    const all = await store.search([1, 0], 300)
    expect(await plan()).toContain('Index Scan using embeddings_embedding_cosine_idx')
    expect(all.map((match) => match.id)).toEqual(Array.from({ length: 300 }, (_, i) => `r${i}`))

    const odd = await store.search([1, 0], 300, { metadata: { half: 1 } })
    expect(odd.map((match) => match.id)).toEqual(Array.from({ length: 300 }, (_, i) => `r${i * 2 + 1}`))
    expect((await store.search([1, 0], 5, { metadata: { half: 1, tags: [7] } })).map((match) => match.id)).toEqual(['r7'])
    expect((await pg.query('SHOW hnsw.ef_search')).rows[0]['hnsw.ef_search']).toBe('40')
  })

  it('writes 500 rows a statement, and the last row of a repeated id', async () => {
    const store = new PgVectorStore({ query, dimensions: 2 })
    await store.init()
    statements = []
    const rows = Array.from({ length: 1001 }, (_, i) => row(`r${i}`, [i, 1]))
    await store.upsertMany([...rows, { ...row('r0', [5, 5], { again: true }), content: 'last' }])
    expect(statements.map(({ params }) => params?.length)).toEqual([2000, 2000, 4])
    expect(await store.count()).toBe(1001)
    const [found] = await store.search([1, 1], 1, { metadata: { again: true } })
    expect(found).toMatchObject({ id: 'r0', content: 'last' })
  })

  it('writes every placeholder once, in order', async () => {
    const store = new PgVectorStore({ query, dimensions: 2, schema: 'tenant_a' })
    await store.init()
    await store.upsertMany([row('a', [1, 0]), row('b', [0, 1], { k: 1 })])
    await store.search([1, 0], 2, { metadata: { k: 1 } })
    await store.delete('a')
    for (const { sql, params = [] } of statements) {
      expect(sql.match(/\$\d+/g) ?? []).toEqual(params.map((_, i) => `$${i + 1}`))
    }
  })

  it('gives two long table names that begin alike an index each', async () => {
    const tables = ['a', 'b'].map((end) => 'documents_'.repeat(6) + end)
    for (const table of tables) {
      await new PgVectorStore({ query, table, dimensions: 2 }).init()
      const names = (await indexes(table)).map(({ indexname }) => indexname)
      expect(names).toHaveLength(3) // the primary key, the embedding, the metadata
      for (const name of names) expect(name.length).toBeLessThanOrEqual(63)
    }
  })
})
