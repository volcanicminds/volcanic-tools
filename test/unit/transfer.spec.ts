/* eslint-disable @typescript-eslint/no-explicit-any */
//
// TransferManager: the resumable upload endpoint (tus), wrapped.
//
// The wrapper owns seven things, and each of them is a place where a mistake is silent rather
// than loud: which store a driver builds, what happens to a request before tus sees it (the
// authorization gate), whose an upload is, when one left behind goes, the arguments a
// consumer's hook receives and what its failure does, what an error tells the client, and the
// refusals when the configuration cannot produce a store at all. Nothing leaves the machine: the
// local driver writes into a temporary directory, the S3 one into a bucket in memory, and both are
// tested over HTTP on the loopback.
//
import { expect } from 'expect'
import { createHash } from 'crypto'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { createServer } from 'http'
import type { AddressInfo } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import { Readable } from 'stream'
import { S3 as S3Client } from '@aws-sdk/client-s3'
import { EVENTS, Upload } from '@tus/server'
import { TransferManager } from '../../lib/transfer/index.js'

const S3 = {
  bucket: 'uploads',
  endPoint: 'minio.test',
  port: 9000,
  useSSL: false,
  accessKey: 'key',
  secretKey: 'secret'
}

/** An upload id of the shape the server generates, the same for the same name. */
const idOf = (name: string) => createHash('md5').update(name).digest('hex')

/** An error as the AWS SDK throws it: S3's code in `name` and `Code`, and none in `code`. */
const s3Error = (name: string) => Object.assign(new Error(name), { name, Code: name, $fault: 'client', $metadata: {} })

/**
 * A bucket in memory behind the S3 calls the store makes: listed three keys at a time, and
 * answering for a missing object, and for a multipart upload completed or aborted, as S3 does.
 */
class FakeBucket {
  readonly objects = new Map<string, { body: string; metadata: Record<string, string>; at: Date }>()
  /** The multipart uploads open, by their id. */
  readonly open = new Map<string, { key: string; at: Date; parts: { PartNumber: number; ETag: string; body: string }[] }>()
  /** The keys read, in order, and the most reads there were at once. */
  readonly reads: string[] = []
  mostReadsAtOnce = 0
  /** Thrown by the next call of that name, once. */
  readonly failing: Record<string, Error> = {}
  private reading = 0
  private opened = 0

  keys = () => [...this.objects.keys()].sort()

  put(key: string, { body = '', metadata = {}, at = new Date() }: { body?: string; metadata?: any; at?: Date } = {}) {
    this.objects.set(key, { body, metadata, at })
  }

  start(key: string, at = new Date()): string {
    const uploadId = `mp-${++this.opened}`
    this.open.set(uploadId, { key, at, parts: [] })
    return uploadId
  }

  /** An upload as tus leaves it `at` a time: its `.info`, and the object when finished or the part when not. */
  upload(key: string, { owner, finished = false, at = new Date() }: { owner?: string; finished?: boolean; at?: Date } = {}) {
    const uploadId = this.start(key, at)
    if (finished) this.open.delete(uploadId)
    const file = { id: key, size: 5, offset: 0, metadata: owner ? { owner } : {}, creation_date: at.toISOString() }
    this.put(`${key}.info`, { body: JSON.stringify(file), metadata: { 'upload-id': uploadId }, at })
    this.put(finished ? key : `${key}.part`, { body: finished ? 'hello' : 'he', at })
  }

  private fail(call: string) {
    const error = this.failing[call]
    delete this.failing[call]
    if (error) throw error
  }

  private multipart(uploadId: string) {
    const open = this.open.get(uploadId)
    if (!open) throw s3Error('NoSuchUpload')
    return open
  }

  private object(key: string, missing: string) {
    const object = this.objects.get(key)
    if (!object) throw s3Error(missing)
    return object
  }

  private static async text(body: any): Promise<string> {
    if (typeof body === 'string') return body
    const chunks: Buffer[] = []
    for await (const chunk of body) chunks.push(chunk)
    return Buffer.concat(chunks).toString()
  }

  readonly client = {
    listObjectsV2: async ({ Prefix = '', ContinuationToken }: any) => {
      const keys = this.keys().filter((key) => key.startsWith(Prefix))
      const from = Number(ContinuationToken ?? 0)
      const next = from + 3 < keys.length ? String(from + 3) : undefined
      return {
        Contents: keys.slice(from, from + 3).map((Key) => ({ Key, LastModified: this.objects.get(Key)!.at })),
        IsTruncated: next !== undefined,
        NextContinuationToken: next
      }
    },
    listMultipartUploads: async ({ Prefix = '' }: any) => ({
      Uploads: [...this.open]
        .filter(([, { key }]) => key.startsWith(Prefix))
        .map(([UploadId, { key, at }]) => ({ Key: key, UploadId, Initiated: at })),
      IsTruncated: false
    }),
    getObject: async ({ Key }: any) => {
      this.reads.push(Key)
      this.mostReadsAtOnce = Math.max(this.mostReadsAtOnce, ++this.reading)
      try {
        await new Promise((resolve) => setImmediate(resolve))
        this.fail('getObject')
        const { body, metadata } = this.object(Key, 'NoSuchKey')
        const Body = Object.assign(Readable.from([Buffer.from(body)]), { transformToString: async () => body })
        return { Metadata: metadata, Body }
      } finally {
        this.reading--
      }
    },
    headObject: async ({ Key }: any) => ({ ContentLength: this.object(Key, 'NotFound').body.length }),
    putObject: async ({ Key, Body, Metadata }: any) => {
      this.fail('putObject')
      this.put(Key, { body: await FakeBucket.text(Body), metadata: Metadata })
      return {}
    },
    deleteObject: async ({ Key }: any) => void this.objects.delete(Key),
    deleteObjects: async ({ Delete }: any) => {
      for (const { Key } of Delete.Objects) this.objects.delete(Key)
      return {}
    },
    createMultipartUpload: async ({ Key }: any) => ({ Key, UploadId: this.start(Key) }),
    uploadPart: async ({ UploadId, PartNumber, Body }: any) => {
      const part = { PartNumber, ETag: `etag-${PartNumber}`, body: await FakeBucket.text(Body) }
      this.multipart(UploadId).parts.push(part)
      return { ETag: part.ETag }
    },
    listParts: async ({ UploadId }: any) => ({
      Parts: this.multipart(UploadId).parts.map(({ PartNumber, ETag, body }) => ({ PartNumber, ETag, Size: body.length }))
    }),
    completeMultipartUpload: async ({ Key, UploadId }: any) => {
      this.put(Key, { body: this.multipart(UploadId).parts.map(({ body }) => body).join('') })
      this.open.delete(UploadId)
      return { Location: Key }
    },
    abortMultipartUpload: async ({ UploadId }: any) => {
      this.fail('abortMultipartUpload')
      this.multipart(UploadId)
      this.open.delete(UploadId)
      return {}
    }
  }
}

