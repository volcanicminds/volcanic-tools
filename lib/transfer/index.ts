import { AsyncLocalStorage } from 'node:async_hooks'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { Server, EVENTS, ERRORS, Upload } from '@tus/server'
import { FileStore } from '@tus/file-store'
import { S3Store } from '@tus/s3-store'
import * as log from '../util/logger.js'
import type { KvStore, Locker } from '@tus/server'
import type { MetadataValue } from '@tus/s3-store'
import type { IncomingMessage, ServerResponse } from 'http'

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
/** The metadata key an upload's owner is kept under: the manager writes it, a client cannot. */
const OWNER = 'owner'
/**
 * The ids `@tus/server` generates, 16 random bytes in hex. A store keeps its own files beside an
 * upload, `<id>.json` or `<id>.info` and `<id>.part`, and the application may keep others: a name
 * of any other shape is not an upload, whatever the store holds under it.
 */
const UPLOAD_ID = /^[0-9a-f]{32}$/
/** The keys one DeleteObjects request of S3 takes at most. */
const S3_DELETE_BATCH = 1000
/** The uploads a walk over a bucket reads or deletes at once. */
const S3_CONCURRENCY = 16
/** The refusal of a creation `canCreate` does not allow. */
const QUOTA_EXCEEDED = { status_code: 413, body: 'Upload quota exceeded\n' }

/** Writes a failure nobody awaits to the host's logger, or to the console when the host has none on. */
function report(message: string, error: unknown): void {
  if (global.isLoggingEnabled && global.log) log.error({ err: error }, message)
  else console.error(`${message}:`, error)
}

/** An error of a store that says the upload is not there (404) or no longer (410). */
const gone = (error: { status_code?: number }) => error?.status_code === 404 || error?.status_code === 410

/** An upload of a store, `undefined` when the store has none by that id. */
const findUpload = (store: { getUpload(id: string): Promise<Upload> }, id: string): Promise<Upload | undefined> =>
  store.getUpload(id).catch((error) => {
    if (gone(error)) return undefined
    throw error
  })

/** Whether `owns` names the owner of `upload`; an upload with no owner is nobody's. */
const ownedBy = (upload: Upload, owns: (owner: string) => boolean): boolean => {
  const owner = upload.metadata?.[OWNER]
  return owner != null && owns(owner)
}

/** `value`, refused unless it is a whole number, 0 or more. */
function wholeNumber(name: string, value: number, unit: 'bytes' | 'milliseconds'): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`TransferManager: ${name} must be a whole number of ${unit}, 0 or more`)
  }
  return value
}

/** Whether S3 says that what was asked for is not there; some S3 servers answer one name for another. */
const missingOnS3 = (error: { name?: string }) => ['NoSuchKey', 'NoSuchUpload', 'NotFound'].includes(error?.name ?? '')

/** Runs `work` on every item, a slice at a time, a failure stopping at its slice: how many answered `true`. */
async function countInSlices<T>(items: T[], work: (item: T) => Promise<boolean>): Promise<number> {
  let count = 0
  for (let i = 0; i < items.length; i += S3_CONCURRENCY) {
    const answers = await Promise.all(items.slice(i, i + S3_CONCURRENCY).map(work))
    count += answers.filter(Boolean).length
  }
  return count
}

/**
 * The file store, whose sweep tells the finished uploads from the unfinished ones. `@tus/file-store`
 * 2.0.0 judges an upload by the offset its configstore kept at creation, 0 for good, so it deletes
 * the finished ones too; the offset is the file's size, which `getUpload` reads. An unfinished
 * upload goes `getExpiration()` after its creation, a finished one `finishedExpiration` after its
 * last byte, the file's last write; 0 keeps them. A file that is not an upload is never deleted.
 */
class ExpiringFileStore extends FileStore {
  constructor(
    options: ConstructorParameters<typeof FileStore>[0],
    private readonly finishedExpiration: number
  ) {
    super(options)
  }

  /** Deletes an upload; 404 for a name that is not the id of one, before any file is touched. */
  async remove(id: string): Promise<void> {
    if (!UPLOAD_ID.test(id)) throw ERRORS.FILE_NOT_FOUND
    await this.getUpload(id)
    await super.remove(id)
  }

  deleteExpired(): Promise<number> {
    const now = Date.now()
    return this.removeWhere((upload) => this.expired(upload, now))
  }

  /** Deletes every upload whose owner `owns` names, finished or not: how many went. */
  removeOwned(owns: (owner: string) => boolean): Promise<number> {
    return this.removeWhere((upload) => ownedBy(upload, owns))
  }

