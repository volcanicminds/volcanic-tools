import type { S3, S3ClientConfig } from '@aws-sdk/client-s3'

/** Where an S3 server is, and who asks. */
export interface S3Connection {
  /** The host name, with no scheme. */
  endPoint: string
  port?: number
  /** Default true: `false` sends the files and the signed requests in the clear. */
  useSSL?: boolean
  accessKey: string
  secretKey: string
  /** Default `us-east-1`. */
  region?: string
  /** The bucket in the path of the URL, as MinIO wants it, or with `false` in the host name. Default true. */
  pathStyle?: boolean
}

/** A key a deletion left where it is, and what S3 said of it. */
export interface KeptKey {
  key: string
  code: string
}

/** The keys one DeleteObjects request of S3 takes at most. */
const DELETE_BATCH = 1000

/** What the AWS client is built with for `connection`. */
export function s3ClientConfig(connection: S3Connection) {
  const { endPoint, port, useSSL = true, accessKey, secretKey, region, pathStyle = true } = connection
  return {
    endpoint: `${useSSL ? 'https' : 'http'}://${endPoint}${port ? `:${port}` : ''}`,
    region: region || 'us-east-1',
    credentials: { accessKeyId: accessKey, secretAccessKey: secretKey },
    forcePathStyle: pathStyle
  } satisfies S3ClientConfig
}

/** Whether S3 says that what was asked for is not there; some S3 servers answer one name for another. */
export const missingOnS3 = (error: { name?: string }) =>
  ['NoSuchKey', 'NoSuchUpload', 'NotFound'].includes(error?.name ?? '')

/**
 * Deletes `keys` in batches, and answers those that stayed. S3 answers 200 to a batch it refused some
 * keys of. A batch whose request fails leaves all of its keys, and the next one is asked all the same.
 */
export async function deleteKeys(client: Pick<S3, 'deleteObjects'>, bucket: string, keys: string[]): Promise<KeptKey[]> {
  const kept: KeptKey[] = []
  for (let i = 0; i < keys.length; i += DELETE_BATCH) {
    const batch = keys.slice(i, i + DELETE_BATCH)
    try {
      const { Errors = [] } = await client.deleteObjects({
        Bucket: bucket,
        Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true }
      })
      kept.push(...Errors.map(({ Key = '', Code = 'Unknown' }) => ({ key: Key, code: Code })))
    } catch (error) {
      const { code, name } = error as NodeJS.ErrnoException
      kept.push(...batch.map((key) => ({ key, code: code ?? name })))
    }
  }
  return kept
}

/** The error of a deletion that left `kept` where they are: how many and why, the list as its `cause`. */
export function notDeleted(kept: KeptKey[]): Error {
  const codes = [...new Set(kept.map(({ code }) => code))].join(', ')
  return new Error(`S3: ${kept.length} ${kept.length === 1 ? 'object' : 'objects'} not deleted (${codes})`, {
    cause: kept
  })
}

/** Deletes `keys`, and throws `notDeleted` when any stayed, once every other one has been asked for. */
export async function deleteObjects(client: Pick<S3, 'deleteObjects'>, bucket: string, keys: string[]): Promise<void> {
  const kept = await deleteKeys(client, bucket, keys)
  if (kept.length > 0) throw notDeleted(kept)
}