/** Serves `manager` on the loopback, as the owner the `x-owner` header names: where, and how to stop. */
async function serve(manager: TransferManager) {
  const http = createServer((req, res) => void manager.handle(req, res, req.headers['x-owner'] as string | undefined))
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
  return {
    base: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
    async stop() {
      manager.close()
      await new Promise((resolve) => http.close(resolve))
    }
  }
}

const TUS = { 'Tus-Resumable': '1.0.0' }
const APPEND = { 'Upload-Offset': '0', 'Content-Type': 'application/offset+octet-stream' }

/** What the module logs while `work` runs, on the host's logger: the errors, with their messages. */
async function logged(work: () => Promise<void>): Promise<[message: string, error: string][]> {
  const host = globalThis as any
  const { isLoggingEnabled, log } = host
  const lines: [string, string][] = []
  host.isLoggingEnabled = true
  host.log = { error: ({ err }: any, message: string) => lines.push([message, err.message]) }
  try {
    await work()
  } finally {
    Object.assign(host, { isLoggingEnabled, log })
  }
  return lines
}

let directory: string

describe('TransferManager', () => {
  before(() => {
    directory = mkdtempSync(join(tmpdir(), 'volcanic-transfer-'))
  })
  after(() => {
    rmSync(directory, { recursive: true, force: true })
  })

  const local = (over: any = {}) =>
    new TransferManager({ driver: 'local', path: '/files', maxSize: 0, local: { directory }, ...over })
  /** A manager on `bucket`; every manager given the same one is another instance of the same server. */
  const onS3 = (bucket: FakeBucket, { prefix, ...over }: any = {}) => {
    const manager = new TransferManager({ driver: 's3', path: '/files', maxSize: 0, s3: { ...S3, prefix }, ...over })
    ;(manager.getServer().datastore as any).client = bucket.client
    return manager
  }

  describe('the store a configuration produces', () => {
    it('builds a local store on the directory it was given', () => {
      const manager = local()
      expect(manager.isImplemented()).toBe(true)
      const server: any = manager.getServer()
      expect(server.options.path).toBe('/files')
      expect(server.datastore).toBeDefined()
    })

    it('carries the size limit to the server, where tus enforces it', () => {
      const server: any = local({ maxSize: 1024 }).getServer()
      expect(server.options.maxSize).toBe(1024)
    })

    it('refuses a size limit left out, or that is not a whole number of bytes: unlimited is an explicit 0', () => {
      for (const maxSize of [undefined, -1, 1.5, Number.NaN, '1024']) {
        expect(() => local({ maxSize })).toThrow(/maxSize must be a whole number of bytes, 0 or more/)
      }
      expect(() => local({ maxSize: 0 })).not.toThrow()
    })

    it('refuses a local driver with no directory, instead of writing somewhere else', () => {
      expect(() => local({ local: undefined })).toThrow(/requires "directory" path/)
      expect(() => local({ local: {} })).toThrow(/requires "directory" path/)
    })

    it('refuses an S3 driver with no S3 configuration', () => {
      expect(() => local({ driver: 's3' })).toThrow(/requires s3 config object/)
    })

    it('refuses a driver it does not have, naming it', () => {
      expect(() => local({ driver: 'gcs' })).toThrow(/Unsupported driver gcs/)
    })

    it('reaches S3 over TLS unless useSSL is false, with and without an explicit port', async () => {
      // The endpoint is composed from protocol, host and port. A deployment against AWS names no
      // port, one against MinIO always does.
      const endpoint = async (s3: any) => {
        const store: any = local({ driver: 's3', s3: { ...S3, ...s3 } }).getServer().datastore
        const { protocol, hostname, port } = await store.client.config.endpoint()
        return [protocol, hostname, port]
      }
      expect(await endpoint({ useSSL: undefined })).toEqual(['https:', 'minio.test', 9000])
      expect(await endpoint({ useSSL: undefined, port: undefined })).toEqual(['https:', 'minio.test', undefined])
      expect(await endpoint({ useSSL: true })).toEqual(['https:', 'minio.test', 9000])
      expect(await endpoint({ useSSL: false })).toEqual(['http:', 'minio.test', 9000])
    })

    it('locks an upload with the locker it was given, which several instances can share', async () => {
      const calls: string[] = []
      const locker = {
        newLock: (id: string) => ({
          lock: async () => void calls.push(`lock ${id}`),
          unlock: async () => void calls.push(`unlock ${id}`)
        })
      }
      const { base, stop } = await serve(local({ locker }))
      try {
        const created = await fetch(`${base}/files`, { method: 'POST', headers: { ...TUS, 'Upload-Length': '5' } })
        const url = created.headers.get('location')!
        const id = url.split('/').pop()
        expect(calls).toEqual([`lock ${id}`, `unlock ${id}`])
        await fetch(url, { method: 'PATCH', headers: { ...TUS, ...APPEND }, body: 'hello' })
        expect(calls.slice(2)).toEqual([`lock ${id}`, `unlock ${id}`])
      } finally {
        await stop()
      }
    })
  })

  describe('the gate in front of tus', () => {
    // A creation: any other request is refused before the validator when the store has no such upload.
    const request = () => ({ headers: {}, method: 'POST', url: '/files' }) as any
    // tus 2 calls the hook with the request and the upload id, as TransferValidator declares.
    const ID = idOf('fresh')

    it('runs the validator on every incoming request', async () => {
      const manager = local()
      const seen: any[] = []
      manager.setValidator(async (req, id) => {
        seen.push([req, id])
      })
      const server: any = manager.getServer()
      const req = request()
      await server.options.onIncomingRequest(req, ID)
      expect(seen).toEqual([[req, ID]])
    })

    it('lets the validator refusal through, because that refusal is the authorization', async () => {
      // A validator that throws must stop the request. Swallowed here, an upload endpoint would
      // accept bytes from anyone who knows the URL.
      const manager = local()
      manager.setValidator(async () => {
        throw new Error('NOT_ALLOWED')
      })
      const server: any = manager.getServer()
      await expect(server.options.onIncomingRequest(request(), ID)).rejects.toThrow('NOT_ALLOWED')
    })

    it('is a no-op when no validator was set', async () => {
      const server: any = local().getServer()
      await expect(server.options.onIncomingRequest(request(), ID)).resolves.toBeUndefined()
    })
  })

  const owners = (driver: 'local' | 's3') => () => {
    // Over HTTP, as the backend serves it: the owner is what the server passes to `handle`, here
    // read from a header the test sets, never what the client writes in the upload's metadata.
    let manager: TransferManager
    let base: string
    let stop: () => Promise<void>
    let canCreate: (owner?: string, uploadLength?: number) => boolean
    const bucket = new FakeBucket()

    before(async () => {
      const quota = { canCreate: async (owner?: string, uploadLength?: number) => canCreate(owner, uploadLength) }
      manager = driver === 'local' ? local(quota) : onS3(bucket, quota)
      ;({ base, stop } = await serve(manager))
    })
    after(() => stop())
    beforeEach(() => {
      canCreate = () => true
    })

    /** The names the store holds, and what each driver calls the metadata beside an upload. */
    const names = () => (driver === 'local' ? readdirSync(directory).sort() : bucket.keys())
    const beside = driver === 'local' ? '.json' : '.info'
    const put = (name: string, body: string) =>
      driver === 'local' ? writeFileSync(join(directory, name), body) : bucket.put(name, { body })
    /** The store cannot read the metadata of an upload the next time it is asked, and can again after. */
    const failOneRead = () => {
      if (driver === 's3') return void (bucket.failing.getObject = s3Error('SlowDown'))
      const { configstore } = manager.getServer().datastore as any
      configstore.get = async () => void delete configstore.get
    }
    const idIn = (url: string) => url.split('/').pop()!

    const as = (owner?: string, headers: Record<string, string> = {}) => ({
      ...TUS,
      ...(owner ? { 'x-owner': owner } : {}),
      ...headers
    })
    const metadata = (fields: Record<string, string>) =>
      Object.entries(fields)
        .map(([key, value]) => `${key} ${Buffer.from(value).toString('base64')}`)
        .join(',')
    const create = async (owner?: string, fields: Record<string, string> = {}) => {
      const response = await fetch(`${base}/files`, {
        method: 'POST',
        headers: as(owner, {
          'Upload-Length': '5',
          ...(Object.keys(fields).length ? { 'Upload-Metadata': metadata(fields) } : {})
        })
      })
      expect(response.status).toBe(201)
      return response.headers.get('location')!
    }
    const head = (url: string, owner?: string) => fetch(url, { method: 'HEAD', headers: as(owner) })
    const patch = (url: string, owner?: string) =>
      fetch(url, {
        method: 'PATCH',
        headers: as(owner, APPEND),
        body: 'hello'
      })
    const remove = (url: string, owner?: string) => fetch(url, { method: 'DELETE', headers: as(owner) })
    const stored = async (url: string) => (await manager.getServer().datastore.getUpload(idIn(url))).metadata

    it('answers 404 to anyone but the owner that created it, as if it did not exist', async () => {
      const url = await create('tenant-a/token:1')
      expect((await head(url, 'tenant-b/token:1')).status).toBe(404)
      expect((await head(url)).status).toBe(404)
      expect((await patch(url, 'tenant-a/token:2')).status).toBe(404)
      expect((await remove(url, 'tenant-a/token:2')).status).toBe(404)
      // Nothing the others sent reached it.
      const own = await head(url, 'tenant-a/token:1')
      expect([own.status, own.headers.get('upload-offset')]).toEqual([200, '0'])
      expect((await patch(url, 'tenant-a/token:1')).status).toBe(204)
      expect((await fetch(url, { headers: as('tenant-a/token:2') })).status).toBe(404)
      expect(await (await fetch(url, { headers: as('tenant-a/token:1') })).text()).toBe('hello')
    })

    it('answers 404 to a name that is not the id of an upload, and deletes nothing', async () => {
      const url = await create('tenant-a/token:1')
      // A pair the application keeps in the same place, shaped as an upload and its metadata.
      put('report', 'mine')
      put(`report${beside}`, '{"size":4,"metadata":{}}')
      const kept = names()
      for (const name of [`${idIn(url)}${beside}`, `${idIn(url)}.part`, idIn(url).toUpperCase(), 'report', `report${beside}`]) {
        for (const owner of ['tenant-a/token:1', 'tenant-b/token:1', undefined]) {
          expect([name, (await remove(`${base}/files/${name}`, owner)).status]).toEqual([name, 404])
        }
        await expect(manager.getServer().datastore.remove(name)).rejects.toMatchObject({ status_code: 404 })
      }
      expect(names()).toEqual(kept)
      expect((await head(url, 'tenant-a/token:1')).status).toBe(200)
    })

    it('answers 404 when the store cannot say whose the upload is, and opens it to nobody', async () => {
      const url = await create('tenant-a/token:1')
      const kept = names()
      for (const request of [head, patch, remove]) {
        failOneRead()
        expect((await request(url, 'tenant-b/token:1')).status).toBe(404)
      }
      expect(names()).toEqual(kept)
      expect((await head(url, 'tenant-a/token:1')).headers.get('upload-offset')).toBe('0')
    })

    it('deletes an upload for its owner, unfinished or finished, and answers 404 the second time', async () => {
      const [half, whole] = [await create('token:1'), await create('token:1')]
      expect((await patch(whole, 'token:1')).status).toBe(204)
      for (const url of [half, whole]) {
        expect([(await remove(url, 'token:1')).status, (await remove(url, 'token:1')).status]).toEqual([204, 404])
        expect(names().filter((name) => name.startsWith(idIn(url)))).toEqual([])
      }
      expect([...bucket.open.values()].map(({ key }) => key)).not.toContain(idIn(half))
    })

    it('creates only what canCreate allows, told the owner and the length, unknown when the client defers it', async () => {
      const seen: unknown[][] = []
      canCreate = (owner, uploadLength) => {
        seen.push([owner, uploadLength])
        return uploadLength !== undefined && uploadLength <= 5
      }
      const kept = names()
      const post = (headers: Record<string, string>, owner?: string) =>
        fetch(`${base}/files`, { method: 'POST', headers: as(owner, headers) })
      expect((await post({ 'Upload-Length': '6' }, 'token:1')).status).toBe(413)
      expect((await post({ 'Upload-Defer-Length': '1' })).status).toBe(413)
      expect(names()).toEqual(kept)
      expect((await post({ 'Upload-Length': '5' }, 'token:1')).status).toBe(201)
      expect(seen).toEqual([
        ['token:1', 6],
        [undefined, undefined],
        ['token:1', 5]
      ])
      canCreate = (() => 'yes') as any
      expect((await post({ 'Upload-Length': '5' })).status).toBe(413)
    })

    it('writes the owner itself: the one a client puts in the metadata is dropped', async () => {
      expect(await stored(await create('token:1', { owner: 'token:2', name: 'a.pdf' }))).toEqual({
        owner: 'token:1',
        name: 'a.pdf'
      })
      expect(await stored(await create(undefined, { owner: 'token:2', name: 'b.pdf' }))).toEqual({ name: 'b.pdf' })
    })

    it('leaves an upload created with no owner to whoever holds its id', async () => {
      const url = await create()
      expect((await patch(url, 'token:1')).status).toBe(204)
    })

    it("removes on request every upload of the owners named, finished or not, and leaves the others'", async () => {
      const [half, whole] = [await create('gone/token:1'), await create('gone/token:2')]
      expect((await patch(whole, 'gone/token:2')).status).toBe(204)
      const [other, nobody] = [await create('kept/token:1'), await create()]
      expect(await manager.removeOwned((owner) => owner.startsWith('gone/'))).toBe(2)
      const ids = [half, whole].map(idIn)
      expect(names().filter((name) => ids.some((id) => name.startsWith(id)))).toEqual([])
      expect([(await head(half, 'gone/token:1')).status, (await head(whole, 'gone/token:2')).status]).toEqual([404, 404])
      expect([(await head(other, 'kept/token:1')).status, (await head(nobody)).status]).toEqual([200, 200])
    })

    it('hands the validator the web Request tus built, and the id of the upload', async () => {
      const seen: [string | null, string][] = []
      manager.setValidator(async (req, id) => {
        seen.push([req.headers.get('upload-length'), id])
      })
      try {
        const url = await create('token:1')
        expect(seen).toEqual([['5', idIn(url)]])
      } finally {
        manager.setValidator(async () => {})
      }
    })

    it('tells the client nothing of an unexpected error, which goes to the log', async () => {
      const url = await create('token:1')
      const ask = async (error: unknown) => {
        manager.setValidator(async () => {
          throw error
        })
        const response = await fetch(url, { method: 'DELETE', headers: as('token:1') })
        return [response.status, await response.text()]
      }
      try {
        const lines = await logged(async () => {
          expect(await ask(new Error('secret'))).toEqual([500, 'Upload failed\n'])
          expect(await ask(Object.assign(new Error('secret'), { status_code: 403 }))).toEqual([403, 'Upload failed\n'])
          // A refusal with both is meant for the client.
          expect(await ask({ status_code: 403, body: 'No quota left\n' })).toEqual([403, 'No quota left\n'])
        })
        expect(lines).toEqual([['Transfer: request failed', 'secret']])
      } finally {
        manager.setValidator(async () => {})
      }
    })
  }
  describe('the owner of an upload, on the local disk', owners('local'))
  describe('the owner of an upload, on S3', owners('s3'))

  describe('several instances on one bucket', () => {
    it('answers from what the bucket holds, not from what this instance read before', async () => {
      const bucket = new FakeBucket()
      const [one, other] = [await serve(onS3(bucket)), await serve(onS3(bucket))]
      try {
        const created = await fetch(`${one.base}/files`, {
          method: 'POST',
          headers: { ...TUS, 'Upload-Defer-Length': '1' }
        })
        const id = created.headers.get('location')!.split('/').pop()
        const head = (base: string) => fetch(`${base}/files/${id}`, { method: 'HEAD', headers: TUS })
        expect((await head(other.base)).headers.get('upload-length')).toBeNull()
        const finished = await fetch(`${one.base}/files/${id}`, {
          method: 'PATCH',
          headers: { ...TUS, ...APPEND, 'Upload-Length': '5' },
          body: 'hello'
        })
        expect(finished.status).toBe(204)
        expect((await head(other.base)).headers.get('upload-length')).toBe('5')
        expect((await fetch(`${one.base}/files/${id}`, { method: 'DELETE', headers: TUS })).status).toBe(204)
        expect((await head(other.base)).status).toBe(404)
      } finally {
        await one.stop()
        await other.stop()
      }
    })
  })

  describe('a prefix on the keys of S3', () => {
    it('keeps an upload under the prefix, and leaves it out of the id everyone else sees', async () => {
      const bucket = new FakeBucket()
      const manager = onS3(bucket, { prefix: 'tus/' })
      const seen: string[] = []
      manager.onUploadCreate((upload) => void seen.push(upload.id))
      manager.onUploadFinish((upload) => void seen.push(upload.id))
      manager.onUploadTerminate((id) => void seen.push(id))
      const { base, stop } = await serve(manager)
      try {
        const created = await fetch(`${base}/files`, { method: 'POST', headers: { ...TUS, 'Upload-Length': '5' } })
        const url = created.headers.get('location')!
        const id = url.split('/').pop()!
        expect(url).toBe(`${base}/files/${id}`)
        expect(id).toMatch(/^[0-9a-f]{32}$/)
        expect((await fetch(url, { method: 'PATCH', headers: { ...TUS, ...APPEND }, body: 'hello' })).status).toBe(204)
        expect(bucket.keys()).toEqual([`tus/${id}`, `tus/${id}.info`])
        expect(await (await fetch(url)).text()).toBe('hello')
        expect(await manager.getServer().datastore.getUpload(id)).toMatchObject({ id, size: 5, offset: 5 })
        expect((await fetch(url, { method: 'DELETE', headers: TUS })).status).toBe(204)
        expect(bucket.keys()).toEqual([])
        expect(seen).toEqual([id, id, id])
      } finally {
        await stop()
      }
    })

    it('sweeps and removes under the prefix alone', async () => {
      const bucket = new FakeBucket()
      const at = new Date(Date.now() - 60_000)
      for (const prefix of ['tus/', 'app/', '']) {
        bucket.upload(prefix + idOf(`${prefix}finished`), { owner: 'gone/token:1', finished: true, at })
        bucket.upload(prefix + idOf(`${prefix}unfinished`), { owner: 'gone/token:1', at })
        bucket.upload(prefix + idOf(`${prefix}young`), { owner: 'gone/token:1' })
      }
      const manager = onS3(bucket, { prefix: 'tus/', expireAfterMs: 30_000, expireFinishedAfterMs: 30_000 })
      try {
        expect(await manager.cleanUpExpired()).toBe(2)
        expect(bucket.keys().filter((key) => key.startsWith('tus/'))).toEqual(
          ['.info', '.part'].map((end) => `tus/${idOf('tus/young')}${end}`)
        )
        expect(await manager.removeOwned(() => true)).toBe(1)
        expect(bucket.keys()).toHaveLength(12)
        expect(bucket.keys().some((key) => key.startsWith('tus/'))).toBe(false)
      } finally {
        manager.close()
      }
    })
  })

  describe('the expiry of uploads', () => {
    /** A store of its own: the uploads written before any sweep starts, so none is caught half written. */
    const prepared = async () => {
      const own = mkdtempSync(join(tmpdir(), 'volcanic-transfer-expiry-'))
      const ready = local({ local: { directory: own }, expireAfterMs: 0 }).getServer().datastore
      const upload = (id: string) => new Upload({ id, size: 5, offset: 0, creation_date: new Date().toISOString() })
      await ready.create(upload(unfinished))
      await ready.create(upload(finished))
      await ready.write(Readable.from([Buffer.from('hello')]), finished, 0)
      return own
    }
    const [finished, unfinished] = [idOf('finished'), idOf('unfinished')]
    const until = async (done: () => Promise<boolean>) => {
      const deadline = Date.now() + 2000
      while (!(await done()) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25))
      return done()
    }

    it('sweeps on its own the unfinished uploads past their time, and keeps the finished ones', async () => {
      const own = await prepared()
      const manager = local({ local: { directory: own }, expireAfterMs: 50 })
      const store = manager.getServer().datastore
      try {
        expect(
          await until(() =>
            store.getUpload(unfinished).then(
              () => false,
              () => true
            )
          )
        ).toBe(true)
        expect((await store.getUpload(finished)).offset).toBe(5)
      } finally {
        manager.close()
        rmSync(own, { recursive: true, force: true })
      }
    })

    it('sweeps the finished uploads idle past expireFinishedAfterMs, apart from the unfinished ones', async () => {
      const own = await prepared()
      const manager = local({ local: { directory: own }, expireAfterMs: 0, expireFinishedAfterMs: 50 })
      const store = manager.getServer().datastore
      try {
        expect(
          await until(() =>
            store.getUpload(finished).then(
              () => false,
              () => true
            )
          )
        ).toBe(true)
        expect((await store.getUpload(unfinished)).offset).toBe(0)
      } finally {
        manager.close()
        rmSync(own, { recursive: true, force: true })
      }
    })

    it('on S3, deletes a finished upload past its time with its .info, and nothing that tus did not write', async () => {
      const bucket = new FakeBucket()
      const at = new Date(Date.now() - 60_000)
      bucket.upload(finished, { finished: true, at })
      bucket.upload(idOf('young'), { finished: true })
      bucket.upload(unfinished, { at })
      bucket.put('report.pdf', { at })
      const gone = [finished, `${finished}.info`]
      const kept = bucket.keys().filter((key) => !gone.includes(key))
      const manager = onS3(bucket, { expireAfterMs: 0, expireFinishedAfterMs: 30_000 })
      try {
        expect(await manager.cleanUpExpired()).toBe(1)
        expect(bucket.keys()).toEqual(kept)
        expect(bucket.open.size).toBe(1)
      } finally {
        manager.close()
      }
    })

    it('on S3, deletes an unfinished upload past its time, its multipart upload aborted, and none that tus did not open', async () => {
      const bucket = new FakeBucket()
      const at = new Date(Date.now() - 60_000)
      bucket.upload(finished, { finished: true, at })
      bucket.upload(idOf('young'))
      bucket.upload(unfinished, { at })
      // What another service has in the bucket: a long multipart upload, and a pair shaped as an upload.
      bucket.start('backup.tar', at)
      bucket.start(idOf('a multipart upload of nobody'), at)
      bucket.put('movie.info', { body: 'not tus', at })
      const gone = [`${unfinished}.info`, `${unfinished}.part`]
      const kept = bucket.keys().filter((key) => !gone.includes(key))
      const manager = onS3(bucket, { expireAfterMs: 30_000 })
      try {
        expect(await manager.cleanUpExpired()).toBe(1)
        expect(bucket.keys()).toEqual(kept)
        expect([...bucket.open.values()].map(({ key }) => key)).toEqual([
          idOf('young'),
          'backup.tar',
          idOf('a multipart upload of nobody')
        ])
      } finally {
        manager.close()
      }
    })

    it('on S3, keeps the .info of an upload it could not abort, so the next sweep finds it again', async () => {
      const bucket = new FakeBucket()
      bucket.upload(unfinished, { at: new Date(Date.now() - 60_000) })
      const manager = onS3(bucket, { expireAfterMs: 30_000 })
      try {
        bucket.failing.abortMultipartUpload = s3Error('SlowDown')
        await expect(manager.cleanUpExpired()).rejects.toThrow('SlowDown')
        expect(await manager.cleanUpExpired()).toBe(1)
        expect([bucket.keys(), bucket.open.size]).toEqual([[], 0])
      } finally {
        manager.close()
      }
    })

    it("on S3, removes on request every upload of the owners named, its multipart upload aborted, and leaves the others'", async () => {
      const bucket = new FakeBucket()
      bucket.upload(finished, { owner: 'gone/token:1', finished: true })
      bucket.upload(unfinished, { owner: 'gone/token:2' })
      const kept = new FakeBucket()
      for (const to of [bucket, kept]) {
        to.upload(idOf('other'), { owner: 'kept/token:1' })
        to.upload(idOf('nobody'))
        to.put('report.pdf')
        to.put('movie.info', { body: 'not tus' })
      }
      const manager = onS3(bucket, { expireAfterMs: 0 })
      try {
        expect(await manager.removeOwned((owner) => owner.startsWith('gone/'))).toBe(2)
        expect(bucket.keys()).toEqual(kept.keys())
        expect([...bucket.open.values()].map(({ key }) => key)).toEqual([idOf('other'), idOf('nobody')])
      } finally {
        manager.close()
      }
    })

    it('on S3, reads the uploads of a bucket once each and several at a time, looking for an owner', async () => {
      const bucket = new FakeBucket()
      for (let i = 0; i < 40; i++) bucket.upload(idOf(`upload ${i}`), { owner: i % 2 ? 'gone/token:1' : 'kept/token:1' })
      const manager = onS3(bucket, { expireAfterMs: 0 })
      try {
        expect(await manager.removeOwned((owner) => owner.startsWith('gone/'))).toBe(20)
        expect(new Set(bucket.reads).size).toBe(40)
        expect(bucket.reads).toHaveLength(40)
        expect(bucket.mostReadsAtOnce).toBe(16)
      } finally {
        manager.close()
      }
    })

    it('expires the unfinished after 24 hours and keeps the finished unless told otherwise, and 0 keeps them', () => {
      const store = (over: any = {}) => local(over).getServer().datastore as any
      expect([store().getExpiration(), store().finishedExpiration]).toEqual([24 * 60 * 60 * 1000, 0])
      expect(store({ expireAfterMs: 0, expireFinishedAfterMs: 60_000 })).toMatchObject({
        expirationPeriodInMilliseconds: 0,
        finishedExpiration: 60_000
      })
    })

    it('refuses an expiry that is not a whole number of milliseconds, 0 or more', () => {
      for (const name of ['expireAfterMs', 'expireFinishedAfterMs']) {
        for (const value of [-1, 1.5, Number.NaN, '60000']) {
          expect(() => local({ [name]: value })).toThrow(new RegExp(`${name} must be a whole number`))
        }
      }
    })
  })

  describe('on a real S3', function () {
    // Only with `TRANSFER_S3_URL`, e.g. http://user:password@127.0.0.1:9000 of a MinIO: the stores'
    // calls to S3 are what a fake client cannot vouch for. Each run takes a bucket of its own.
    const target = process.env.TRANSFER_S3_URL ? new URL(process.env.TRANSFER_S3_URL) : undefined
    const bucket = `transfer-test-${Date.now()}`
    let client: S3Client
    let manager: TransferManager
    let base: string
    let stop: () => Promise<void>

    before(async function () {
      if (!target) return this.skip()
      const credentials = {
        accessKeyId: decodeURIComponent(target.username),
        secretAccessKey: decodeURIComponent(target.password)
      }
      client = new S3Client({ endpoint: target.origin, region: 'us-east-1', forcePathStyle: true, credentials })
      await client.createBucket({ Bucket: bucket })
      manager = new TransferManager({
        driver: 's3',
        path: '/files',
        maxSize: 0,
        s3: {
          bucket,
          endPoint: target.hostname,
          port: Number(target.port),
          useSSL: target.protocol === 'https:',
          ...{ accessKey: credentials.accessKeyId, secretKey: credentials.secretAccessKey }
        },
        expireAfterMs: 1000,
        expireFinishedAfterMs: 1000
      })
      // Swept by hand below, when the test says.
      manager.close()
      ;({ base, stop } = await serve(manager))
    })
    after(async () => {
      if (!target) return
      await stop()
      const left = (await client.listObjectsV2({ Bucket: bucket })).Contents ?? []
      if (left.length)
        await client.deleteObjects({ Bucket: bucket, Delete: { Objects: left.map(({ Key }) => ({ Key })) } })
      for (const open of (await client.listMultipartUploads({ Bucket: bucket })).Uploads ?? []) {
        await client.abortMultipartUpload({ Bucket: bucket, Key: open.Key, UploadId: open.UploadId })
      }
      await client.deleteBucket({ Bucket: bucket })
    })

    const tus = { 'Tus-Resumable': '1.0.0' }
    /** An upload of `size` bytes with `sent` of them written: its id. */
    const upload = async (size: number, sent: string) => {
      const created = await fetch(`${base}/files`, {
        method: 'POST',
        headers: { ...tus, 'Upload-Length': String(size) }
      })
      expect(created.status).toBe(201)
      const url = created.headers.get('location')!
      const patched = await fetch(url, {
        method: 'PATCH',
        headers: { ...tus, 'Upload-Offset': '0', 'Content-Type': 'application/offset+octet-stream' },
        body: sent
      })
      expect(patched.status).toBe(204)
      return url.split('/').pop()!
    }
    const keys = async () =>
      ((await client.listObjectsV2({ Bucket: bucket })).Contents ?? []).map(({ Key }) => Key!).sort()

    it('removes a finished upload, whose multipart upload S3 has long completed', async () => {
      const id = await upload(5, 'hello')
      expect(await keys()).toEqual([id, `${id}.info`].sort())
      expect((await fetch(`${base}/files/${id}`, { method: 'DELETE', headers: tus })).status).toBe(204)
      expect(await keys()).toEqual([])
    })

    it('sweeps the finished and the unfinished uploads past their time, and nothing tus did not write', async () => {
      await client.putObject({ Bucket: bucket, Key: 'report.pdf', Body: 'not an upload' })
      const finished = await upload(5, 'hello')
      const unfinished = await upload(10, 'hello')
      expect(await keys()).toEqual(
        [finished, `${finished}.info`, `${unfinished}.info`, `${unfinished}.part`, 'report.pdf'].sort()
      )
      await new Promise((resolve) => setTimeout(resolve, 1100))
      expect(await manager.cleanUpExpired()).toBe(2)
      expect(await keys()).toEqual(['report.pdf'])
      expect((await client.listMultipartUploads({ Bucket: bucket })).Uploads ?? []).toEqual([])
    })

    it("removes on request the finished and unfinished uploads of the owners named, and leaves the others'", async () => {
      const owned = (owner: string) => async () => {
        const created = await fetch(`${base}/files`, { method: 'POST', headers: { ...tus, 'Upload-Length': '10', 'x-owner': owner } })
        return created.headers.get('location')!.split('/').pop()!
      }
      const send = (id: string, owner: string, body: string, offset = 0) =>
        fetch(`${base}/files/${id}`, {
          method: 'PATCH',
          headers: { ...tus, 'x-owner': owner, 'Upload-Offset': String(offset), 'Content-Type': 'application/offset+octet-stream' },
          body
        })
      const [finished, unfinished, other] = [await owned('gone/token:1')(), await owned('gone/token:2')(), await owned('kept/token:1')()]
      expect((await send(finished, 'gone/token:1', 'helloworld')).status).toBe(204)
      expect((await send(unfinished, 'gone/token:2', 'hello')).status).toBe(204)
      expect(await manager.removeOwned((owner) => owner.startsWith('gone/'))).toBe(2)
      // `report.pdf`, which the test above put and tus did not write, stays too.
      expect(await keys()).toEqual([`${other}.info`, 'report.pdf'].sort())
      const open = ((await client.listMultipartUploads({ Bucket: bucket })).Uploads ?? []).map(({ Key }) => Key)
      expect(open).toEqual([other])
      await manager.removeOwned(() => true)
    })
  })

  describe('the contract with @volcanicminds/backend', () => {
    // `TransferManagement` in the backend's types/global.d.ts. The two packages do not depend on
    // each other; volcanic-backend-sample type-checks the assignment where both are installed.
    const CONTRACT = [
      'isImplemented',
      'getPath',
      'getServer',
      'onUploadCreate',
      'onUploadFinish',
      'onUploadTerminate',
      'handle',
      'isValid',
      'removeOwned'
    ]
    const anonymous = { headers: {}, method: 'POST', url: '/files' }

    it('has every method the backend calls', () => {
      const manager: any = local()
      for (const name of CONTRACT) expect(typeof manager[name]).toBe('function')
    })

    it('answers getPath with the configured path', () => {
      expect(local({ path: '/uploads' }).getPath()).toBe('/uploads')
    })

    it('vouches for no anonymous request until the application says how', async () => {
      await expect(local().isValid(anonymous)).resolves.toBe(false)
    })

    it('asks the anonymous-access check, with the request', async () => {
      const manager = local()
      const seen: any[] = []
      manager.setAnonymousAccess(async (req) => {
        seen.push(req)
        return req.headers['x-upload-signature'] === 'signed'
      })
      await expect(manager.isValid(anonymous)).resolves.toBe(false)
      await expect(manager.isValid({ ...anonymous, headers: { 'x-upload-signature': 'signed' } })).resolves.toBe(true)
      expect(seen).toHaveLength(2)
    })

    it('reads only a literal true as a yes', async () => {
      const manager = local()
      manager.setAnonymousAccess((() => 'yes') as any)
      await expect(manager.isValid(anonymous)).resolves.toBe(false)
    })

    it('lets a failing check throw, so the request is not served', async () => {
      const manager = local()
      manager.setAnonymousAccess(() => {
        throw new Error('signature store unreachable')
      })
      await expect(manager.isValid(anonymous)).rejects.toThrow('signature store unreachable')
    })
  })

  describe('the hooks a consumer registers', () => {
    const req = { url: '/files' } as any
    const res = { statusCode: 200 } as any
    const upload = { id: 'abc', size: 10 } as any

    it('logs a hook that fails, thrown or rejected, and keeps it from the process and from tus', async () => {
      const failures: [string, () => void | Promise<void>][] = [
        [
          'thrown',
          () => {
            throw new Error('thrown')
          }
        ],
        ['rejected', async () => Promise.reject(new Error('rejected'))]
      ]
      const escaped: unknown[] = []
      const escape = (error: unknown) => void escaped.push(error)
      // Mocha fails the run on an unhandled rejection by itself: its listeners step aside, to see it here.
      const listeners = process.listeners('unhandledRejection')
      process.removeAllListeners('unhandledRejection').on('unhandledRejection', escape)
      try {
        for (const [name, hook] of failures) {
          const manager = local()
          manager.onUploadCreate(hook)
          manager.onUploadFinish(hook)
          manager.onUploadTerminate(hook)
          const { base, stop } = await serve(manager)
          try {
            const lines = await logged(async () => {
              const headers = { ...TUS, 'Upload-Length': '5' }
              const created = await fetch(`${base}/files`, { method: 'POST', headers })
              expect(created.status).toBe(201)
              const url = created.headers.get('location')!
              const patched = await fetch(url, { method: 'PATCH', headers: { ...TUS, ...APPEND }, body: 'hello' })
              expect(patched.status).toBe(204)
              expect((await fetch(url, { method: 'DELETE', headers: TUS })).status).toBe(204)
              await new Promise((resolve) => setImmediate(resolve))
            })
            expect(lines).toEqual(Array(3).fill(['Transfer: upload hook failed', name]))
          } finally {
            await stop()
          }
        }
        expect(escaped).toEqual([])
      } finally {
        process.removeListener('unhandledRejection', escape)
        for (const listener of listeners) process.on('unhandledRejection', listener)
      }
    })

    it("writes a failure to the console when the host's logger takes none", async () => {
      const manager = local()
      manager.onUploadFinish(async () => {
        throw new Error('archive move failed')
      })
      const [{ error }, host] = [console, globalThis as any]
      const { isLoggingEnabled } = host
      const lines: any[][] = []
      host.isLoggingEnabled = undefined
      console.error = (...args: any[]) => void lines.push(args)
      try {
        ;(manager.getServer() as any).emit(EVENTS.POST_FINISH, req, res, upload)
        await new Promise((resolve) => setImmediate(resolve))
      } finally {
        console.error = error
        host.isLoggingEnabled = isLoggingEnabled
      }
      expect(lines).toEqual([['Transfer: upload hook failed:', new Error('archive move failed')]])
    })

    it('hands an upload and its request to the finish hook', () => {
      const manager = local()
      const seen: any[] = []
      manager.onUploadFinish((u, r, s) => void seen.push([u, r, s]))
      // tus emits POST_FINISH as (req, res, upload).
      ;(manager.getServer() as any).emit(EVENTS.POST_FINISH, req, res, upload)
      expect(seen).toEqual([[upload, req, res]])
    })

    it('hands the id to the terminate hook, which is all tus reports', () => {
      const manager = local()
      const seen: any[] = []
      manager.onUploadTerminate((id, r, s) => seen.push([id, r, s]))
      // tus emits POST_TERMINATE as (req, res, id).
      ;(manager.getServer() as any).emit(EVENTS.POST_TERMINATE, req, res, 'abc')
      expect(seen).toEqual([['abc', req, res]])
    })

    it('hands the upload to the create hook', () => {
      // tus 2.x emits POST_CREATE as (req, upload, url): three arguments, and the second is the
      // upload, not the response. A consumer that records an upload from this hook is recording
      // whatever the second argument is, so the order is the whole contract.
      const manager = local()
      const seen: any[] = []
      manager.onUploadCreate((u, r) => seen.push([u, r]))
      ;(manager.getServer() as any).emit(EVENTS.POST_CREATE, req, upload, 'https://host/files/abc')
      expect(seen).toEqual([[upload, req]])
    })

    it('hands every hook the web Request tus built, and finish and terminate the web Response', async () => {
      const manager = local()
      const seen: unknown[][] = []
      manager.onUploadCreate((u, r, s) => seen.push(['create', u.size, r.headers.get('upload-length'), s?.status]))
      manager.onUploadFinish((u, r, s) => seen.push(['finish', u.offset, r.headers.get('upload-offset'), s?.status]))
      manager.onUploadTerminate((id, r, s) => seen.push(['terminate', typeof id, r.method, s?.status]))
      const http = createServer((req, res) => void manager.handle(req, res))
      await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
      try {
        const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`
        const tus = { 'Tus-Resumable': '1.0.0' }
        const url = (
          await fetch(`${base}/files`, { method: 'POST', headers: { ...tus, 'Upload-Length': '5' } })
        ).headers.get('location')!
        await fetch(url, {
          method: 'PATCH',
          headers: { ...tus, 'Upload-Offset': '0', 'Content-Type': 'application/offset+octet-stream' },
          body: 'hello'
        })
        await fetch(url, { method: 'DELETE', headers: tus })
        expect(seen).toEqual([
          ['create', 5, '5', undefined],
          ['finish', 5, '0', 204],
          ['terminate', 'string', 'DELETE', 204]
        ])
      } finally {
        await new Promise((resolve) => http.close(resolve))
        manager.close()
      }
    })
  })
})