  /** Deletes every upload `picked` says, one gone meanwhile counting as none: how many went. */
  private async removeWhere(picked: (upload: Upload) => boolean | Promise<boolean>): Promise<number> {
    if (!this.configstore.list) throw ERRORS.UNSUPPORTED_EXPIRATION_EXTENSION
    let deleted = 0
    for (const id of await this.configstore.list()) {
      const upload = await findUpload(this, id)
      if (!upload || !(await picked(upload))) continue
      await this.remove(id).then(
        () => deleted++,
        (error) => {
          if (!gone(error)) throw error
        }
      )
    }
    return deleted
  }

  private async expired(upload: Upload, now: number): Promise<boolean> {
    if (upload.size !== upload.offset) {
      const expiration = this.getExpiration()
      return expiration > 0 && !!upload.creation_date && now > new Date(upload.creation_date).getTime() + expiration
    }
    if (this.finishedExpiration <= 0) return false
    const written = await stat(join(this.directory, upload.id)).then(
      (file) => file.mtimeMs,
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined
        throw error
      }
    )
    return written !== undefined && now > written + this.finishedExpiration
  }
}

/**
 * What `S3Store` has read of its uploads, kept for one operation alone. Each operation reads an
 * upload's `.info` more than once, and asks S3 once; the next one asks again, since another
 * instance on the same bucket may have written the upload or deleted it.
 */
class OperationCache implements KvStore<MetadataValue> {
  private readonly operation = new AsyncLocalStorage<Map<string, MetadataValue>>()

  /** Runs `work` as one operation; outside of one nothing is kept. */
  during<T>(work: () => Promise<T>): Promise<T> {
    return this.operation.run(new Map(), work)
  }

  async get(key: string): Promise<MetadataValue | undefined> {
    return this.operation.getStore()?.get(key)
  }

  async set(key: string, value: MetadataValue): Promise<void> {
    this.operation.getStore()?.set(key, value)
  }

  async delete(key: string): Promise<void> {
    this.operation.getStore()?.delete(key)
  }
}

/**
 * The S3 store, over the part of a bucket under `prefix`: an upload is known by its id alone to
 * everyone outside, and its keys carry the prefix. An upload is what has a `.info` under the id of
 * one, written at its creation; nothing else in the bucket is ever deleted, a multipart upload
 * another service has open included.
 *
 * An unfinished upload goes `getExpiration()` after its `.info` was written, a finished one
 * `finishedExpiration` after its object was; 0 keeps them.
 */
class ExpiringS3Store extends S3Store {
  private readonly reads: OperationCache

  constructor(
    options: ConstructorParameters<typeof S3Store>[0],
    private readonly finishedExpiration: number,
    private readonly prefix: string
  ) {
    const reads = new OperationCache()
    super({ ...options, cache: reads })
    this.reads = reads
  }

  private key(id: string): string {
    return this.prefix + id
  }

  async create(upload: Upload): Promise<Upload> {
    const stored = new Upload({ ...upload, id: this.key(upload.id) })
    const { creation_date, storage } = await this.reads.during(() => super.create(stored))
    return Object.assign(upload, { creation_date, storage })
  }

  read(id: string): ReturnType<S3Store['read']> {
    return super.read(this.key(id))
  }

  write(...[source, id, offset]: Parameters<S3Store['write']>): Promise<number> {
    return this.reads.during(() => super.write(source, this.key(id), offset))
  }

  async getUpload(id: string): Promise<Upload> {
    return new Upload({ ...(await this.reads.during(() => super.getUpload(this.key(id)))), id })
  }

  declareUploadLength(id: string, length: number): Promise<void> {
    return this.reads.during(() => super.declareUploadLength(this.key(id), length))
  }

  /** Deletes an upload, finished or not; 404 for a name that is not the id of one, before any key is touched. */
  async remove(id: string): Promise<void> {
    const info = UPLOAD_ID.test(id) ? await this.infoOf(id) : undefined
    if (!info) throw ERRORS.FILE_NOT_FOUND
    await this.discard(id, info)
  }

  async deleteExpired(): Promise<number> {
    const expiration = this.getExpiration()
    if (expiration <= 0 && this.finishedExpiration <= 0) return 0
    const uploads = await this.uploads()
    const now = Date.now()
    const past = (at: number, period: number) => period > 0 && now > at + period

    const unfinished = uploads.filter(({ created, finished }) => finished === undefined && past(created, expiration))
    const deleted = await this.discardWhere(unfinished, () => true)

    // Two keys each and no multipart upload left to abort: deleted in batches, with no `.info` read.
    const finished = uploads.filter((upload) => upload.finished !== undefined && past(upload.finished, this.finishedExpiration))
    await this.deleteKeys(finished.flatMap(({ id }) => [this.key(id), this.infoKey(this.key(id))]))
    return deleted + finished.length
  }

