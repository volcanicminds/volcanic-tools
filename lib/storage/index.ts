import { addAbortSignal, Readable } from 'stream'
import { wholeNumber } from '../util/number.js'
import { requirePeer } from '../util/peer.js'
import { report } from '../util/report.js'
import { deleteObjects, missingOnS3, s3ClientConfig } from '../util/s3.js'
import type { PutObjectCommandInput, S3 } from '@aws-sdk/client-s3'
import type { S3Connection } from '../util/s3.js'

const PEERS = '@aws-sdk/client-s3@3 @aws-sdk/lib-storage@3 @aws-sdk/s3-request-presigner@3'
const peer = <T>(name: string) => requirePeer<T>(name, '@volcanicminds/tools/storage', PEERS)
const aws = peer<typeof import('@aws-sdk/client-s3')>('@aws-sdk/client-s3')
const { Upload } = peer<typeof import('@aws-sdk/lib-storage')>('@aws-sdk/lib-storage')
const { getSignedUrl } = peer<typeof import('@aws-sdk/s3-request-presigner')>('@aws-sdk/s3-request-presigner')

const MIB = 1024 * 1024
/** The smallest part S3 takes, the last one apart. */
const MIN_PART_SIZE = 5 * MIB
/** The parts an object can have on S3 at most. */
const MAX_PARTS = 10_000
/** The parts of one upload in memory, and on their way, at once. */
const PARTS_AT_ONCE = 2
/** Seconds a signed URL is good for when the call does not say. */
const URL_EXPIRY = 15 * 60
/** The longest a signature of S3 lasts, 7 days in seconds. */
const MAX_URL_EXPIRY = 7 * 24 * 60 * 60

export interface StorageConfig extends S3Connection {
  bucket: string
  /** The bytes of each part a stream is sent in, 5 MiB or more. Default 16 MiB. */
  partSize?: number
}

export interface UploadOptions {
  /**
   * The bytes of a stream, when they are known: the parts grow for one that 10,000 of `partSize`
   * could not hold.
   */
  size?: number
  contentType?: string
  /** The object's user metadata, each name sent as `x-amz-meta-<name>`. */
  metadata?: Record<string, string | number | boolean>
  /** Gives the upload up: a stream is read no further, and the requests of its parts on their way end first. */
  signal?: AbortSignal
}

export interface UploadedObjectInfo {
  etag: string
  versionId: string | null
}

export interface FileUrlOptions {
  /** Seconds the URL is good for, from 1 to 604800 (7 days). Default 900. */
  expiry?: number
}

/** What is given of `contentType` and `size` is signed: S3 refuses an upload that sends anything else. */
export interface UploadUrlOptions extends FileUrlOptions {
  contentType?: string
  /** The bytes of the file, exactly. */
  size?: number
}

export interface FileStat {
  size: number
  etag: string
  lastModified: Date
  contentType?: string
  metadata: Record<string, string>
}

/** An ETag without the quotes S3 sends it in. */
const unquoted = (etag = '') => etag.replace(/^"|"$/g, '')

export class StorageManager {
  private client: S3
  private bucket: string
  private partSize: number
  /** The configured bucket, asked for once: every upload waits for the same answer. */
  private bucketReady: Promise<void> | null = null

  constructor(config: StorageConfig) {
    const { bucket, partSize = 16 * MIB, ...connection } = config
    this.bucket = bucket
    this.partSize = wholeNumber('StorageManager: partSize', partSize, 'bytes', MIN_PART_SIZE)
    this.client = new aws.S3({
      ...s3ClientConfig(connection),
      // By default the client signs into the URL of an upload the checksum of the empty body it has at
      // that moment, and S3 then refuses the file.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED'
    })
  }

  public getClient(): S3 {
    return this.client
  }

  public getBucketName(): string {
    return this.bucket
  }

  private validatePath(objectName: string): void {
    if (!objectName || objectName.trim() === '') {
      throw new Error('Object name cannot be empty')
    }

    if (
      objectName.split('/').includes('..') ||
      objectName.startsWith('/') ||
      objectName.startsWith('./') ||
      objectName.includes('\\')
    ) {
      throw new Error(`Invalid object name: ${objectName}`)
    }
  }

  /**
   * Whether the server answers and lets these credentials in, asked of the configured bucket alone: one
   * that does not exist yet counts as connected. A failure is logged.
   */
  public async verifyConnection(): Promise<boolean> {
    try {
      await this.client.headBucket({ Bucket: this.bucket })
      return true
    } catch (error) {
      if (missingOnS3(error as Error)) return true
      report('Storage: connection not verified', error)
      return false
    }
  }

  /** Creates the bucket if it is missing. The configured one is asked for until it is there, then never again. */
  public ensureBucket(bucketName: string = this.bucket): Promise<void> {
    if (bucketName !== this.bucket) return this.createIfMissing(bucketName)
    this.bucketReady ??= this.createIfMissing(bucketName).catch((error) => {
      this.bucketReady = null
      throw error
    })
    return this.bucketReady
  }

  private async createIfMissing(bucket: string): Promise<void> {
    try {
      const missing = await this.client.headBucket({ Bucket: bucket }).then(
        () => false,
        (error) => {
          if (missingOnS3(error)) return true
          // These credentials cannot look at the bucket, which says nothing of whether it is there: an upload will tell.
          if (error?.$metadata?.httpStatusCode === 403) return false
          throw error
        }
      )
      if (missing) await this.client.createBucket({ Bucket: bucket })
    } catch (error) {
      // Another instance created it first.
      if ((error as Error).name === 'BucketAlreadyOwnedByYou') return
      throw new Error(`Failed to ensure bucket ${bucket}: ${error}`, { cause: error })
    }
  }

