/* eslint-disable @typescript-eslint/no-explicit-any */
import { createServer } from 'http'
import type { IncomingMessage } from 'http'
import type { AddressInfo } from 'net'
import { Readable } from 'stream'

/** An error as the AWS SDK throws it: S3's code in `name` and `Code`, and none in `code`. */
export const s3Error = (name: string) =>
  Object.assign(new Error(name), { name, Code: name, $fault: 'client', $metadata: {} })

type Stored = { body: string; metadata: Record<string, string>; contentType?: string; at: Date }

/**
 * A bucket in memory behind the S3 calls the package makes: listed three keys at a time, and
 * answering for a missing object, and for a multipart upload completed or aborted, as S3 does.
 */
export class FakeBucket {
  /** Whether the bucket itself was created. */
  exists = true
  readonly objects = new Map<string, Stored>()
  /** The multipart uploads open, by their id. */
  readonly open = new Map<string, { key: string; at: Date; parts: { PartNumber: number; ETag: string; body: string }[] }>()
  /** The keys read, in order, and the most reads there were at once. */
  readonly reads: string[] = []
  mostReadsAtOnce = 0
  /** The keys of each DeleteObjects request, in order. */
  readonly deletions: string[][] = []
  /** Thrown by the next call of that name, once. */
  readonly failing: Record<string, Error> = {}
  /** Thrown by every call of that name. */
  readonly broken: Record<string, Error> = {}
  /** The keys DeleteObjects refuses, each with the code it gives. */
  readonly refused = new Map<string, string>()
  private reading = 0
  private opened = 0

  keys = () => [...this.objects.keys()].sort()