  /** Deletes every upload whose owner `owns` names, finished or not: how many went. The owner is in the `.info`. */
  async removeOwned(owns: (owner: string) => boolean): Promise<number> {
    return this.discardWhere(await this.uploads(), (info) => ownedBy(info.file, owns))
  }

  /** Reads the `.info` of each upload and deletes those `picked` says, one gone meanwhile counting as none. */
  private discardWhere(uploads: { id: string }[], picked: (info: MetadataValue) => boolean): Promise<number> {
    return countInSlices(uploads, async ({ id }) => {
      const info = await this.infoOf(id)
      if (!info || !picked(info)) return false
      await this.discard(id, info)
      return true
    })
  }

  /** What the `.info` of an upload says, `undefined` when there is none; any other failure to read it throws. */
  private infoOf(id: string): Promise<MetadataValue | undefined> {
    return this.getMetadata(this.key(id)).catch((error) => {
      if (missingOnS3(error)) return undefined
      throw error
    })
  }

  /**
   * Deletes all an upload has in the bucket: the multipart upload S3 keeps open for an unfinished
   * one, its object or its part, and its `.info`. The abort comes first, so that if it fails the
   * `.info`, which holds the multipart upload's id, is still there for the next attempt.
   */
  private async discard(id: string, info: MetadataValue): Promise<void> {
    const key = this.key(id)
    if (info['upload-id']) {
      // S3 has none by that id once the upload is finished.
      await this.client
        .abortMultipartUpload({ Bucket: this.bucket, Key: key, UploadId: info['upload-id'] })
        .catch((error) => {
          if (!missingOnS3(error)) throw error
        })
    }
    await this.deleteKeys([key, this.infoKey(key), this.partKey(key, true)])
  }

  /** The uploads under the prefix: when the `.info` of each was written, and the object of a finished one. */
  private async uploads(): Promise<{ id: string; created: number; finished?: number }[]> {
    const written = new Map<string, number>()
    let token: string | undefined
    do {
      const page = await this.client.listObjectsV2({
        Bucket: this.bucket,
        Prefix: this.prefix || undefined,
        ContinuationToken: token
      })
      for (const { Key, LastModified } of page.Contents ?? []) {
        if (Key && LastModified) written.set(Key.slice(this.prefix.length), LastModified.getTime())
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined
    } while (token)
    const info = this.infoKey('')
    return [...written].flatMap(([name, created]) => {
      const id = name.endsWith(info) ? name.slice(0, -info.length) : ''
      return UPLOAD_ID.test(id) ? [{ id, created, finished: written.get(id) }] : []
    })
  }

  private async deleteKeys(keys: string[]): Promise<void> {
    for (let i = 0; i < keys.length; i += S3_DELETE_BATCH) {
      const batch = keys.slice(i, i + S3_DELETE_BATCH).map((Key) => ({ Key }))
      await this.client.deleteObjects({ Bucket: this.bucket, Delete: { Objects: batch } })
    }
  }
}

export interface TransferConfig {
  driver: 'local' | 's3'
  /** The bytes an upload can have at most; `0` for no limit, which has to be said. */
  maxSize: number
  path: string // URL Path prefix (e.g. /files)
  /**
   * Asked before an upload is created, with the owner `handle` serves the request as: anything but
   * `true` refuses it with 413. The place for a quota, on the uploads open or on the bytes stored,
   * which the application counts. `uploadLength` is `undefined` when the client defers the length:
   * up to `maxSize` bytes may follow.
   */
  canCreate?: (owner: string | undefined, uploadLength: number | undefined) => boolean | Promise<boolean>
  /**
   * What keeps two requests off the same upload at once. Default: a lock in the memory of this
   * process. Several instances on one store need a locker they share, or a balancer that sends
   * every request for an upload to the same instance.
   */
  locker?: Locker
  /**
   * Milliseconds after its creation after which an unfinished upload is deleted. Default 24 hours;
   * `0` keeps them forever.
   */
  expireAfterMs?: number
  /**
   * Milliseconds after its last byte after which a finished upload is deleted. Default `0`: kept,
   * what becomes of it is the application's. For an application that moves every upload elsewhere
   * once finished, the ones it never came for. Both expiries are swept on the shorter of the two,
   * at most hourly.
   */
  expireFinishedAfterMs?: number

  // Local Config
  local?: {
    directory: string
  }

