//
// StorageManager, exercised over HTTP against a bucket in memory.
//
// Everything this class owns is the part between a caller and the SDK: the name check, the bucket
// that has to exist before a write, how a stream is cut and what is left of one that fails, what a
// signed URL allows, and what an error means. The client is the real one and what is checked is what
// it puts on the wire; the server is the loopback one of `fake-bucket.ts`.
//
import { expect } from 'expect'
import { createReadStream, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { PassThrough, Readable } from 'stream'
import { StorageManager } from '../../lib/storage/index.js'
import type { StorageConfig, UploadUrlOptions } from '../../lib/storage/index.js'
import { FakeBucket, s3Error, serveBucket } from '../fixtures/fake-bucket.js'
import type { BucketRequest } from '../fixtures/fake-bucket.js'
import { logged } from '../fixtures/host-log.js'

const MIB = 1024 * 1024

// An object name is the only part of a request a caller controls. Every one of these either
// leaves the bucket or names something the caller did not mean.
const REFUSED = ['', '   ', '..', '../secrets', 'nested/../../secrets', 'nested/..', '/absolute', './relative', 'windows\\path']

describe('StorageManager', () => {
  let bucket: FakeBucket
  let s3: Awaited<ReturnType<typeof serveBucket>>
  /** Runs before the bucket answers a request. */
  let beforeAnswer: (request: BucketRequest) => Promise<void> | void
  let manager: StorageManager

  const storage = (over: Partial<StorageConfig> = {}) =>
    new StorageManager({ ...s3.connection, bucket: 'media', region: 'eu-south-1', ...over })
  const calls = () => s3.requests.map(({ call }) => call)

  beforeEach(async () => {
    bucket = new FakeBucket()
    beforeAnswer = () => {}
    s3 = await serveBucket(bucket, (request) => beforeAnswer(request))
    manager = storage()
  })
  afterEach(() => s3.stop())

  describe('object names', () => {
    it('refuses a name that climbs out of the bucket, before the storage is asked', async () => {
      for (const name of REFUSED) {
        await expect(manager.fileExists(name)).rejects.toThrow()
        await expect(manager.getFileUrl(name)).rejects.toThrow()
      }
      // The point is not only the refusal: nothing must have been asked of the storage. A
      // check that runs after the call has already left is not a check.
      expect(calls()).toEqual([])
    })

    it('applies the same check to every method that names an object', async () => {
      const bad = 'nested/../../secrets'
      await expect(manager.uploadFile(bad, Buffer.from('x'))).rejects.toThrow(/Invalid object name/)
      await expect(manager.getUploadUrl(bad)).rejects.toThrow(/Invalid object name/)
      await expect(manager.deleteFile(bad)).rejects.toThrow(/Invalid object name/)
      await expect(manager.fileExists(bad)).rejects.toThrow(/Invalid object name/)
      await expect(manager.getFileStream(bad)).rejects.toThrow(/Invalid object name/)
      await expect(manager.getFileStat(bad)).rejects.toThrow(/Invalid object name/)
      expect(calls()).toEqual([])
    })

    it('names an empty object name for what it is, instead of refusing it as a traversal', async () => {
      await expect(manager.deleteFile('   ')).rejects.toThrow(/cannot be empty/)
    })

    it('validates every name of a bulk delete, not just the first', async () => {
      // One bad name and nothing is asked for: the caller corrects the list and asks again.
      await expect(manager.deleteFiles(['fine.txt', '../secrets'])).rejects.toThrow(/Invalid object name/)
      expect(calls()).toEqual([])
    })

    it('takes two dots inside a name, which climb nowhere', async () => {
      for (const name of ['report..final.pdf', '..hidden/a...b', 'folder../x']) {
        await manager.uploadFile(name, 'x')
        expect(await manager.fileExists(name)).toBe(true)
      }
      expect(bucket.keys()).toEqual(['..hidden/a...b', 'folder../x', 'report..final.pdf'])
    })
  })

  describe('the bucket', () => {
    it('is created before the first upload, in the configured region, and only when it is missing', async () => {
      await manager.uploadFile('a.txt', Buffer.from('x'))
      expect(calls()).toEqual(['headBucket', 'putObject'])

      bucket.exists = false
      await storage().uploadFile('a.txt', Buffer.from('x'))
      expect(calls().slice(2)).toEqual(['headBucket', 'createBucket', 'putObject'])
      const [created] = s3.of('createBucket')
      expect(created.bucket).toBe('media')
      expect(created.body.toString()).toContain('<LocationConstraint>eu-south-1</LocationConstraint>')
    })

    it('is asked for once, by however many uploads', async () => {
      const upload = (_: unknown, i: number) => manager.uploadFile(`${i}.txt`, 'x')
      await Promise.all(Array.from({ length: 5 }, upload))
      await Promise.all(Array.from({ length: 5 }, upload))
      expect([s3.of('headBucket').length, s3.of('putObject').length]).toEqual([1, 10])
    })

    it('is asked for again after a failure, whose error names it', async () => {
      bucket.failing.headBucket = s3Error('InvalidRequest')
      const failed = manager.uploadFile('a.txt', 'x')
      await expect(failed).rejects.toThrow(/Failed to ensure bucket media/)
      expect(await failed.catch(({ cause }) => cause.$metadata.httpStatusCode)).toBe(400)
      expect(s3.of('putObject')).toEqual([])
      await manager.uploadFile('a.txt', 'x')
      expect(bucket.keys()).toEqual(['a.txt'])
    })

    it('is not created when these credentials cannot look at it: the upload tells', async () => {
      bucket.broken.headBucket = s3Error('AccessDenied')
      await manager.uploadFile('a.txt', 'x')
      expect(calls()).toEqual(['headBucket', 'putObject'])
      bucket.broken.putObject = s3Error('AccessDenied')
      await expect(manager.uploadFile('b.txt', 'x')).rejects.toMatchObject({ name: 'AccessDenied' })
      expect(s3.of('createBucket')).toEqual([])
    })

    it('is there when another instance created it meanwhile, and not when it is of someone else', async () => {
      bucket.exists = false
      bucket.failing.createBucket = s3Error('BucketAlreadyOwnedByYou')
      await manager.ensureBucket()
      bucket.failing.createBucket = s3Error('BucketAlreadyExists')
      await expect(storage().ensureBucket()).rejects.toThrow(/Failed to ensure bucket media/)
    })

    it('can be another one, asked for each time, and with no region it is in us-east-1', async () => {
      bucket.exists = false
      const plain = storage({ region: undefined })
      await plain.ensureBucket('exports')
      await plain.ensureBucket('exports')
      expect(s3.requests.map(({ call, bucket }) => [call, bucket])).toEqual([
        ['headBucket', 'exports'],
        ['createBucket', 'exports'],
        ['headBucket', 'exports']
      ])
      // The one region S3 wants left out.
      expect(s3.of('createBucket')[0].body.toString()).not.toContain('LocationConstraint')
      expect(s3.of('createBucket')[0].headers.authorization).toContain('/us-east-1/s3/')
    })
  })

  describe('writing', () => {
    it('sends a Buffer or a string in one request, with its type and its metadata', async () => {
      const metadata = { owner: 'u1', pages: 3, draft: false, 'Content-Type': 'text/plain' }
      const result = await manager.uploadFile('a.pdf', Buffer.from('hello'), { contentType: 'application/pdf', metadata })
      expect(result).toEqual({ etag: 'etag', versionId: null })
      await manager.uploadFile('b.txt', 'perché')
      const [first, second] = s3.of('putObject')
      expect(first.headers).toMatchObject({
        'content-type': 'application/pdf',
        'content-length': '5',
        'x-amz-meta-owner': 'u1',
        'x-amz-meta-pages': '3',
        'x-amz-meta-draft': 'false',
        // Metadata is the user's alone: the type of the object is `contentType`.
        'x-amz-meta-content-type': 'text/plain'
      })
      expect(second.body.toString()).toBe('perché')
      expect(Object.keys(second.headers).filter((name) => name.startsWith('x-amz-meta-'))).toEqual([])
    })

    it('sends a stream of unknown size in parts, two of them in memory at most', async () => {
      const [partSize, size] = [5 * MIB, 21 * MIB]
      let read = 0
      const source = new Readable({
        read() {
          const chunk = Buffer.alloc(Math.min(64 * 1024, size - read), 'x')
          read += chunk.length
          this.push(chunk.length ? chunk : null)
        }
      })
      let readBeforeAnswer = 0
      beforeAnswer = async ({ call }) => {
        if (call !== 'uploadPart' || readBeforeAnswer) return
        // Time to read all of it, were there nothing to hold it.
        await new Promise((resolve) => setTimeout(resolve, 200))
        // The other part is held as well: by the time it records, this one has been answered.
        readBeforeAnswer ||= read
      }
      const result = await storage({ partSize }).uploadFile('a.bin', source, { contentType: 'application/pdf' })
      expect(result).toEqual({ etag: 'etag-whole', versionId: null })
      expect(readBeforeAnswer).toBeGreaterThan(partSize)
      expect(readBeforeAnswer).toBeLessThan(2 * partSize + MIB)
      const parts = s3.of('uploadPart').sort((a, b) => Number(a.query.get('partNumber')) - Number(b.query.get('partNumber')))
      expect(parts.map(({ body }) => body.length)).toEqual([partSize, partSize, partSize, partSize, MIB])
      expect(s3.of('createMultipartUpload')[0].headers['content-type']).toBe('application/pdf')
      expect(bucket.objects.get('a.bin')!.body.length).toBe(size)
    })

    it('cuts a stream in parts of 16 MiB by default, larger only when 10,000 of them would not hold it', async () => {
      const partsOf = async (config: Partial<StorageConfig>, size?: number) => {
        s3.requests.length = 0
        await storage(config).uploadFile('a.bin', Readable.from([Buffer.alloc(17 * MIB, 'x')]), { size })
        return s3
          .of('uploadPart')
          .map(({ body }) => body.length)
          .sort((a, b) => b - a)
      }
      expect(await partsOf({})).toEqual([16 * MIB, MIB])
      expect(await partsOf({ partSize: 5 * MIB }, 50_000 * MIB)).toEqual([5, 5, 5, 2].map((size) => size * MIB))
      expect(await partsOf({ partSize: 5 * MIB }, 160_000 * MIB)).toEqual([16 * MIB, MIB])
    })

    it('sends a stream that fits in one part in one request', async () => {
      await manager.uploadFile('a.txt', Readable.from(['hel', 'lo']), { contentType: 'text/plain' })
      expect(calls()).toEqual(['headBucket', 'putObject'])
      expect(bucket.objects.get('a.txt')).toMatchObject({ body: 'hello', contentType: 'text/plain' })
    })

    it('sends a file read from the middle', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'volcanic-storage-'))
      try {
        const file = join(directory, 'a.log')
        writeFileSync(file, Buffer.alloc(12 * MIB, 'x'))
        await storage({ partSize: 5 * MIB }).uploadFile('a.log', createReadStream(file, { start: 6 * MIB }))
        expect(bucket.objects.get('a.log')!.body.length).toBe(6 * MIB)
      } finally {
        rmSync(directory, { recursive: true, force: true })
      }
    })

    it('leaves nothing in the bucket of a stream that fails, whatever fails', async () => {
      const small = storage({ partSize: 5 * MIB })
      const source = (then?: Error) =>
        Readable.from(
          (async function* () {
            yield Buffer.alloc(11 * MIB, 'x')
            if (then) throw then
          })()
        )
      await expect(small.uploadFile('a.bin', source(new Error('disk gone')))).rejects.toThrow('disk gone')
      // The last call is the one the SDK does not clean up after.
      for (const call of ['uploadPart', 'completeMultipartUpload']) {
        bucket.broken[call] = s3Error('AccessDenied')
        const body = source()
        await expect(small.uploadFile('a.bin', body)).rejects.toMatchObject({ name: 'AccessDenied' })
        expect(body.destroyed).toBe(true)
        delete bucket.broken[call]
      }
      expect(s3.of('createMultipartUpload')).toHaveLength(3)
      expect([bucket.keys(), bucket.open.size]).toEqual([[], 0])
    })

    it("rejects with the upload's own error when its parts cannot be deleted either, which is logged", async () => {
      bucket.broken.uploadPart = s3Error('AccessDenied')
      bucket.broken.abortMultipartUpload = s3Error('InvalidRequest')
      const lines = await logged(async () => {
        const upload = storage({ partSize: 5 * MIB }).uploadFile('a.bin', Readable.from([Buffer.alloc(6 * MIB)]))
        await expect(upload).rejects.toMatchObject({ name: 'AccessDenied' })
      })
      expect(lines).toEqual([['Storage: parts of a failed upload not deleted', 'InvalidRequest']])
    })

    it('gives up a stream that stalls when its signal says so, and leaves nothing of it', async () => {
      const [stalled, abort] = [new PassThrough(), new AbortController()]
      beforeAnswer = ({ call }) => {
        if (call === 'uploadPart') setTimeout(() => abort.abort(), 50)
      }
      stalled.write(Buffer.alloc(6 * MIB, 'x'))
      const upload = storage({ partSize: 5 * MIB }).uploadFile('a.bin', stalled, { signal: abort.signal })
      await expect(upload).rejects.toMatchObject({ name: 'AbortError' })
      expect(stalled.destroyed).toBe(true)
      expect(s3.of('uploadPart')).toHaveLength(1)
      expect([bucket.keys(), bucket.open.size]).toEqual([[], 0])
      await expect(manager.uploadFile('b.txt', 'x', { signal: abort.signal })).rejects.toMatchObject({ name: 'AbortError' })
      expect(bucket.keys()).toEqual([])
    })

    it('rejects with the error of a stream that fails before the bucket answers', async () => {
      // Heard by nobody, the error would end the process.
      beforeAnswer = ({ call }) => (call === 'headBucket' ? new Promise((resolve) => setTimeout(resolve, 100)) : undefined)
      const missing = createReadStream(join(tmpdir(), 'volcanic-storage-no-such-file'))
      await expect(manager.uploadFile('a.txt', missing)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(calls()).toEqual(['headBucket'])
    })

    it('refuses a part size S3 does not take, and a size that is not a number of bytes', async () => {
      for (const partSize of [0, 5 * MIB - 1, 5.5 * MIB + 0.5, Number.NaN]) {
        expect(() => storage({ partSize })).toThrow('StorageManager: partSize must be a whole number of bytes, 5242880 or more')
      }
      const body = Readable.from(['x'])
      await expect(manager.uploadFile('a.txt', body, { size: Number.NaN })).rejects.toThrow(/size must be a whole number/)
      expect(calls()).toEqual([])
    })

    it('destroys the stream of an upload it refuses, whose own error ends nothing', async () => {
      const body = createReadStream(join(tmpdir(), 'volcanic-storage-no-such-file'))
      await expect(manager.uploadFile('../a.txt', body)).rejects.toThrow('Invalid object name')
      expect(body.destroyed).toBe(true)
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(calls()).toEqual([])
    })
  })

  describe('signed URLs', () => {
    const signed = (url: string) => {
      const { searchParams } = new URL(url)
      return {
        expiry: searchParams.get('X-Amz-Expires'),
        headers: searchParams.get('X-Amz-SignedHeaders')!.split(';'),
        checksums: [...searchParams.keys()].filter((name) => /checksum/i.test(name))
      }
    }

    it('last 15 minutes unless told otherwise, and never longer than a signature does', async () => {
      const urls = {
        getFileUrl: (options?: { expiry: number }) => manager.getFileUrl('a.txt', options),
        getUploadUrl: (options?: { expiry: number }) => manager.getUploadUrl('a.txt', options)
      }
      for (const url of Object.values(urls)) {
        expect(signed(await url()).expiry).toBe('900')
        for (const expiry of [1, 60, 604_800]) expect(signed(await url({ expiry })).expiry).toBe(String(expiry))
        for (const expiry of [0, -1, 1.5, 604_801, Number.NaN]) {
          await expect(url({ expiry })).rejects.toThrow('expiry must be a whole number of seconds, from 1 to 604800')
        }
      }
      // Signing asks nothing of the storage.
      expect(calls()).toEqual([])
    })

    it('download with a GET of the object', async () => {
      bucket.put('folder/a b.txt', { body: 'hello' })
      const url = await manager.getFileUrl('folder/a b.txt')
      expect(new URL(url).pathname).toBe('/media/folder/a%20b.txt')
      expect(await (await fetch(url)).text()).toBe('hello')
    })

    it('bind an upload to the type and the size they were given, and to nothing else', async () => {
      const headers = async (options?: UploadUrlOptions) => signed(await manager.getUploadUrl('a.png', options)).headers
      expect(await headers({ contentType: 'image/png', size: 5 })).toEqual(['content-length', 'content-type', 'host'])
      expect(await headers({ contentType: 'image/png' })).toEqual(['content-type', 'host'])
      expect(await headers({ size: 0 })).toEqual(['content-length', 'host'])
      expect(await headers()).toEqual(['host'])
      await expect(headers({ size: -1 })).rejects.toThrow(/size must be a whole number of bytes/)

      // The values are in the signature, not only the names.
      const signature = async (options: UploadUrlOptions) =>
        new URL(await manager.getUploadUrl('a.png', options)).searchParams.get('X-Amz-Signature')
      const at = Date.now
      Date.now = () => 1_800_000_000_000
      try {
        const [one, other, same] = [{ size: 5 }, { size: 6 }, { size: 5 }].map(signature)
        expect(await one).toBe(await same)
        expect(await one).not.toBe(await other)
      } finally {
        Date.now = at
      }
    })

    it('carry no checksum, which would be that of the empty body the URL is signed with', async () => {
      const url = await manager.getUploadUrl('a.txt', { contentType: 'text/plain', size: 5 })
      expect(signed(url).checksums).toEqual([])
      const put = await fetch(url, { method: 'PUT', headers: { 'Content-Type': 'text/plain' }, body: 'hello' })
      expect(put.status).toBe(200)
      expect(bucket.objects.get('a.txt')).toMatchObject({ body: 'hello', contentType: 'text/plain' })
    })
  })

  describe('reading', () => {
    it('tells what an object is, and streams it', async () => {
      const metadata = { owner: 'u1' }
      await manager.uploadFile('a.txt', 'hello', { contentType: 'text/plain', metadata })
      const stat = await manager.getFileStat('a.txt')
      expect(stat).toEqual({ size: 5, etag: 'etag', lastModified: expect.any(Date), contentType: 'text/plain', metadata })
      const stream = await manager.getFileStream('a.txt')
      expect(stream).toBeInstanceOf(Readable)
      expect(Buffer.concat(await stream.toArray()).toString()).toBe('hello')
    })

    it('answers false for a missing object', async () => {
      expect(await manager.fileExists('gone.txt')).toBe(false)
    })

    it('raises anything that is not a missing object, instead of reading it as absence', async () => {
      // A permission error answered as `false` is how a caller decides the file is not there and
      // writes over something it cannot see.
      bucket.broken.headObject = s3Error('AccessDenied')
      const failed = manager.fileExists('locked.txt')
      await expect(failed).rejects.toMatchObject({ $metadata: { httpStatusCode: 403 } })
    })
  })

  describe('deleting', () => {
    it('deletes one file, and many in batches of the 1000 keys S3 takes', async () => {
      const names = Array.from({ length: 1500 }, (_, i) => `file-${i}`)
      for (const name of ['one', ...names]) bucket.put(name)
      await manager.deleteFile('one')
      await manager.deleteFiles(names)
      expect(bucket.deletions.map((keys) => keys.length)).toEqual([1000, 500])
      expect(bucket.keys()).toEqual([])
      await manager.deleteFiles([])
      expect(bucket.deletions).toHaveLength(2)
    })

    it('rejects when S3 refused some keys, once it has asked for all the others, and says which', async () => {
      const names = Array.from({ length: 1500 }, (_, i) => `file-${i}`)
      for (const name of names) bucket.put(name)
      bucket.refused.set('file-3', 'AccessDenied').set('file-1200', 'ObjectLocked')
      const failed = manager.deleteFiles(names)
      await expect(failed).rejects.toThrow('S3: 2 objects not deleted (AccessDenied, ObjectLocked)')
      expect(await failed.catch(({ cause }) => cause)).toEqual([
        { key: 'file-3', code: 'AccessDenied' },
        { key: 'file-1200', code: 'ObjectLocked' }
      ])
      expect(bucket.keys()).toEqual(['file-1200', 'file-3'])
    })

    it('counts as kept every key of a batch S3 did not take, and asks for the next one', async () => {
      const names = Array.from({ length: 1001 }, (_, i) => `file-${i}`)
      for (const name of names) bucket.put(name)
      bucket.failing.deleteObjects = s3Error('InvalidRequest')
      await expect(manager.deleteFiles(names)).rejects.toThrow('S3: 1000 objects not deleted (InvalidRequest)')
      expect(bucket.keys()).toHaveLength(1000)
    })
  })

  describe('the connection', () => {
    it('is good when the configured bucket answers, or is only yet to be created', async () => {
      expect(await manager.verifyConnection()).toBe(true)
      bucket.exists = false
      expect(await manager.verifyConnection()).toBe(true)
      expect(s3.requests.map(({ call, bucket }) => [call, bucket])).toEqual(Array(2).fill(['headBucket', 'media']))
    })

    it('answers false instead of raising when it is refused or nothing answers, and logs why', async () => {
      const lines = await logged(async () => {
        bucket.broken.headBucket = s3Error('AccessDenied')
        expect(await manager.verifyConnection()).toBe(false)
        const nowhere = await serveBucket(new FakeBucket())
        await nowhere.stop()
        expect(await storage(nowhere.connection).verifyConnection()).toBe(false)
      })
      expect(lines.map(([message]) => message)).toEqual(Array(2).fill('Storage: connection not verified'))
      expect(lines[1][1]).toContain('ECONNREFUSED')
    })

    it('goes over TLS, with the bucket in the path, unless the configuration says otherwise', async () => {
      const where = async (over: Partial<StorageConfig>) => {
        const { protocol, host, pathname } = new URL(await storage({ endPoint: 's3.test', ...over }).getFileUrl('a.txt'))
        return `${protocol}//${host}${pathname}`
      }
      expect(await where({ port: undefined, useSSL: undefined })).toBe('https://s3.test/media/a.txt')
      expect(await where({ port: 9000, useSSL: false })).toBe('http://s3.test:9000/media/a.txt')
      expect(await where({ port: undefined, useSSL: true, pathStyle: false })).toBe('https://media.s3.test/a.txt')
    })

    it('hands back the bucket it was configured with, and the client', async () => {
      expect(manager.getBucketName()).toBe('media')
      await manager.getClient().headBucket({ Bucket: 'other' })
      expect(s3.requests[0].bucket).toBe('other')
    })
  })
})