  put(key: string, { body = '', metadata = {}, contentType, at = new Date() }: Partial<Stored> = {}) {
    this.objects.set(key, { body, metadata, contentType, at })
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
    const error = this.broken[call] ?? this.failing[call]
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
    headBucket: async () => {
      this.fail('headBucket')
      if (!this.exists) throw s3Error('NotFound')
      return {}
    },
    createBucket: async () => {
      this.fail('createBucket')
      this.exists = true
      return {}
    },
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
    headObject: async ({ Key }: any) => {
      this.fail('headObject')
      const { body, metadata, contentType, at } = this.object(Key, 'NotFound')
      return { ContentLength: body.length, ContentType: contentType, LastModified: at, Metadata: metadata }
    },
    putObject: async ({ Key, Body, Metadata, ContentType }: any) => {
      this.fail('putObject')
      this.put(Key, { body: await FakeBucket.text(Body), metadata: Metadata, contentType: ContentType })
      return {}
    },
    deleteObject: async ({ Key }: any) => void this.objects.delete(Key),
    deleteObjects: async ({ Delete }: any) => {
      const keys: string[] = Delete.Objects.map(({ Key }: any) => Key)
      this.deletions.push(keys)
      this.fail('deleteObjects')
      for (const key of keys) if (!this.refused.has(key)) this.objects.delete(key)
      const left = keys.filter((key) => this.refused.has(key))
      return left.length ? { Errors: left.map((Key) => ({ Key, Code: this.refused.get(Key) })) } : {}
    },
    createMultipartUpload: async ({ Key }: any) => ({ Key, UploadId: this.start(Key) }),
    uploadPart: async ({ UploadId, PartNumber, Body }: any) => {
      this.fail('uploadPart')
      const part = { PartNumber, ETag: `etag-${PartNumber}`, body: await FakeBucket.text(Body) }
      this.multipart(UploadId).parts.push(part)
      return { ETag: part.ETag }
    },
    listParts: async ({ UploadId }: any) => ({
      Parts: this.multipart(UploadId).parts.map(({ PartNumber, ETag, body }) => ({ PartNumber, ETag, Size: body.length }))
    }),
    completeMultipartUpload: async ({ Key, UploadId }: any) => {
      this.fail('completeMultipartUpload')
      const parts = [...this.multipart(UploadId).parts].sort((a, b) => a.PartNumber - b.PartNumber)
      this.put(Key, { body: parts.map(({ body }) => body).join('') })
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

/** A request the bucket got over HTTP: the S3 call it is, and what was on the wire. */
export interface BucketRequest {
  call: string
  bucket: string
  key: string
  query: URLSearchParams
  headers: IncomingMessage['headers']
  body: Buffer
}

/** The status S3 gives each code; 400 for any other. */
const STATUS: Record<string, number> = {
  NotFound: 404,
  NoSuchKey: 404,
  NoSuchUpload: 404,
  AccessDenied: 403,
  BucketAlreadyOwnedByYou: 409,
  BucketAlreadyExists: 409,
  SlowDown: 503
}

/** The call of S3 a request is, among those the package makes. */
function callOf(method: string, key: string, query: URLSearchParams): string {
  if (!key) return { HEAD: 'headBucket', PUT: 'createBucket', POST: 'deleteObjects' }[method] ?? 'unknown'
  if (query.has('uploads')) return 'createMultipartUpload'
  if (query.has('uploadId')) {
    const calls = { PUT: 'uploadPart', POST: 'completeMultipartUpload', DELETE: 'abortMultipartUpload', GET: 'listParts' }
    return calls[method as keyof typeof calls]
  }
  return { HEAD: 'headObject', PUT: 'putObject', GET: 'getObject', DELETE: 'deleteObject' }[method] ?? 'unknown'
}

/**
 * Serves `bucket` on the loopback as S3 does, at `/<any bucket name>/<key>`: for what only the wire
 * shows. `before` holds an answer back until it resolves.
 */
export async function serveBucket(bucket: FakeBucket, before: (request: BucketRequest) => Promise<void> | void = () => {}) {
  const requests: BucketRequest[] = []
  const http = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://s3')
    const [, name, ...rest] = decodeURIComponent(url.pathname).split('/')
    const key = rest.join('/')
    const chunks: Buffer[] = []
    try {
      for await (const chunk of req) chunks.push(chunk)
    } catch {
      return // The client hung up.
    }
    const call = callOf(req.method!, key, url.searchParams)
    const request = { call, bucket: name, key, query: url.searchParams, headers: req.headers, body: Buffer.concat(chunks) }
    requests.push(request)
    await before(request)
    try {
      const meta = Object.entries(req.headers).filter(([header]) => header.startsWith('x-amz-meta-'))
      const answer: any = await (bucket.client as any)[call]({
        Key: key,
        UploadId: url.searchParams.get('uploadId'),
        PartNumber: Number(url.searchParams.get('partNumber')),
        Body: request.body.toString(),
        ContentType: req.headers['content-type'],
        Metadata: Object.fromEntries(meta.map(([header, value]) => [header.slice('x-amz-meta-'.length), value])),
        Delete: { Objects: [...request.body.toString().matchAll(/<Key>(.*?)<\/Key>/g)].map(([, Key]) => ({ Key })) }
      })
      const headers: Record<string, string | number> = { ETag: `"${answer?.ETag ?? 'etag'}"` }
      if (answer?.ContentLength !== undefined) headers['Content-Length'] = answer.ContentLength
      if (answer?.ContentType) headers['Content-Type'] = answer.ContentType
      if (answer?.LastModified) headers['Last-Modified'] = answer.LastModified.toUTCString()
      for (const [field, value] of Object.entries(answer?.Metadata ?? {})) headers[`x-amz-meta-${field}`] = String(value)
      res.writeHead(200, headers)
      if (answer?.Body) return void answer.Body.pipe(res)
      const errors = (answer?.Errors ?? []).map(
        ({ Key, Code }: any) => `<Error><Key>${Key}</Key><Code>${Code}</Code><Message>${Code}</Message></Error>`
      )
      const parts = (answer?.Parts ?? []).map(
        ({ PartNumber, Size }: any) => `<Part><PartNumber>${PartNumber}</PartNumber><Size>${Size}</Size></Part>`
      )
      const uploadId = answer?.UploadId ? `<UploadId>${answer.UploadId}</UploadId>` : ''
      const etag = call === 'completeMultipartUpload' ? '<ETag>"etag-whole"</ETag>' : ''
      res.end(req.method === 'HEAD' ? undefined : `<Result>${errors.join('')}${parts.join('')}${uploadId}${etag}</Result>`)
    } catch (error) {
      const { name: code } = error as Error
      res.writeHead(STATUS[code] ?? 400)
      res.end(req.method === 'HEAD' ? undefined : `<Error><Code>${code}</Code><Message>${code}</Message></Error>`)
    }
  })
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
  return {
    /** What a client is configured with to reach the bucket. */
    connection: {
      endPoint: '127.0.0.1',
      port: (http.address() as AddressInfo).port,
      useSSL: false,
      accessKey: 'key',
      secretKey: 'secret'
    },
    requests,
    /** The requests of that call, in order. */
    of: (call: string) => requests.filter((request) => request.call === call),
    async stop() {
      http.closeAllConnections()
      await new Promise((resolve) => http.close(resolve))
    }
  }
}