  // S3/Minio Config
  s3?: {
    bucket: string
    /** Put as it is before the key of everything the uploads keep in the bucket, e.g. `uploads/`. Default none. */
    prefix?: string
    endPoint: string
    port?: number
    useSSL?: boolean // Default true: `false` sends the uploads and the signed requests in the clear
    accessKey: string
    secretKey: string
    region?: string
    partSize?: number // Minimum 5MB for S3
  }
}

/**
 * A hook on an upload's event: the upload, only its id on terminate, the web `Request` tus built
 * from the Node one and, except on create, the web `Response` it answers with. tus does not wait for
 * a hook: one that throws or rejects is logged, and the upload stands.
 */
export type TransferEventCallback<T extends Upload | string = Upload> = (
  uploadOrId: T,
  req: Request,
  res?: Response
) => void | Promise<void>
/**
 * A gate tus runs on every request it handles: the web `Request` `@tus/server` builds from the Node
 * one, and the upload's id (a fresh one on a creation). Throwing refuses the request: with an
 * object that has a `status_code` and a `body` the client gets both, with any other error a fixed
 * text.
 */
export type TransferValidator = (req: Request, uploadId: string) => Promise<void>
/** What `isValid` hands the check: the fields a Fastify request and a Node request share. */
export type TransferRequest = Pick<IncomingMessage, 'headers' | 'method' | 'url'>
export type AnonymousTransferCheck = (req: TransferRequest) => boolean | Promise<boolean>

export class TransferManager {
  private server: Server
  private config: TransferConfig
  private validator: TransferValidator | null = null
  private anonymousAccess: AnonymousTransferCheck | null = null
  /** The owner `handle` serves the request as; tus calls the hooks inside it, with no way to pass it. */
  private readonly owners = new AsyncLocalStorage<string | undefined>()
  private readonly sweep: NodeJS.Timeout | null = null

  constructor(config: TransferConfig) {
    const maxSize = wholeNumber('maxSize', config.maxSize, 'bytes')
    const expireAfterMs = wholeNumber('expireAfterMs', config.expireAfterMs ?? DAY, 'milliseconds')
    const expireFinishedAfterMs = wholeNumber('expireFinishedAfterMs', config.expireFinishedAfterMs ?? 0, 'milliseconds')
    this.config = { ...config, expireAfterMs, expireFinishedAfterMs }
    const store = this.createStore()

    this.server = new Server({
      path: config.path,
      datastore: store,
      maxSize,
      locker: config.locker,
      respectForwardedHeaders: true,
      // The owner is the request's, never the client's: one it sent under the key is dropped.
      onUploadCreate: async (_req, upload) => {
        const metadata = { ...upload.metadata }
        delete metadata[OWNER]
        const owner = this.owners.getStore()
        if (config.canCreate && (await config.canCreate(owner, upload.size)) !== true) throw QUOTA_EXCEEDED
        return { metadata: owner === undefined ? metadata : { ...metadata, [OWNER]: owner } }
      },
      onIncomingRequest: async (req, id) => {
        if (!UPLOAD_ID.test(id)) throw ERRORS.FILE_NOT_FOUND
        // The one request with no upload to look up: its id is fresh.
        if (req.method !== 'POST') await this.checkOwner(id)
        if (this.validator) await this.validator(req, id)
      },
      // tus puts the message of an error with no `body` in the response: a path of the disk, what S3 said.
      onResponseError: async (_req, error) => {
        const { status_code, body } = error as Partial<typeof QUOTA_EXCEEDED>
        if (status_code && body) return undefined
        if (!status_code) report('Transfer: request failed', error)
        return { status_code: status_code ?? ERRORS.UNKNOWN_ERROR.status_code, body: 'Upload failed\n' }
      }
    })

    const periods = [expireAfterMs, expireFinishedAfterMs].filter((ms) => ms > 0)
    if (periods.length > 0) {
      this.sweep = setInterval(
        () => {
          this.cleanUpExpired().catch((error) => report('Transfer: expired uploads not swept', error))
        },
        Math.min(...periods, HOUR)
      )
      this.sweep.unref()
    }
  }

  /**
   * An upload that has an owner answers as missing to anyone else, so its id opens nothing to
   * another subject. An upload the store cannot read, missing or not, refuses the request: whose it
   * is stays unknown.
   */
  private async checkOwner(id: string): Promise<void> {
    const { metadata } = await this.server.datastore.getUpload(id)
    const owner = metadata?.[OWNER]
    if (owner != null && owner !== this.owners.getStore()) throw ERRORS.FILE_NOT_FOUND
  }