  /**
   * Uploads a file: a `Buffer` or a string in one request, a stream in parts with two of them in memory
   * at most. A stream is read to its end or destroyed, and one that fails leaves nothing in the bucket.
   */
  public async uploadFile(
    objectName: string,
    body: Readable | Buffer | string,
    options: UploadOptions = {}
  ): Promise<UploadedObjectInfo> {
    // Nobody reads the stream while the bucket is asked for: with no listener an error of its own would end the process.
    if (body instanceof Readable) body.on('error', () => {})
    try {
      this.validatePath(objectName)
      const size = wholeNumber('StorageManager: size', options.size ?? 0, 'bytes')
      const partSize = Math.max(this.partSize, Math.ceil(size / MAX_PARTS))
      const params = {
        Bucket: this.bucket,
        Key: objectName,
        ContentType: options.contentType,
        Metadata: Object.fromEntries(Object.entries(options.metadata ?? {}).map(([name, value]) => [name, String(value)]))
      }
      const { ETag, VersionId } =
        body instanceof Readable
          ? await this.uploadStream(params, body, partSize, options.signal)
          : await this.ensureBucket().then(() =>
              this.client.putObject({ ...params, Body: body }, { abortSignal: options.signal })
            )
      return { etag: unquoted(ETag), versionId: VersionId ?? null }
    } finally {
      if (body instanceof Readable) body.destroy()
    }
  }

  private async uploadStream(
    params: Omit<PutObjectCommandInput, 'Body'>,
    body: Readable,
    partSize: number,
    signal?: AbortSignal
  ): Promise<{ ETag?: string; VersionId?: string }> {
    if (signal) addAbortSignal(signal, body)
    await this.ensureBucket()
    const upload = new Upload({
      client: this.client,
      // Wrapped, a file is a stream like any other: `Upload` counts the parts of one it recognizes from the
      // size on disk, and refuses at the end a file that grew or is read from the middle.
      params: { ...params, Body: Readable.from(body, { highWaterMark: 1 }) },
      partSize,
      queueSize: PARTS_AT_ONCE,
      // Left to `abandon`: `Upload` leaves them itself when the last request, the one that joins them, fails.
      leavePartsOnError: true
    })
    return upload.done().catch(async (error) => {
      if (upload.uploadId) await this.abandon(params.Key, upload.uploadId)
      throw error
    })
  }

  /** Has S3 drop the parts of an upload that failed. A failure here is logged: the caller gets the upload's. */
  private async abandon(key: string | undefined, uploadId: string): Promise<void> {
    try {
      await this.client.abortMultipartUpload({ Bucket: this.bucket, Key: key, UploadId: uploadId })
    } catch (error) {
      if (!missingOnS3(error as Error)) report('Storage: parts of a failed upload not deleted', error)
    }
  }

  /** A URL that downloads the file with no other credential. */
  public async getFileUrl(objectName: string, options: FileUrlOptions = {}): Promise<string> {
    this.validatePath(objectName)
    const command = new aws.GetObjectCommand({ Bucket: this.bucket, Key: objectName })
    return getSignedUrl(this.client, command, { expiresIn: this.expiresIn(options) })
  }

  /** A URL a PUT uploads the file to with no other credential. */
  public async getUploadUrl(objectName: string, options: UploadUrlOptions = {}): Promise<string> {
    this.validatePath(objectName)
    const { contentType, size } = options
    const command = new aws.PutObjectCommand({
      Bucket: this.bucket,
      Key: objectName,
      ContentType: contentType,
      ContentLength: size === undefined ? undefined : wholeNumber('StorageManager: size', size, 'bytes')
    })
    return getSignedUrl(this.client, command, {
      expiresIn: this.expiresIn(options),
      // Named only with a type to sign: the client has a default one, which would be signed in its place.
      signableHeaders: contentType === undefined ? undefined : new Set(['content-type'])
    })
  }

  private expiresIn({ expiry = URL_EXPIRY }: FileUrlOptions): number {
    return wholeNumber('StorageManager: expiry', expiry, 'seconds', 1, MAX_URL_EXPIRY)
  }

  public async deleteFile(objectName: string): Promise<void> {
    this.validatePath(objectName)
    await this.client.deleteObject({ Bucket: this.bucket, Key: objectName })
  }

  /** Deletes the files, and rejects when any stayed: the `cause` of the error lists them, each `{ key, code }`. */
  public async deleteFiles(objectNames: string[]): Promise<void> {
    objectNames.forEach((name) => this.validatePath(name))
    await deleteObjects(this.client, this.bucket, objectNames)
  }

  public async fileExists(objectName: string): Promise<boolean> {
    this.validatePath(objectName)
    try {
      await this.client.headObject({ Bucket: this.bucket, Key: objectName })
      return true
    } catch (error) {
      if (missingOnS3(error as Error)) return false
      throw error
    }
  }

  public async getFileStream(objectName: string): Promise<Readable> {
    this.validatePath(objectName)
    const { Body } = await this.client.getObject({ Bucket: this.bucket, Key: objectName })
    return Body as Readable
  }

  public async getFileStat(objectName: string): Promise<FileStat> {
    this.validatePath(objectName)
    const head = await this.client.headObject({ Bucket: this.bucket, Key: objectName })
    return {
      // S3 always sends the length and the date of an object.
      size: head.ContentLength!,
      lastModified: head.LastModified!,
      etag: unquoted(head.ETag),
      contentType: head.ContentType,
      metadata: head.Metadata ?? {}
    }
  }
}