  /**
   * Deletes the unfinished uploads older than `expireAfterMs`, and the finished ones idle past
   * `expireFinishedAfterMs`; the sweep calls it on its own.
   */
  public cleanUpExpired(): Promise<number> {
    return this.server.cleanUpExpiredUploads()
  }

  /**
   * Deletes every upload whose owner (the one `handle` bound it to) `owns` names, finished or not,
   * now and not at the sweep: a tenant destroyed takes its uploads with it. An upload with no owner
   * is nobody's and stays. Answers how many went.
   */
  public removeOwned(owns: (owner: string) => boolean): Promise<number> {
    return (this.server.datastore as ExpiringFileStore | ExpiringS3Store).removeOwned(owns)
  }

  /** Stops the sweep of expired uploads. */
  public close(): void {
    if (this.sweep) clearInterval(this.sweep)
  }

  public isImplemented(): boolean {
    return true
  }

  public setValidator(validator: TransferValidator) {
    this.validator = validator
  }

  /** The URL path the endpoint is mounted at; `@volcanicminds/backend` mounts it there. */
  public getPath(): string {
    return this.config.path
  }

  /**
   * Lets a request that carries no credential through `@volcanicminds/backend`'s authentication,
   * a signed upload link for instance. Without a check every such request is refused.
   */
  public setAnonymousAccess(check: AnonymousTransferCheck) {
    this.anonymousAccess = check
  }

  /** `@volcanicminds/backend` asks this only for a request that authenticated no subject. */
  public async isValid(req: TransferRequest): Promise<boolean> {
    if (!this.anonymousAccess) return false
    return (await this.anonymousAccess(req)) === true
  }

  private createStore() {
    if (this.config.driver === 'local') {
      if (!this.config.local?.directory) {
        throw new Error('TransferManager: Local driver requires "directory" path')
      }
      return new ExpiringFileStore(
        { directory: this.config.local.directory, expirationPeriodInMilliseconds: this.config.expireAfterMs },
        this.config.expireFinishedAfterMs ?? 0
      )
    }

    if (this.config.driver === 's3') {
      if (!this.config.s3) {
        throw new Error('TransferManager: S3 driver requires s3 config object')
      }

      const { endPoint, port, useSSL = true, accessKey, secretKey, bucket, prefix, region, partSize } = this.config.s3

      const protocol = useSSL ? 'https:' : 'http:'
      const endpointUrl = port ? `${protocol}//${endPoint}:${port}` : `${protocol}//${endPoint}`

      return new ExpiringS3Store(
        {
          partSize: partSize || 8 * 1024 * 1024,
          expirationPeriodInMilliseconds: this.config.expireAfterMs,
          s3ClientConfig: {
            bucket: bucket, // Required inside s3ClientConfig by @tus/s3-store types
            region: region || 'us-east-1',
            endpoint: endpointUrl,
            credentials: {
              accessKeyId: accessKey,
              secretAccessKey: secretKey
            },
            forcePathStyle: true
          }
        },
        this.config.expireFinishedAfterMs ?? 0,
        prefix ?? ''
      )
    }

    throw new Error(`TransferManager: Unsupported driver ${this.config.driver}`)
  }

  public getServer(): Server {
    return this.server
  }

  // POST_CREATE is emitted as (req, upload, url), with no response: one argument fewer than the
  // other two hooks, and in a different order. POST_TERMINATE has the upload's id alone.
  public onUploadCreate(callback: TransferEventCallback): void {
    this.server.on(EVENTS.POST_CREATE, (req, upload) => {
      void this.runHook(() => callback(upload, req))
    })
  }

  public onUploadFinish(callback: TransferEventCallback): void {
    this.server.on(EVENTS.POST_FINISH, (req, res, upload) => {
      void this.runHook(() => callback(upload, req, res))
    })
  }

  public onUploadTerminate(callback: TransferEventCallback<string>): void {
    this.server.on(EVENTS.POST_TERMINATE, (req, res, id) => {
      void this.runHook(() => callback(id, req, res))
    })
  }

  /**
   * tus emits its events in the middle of a request, and drops what a listener returns: an error
   * thrown there would fail a request already served, and a rejection would end the process.
   */
  private async runHook(hook: () => void | Promise<void>): Promise<void> {
    try {
      await hook()
    } catch (error) {
      report('Transfer: upload hook failed', error)
    }
  }

  /**
   * Serves a tus request as `owner`: an upload it creates is bound to the owner, and an upload
   * bound to another answers 404. Without an owner the request creates unbound uploads, which the
   * id alone opens, and reaches no bound one.
   */
  public handle(req: IncomingMessage, res: ServerResponse, owner?: string): Promise<void> {
    return this.owners.run(owner, () => this.server.handle(req, res))
  }
}
