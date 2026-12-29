# Configuration & Limits

## AI Concurrency
| Provider | Default Limit |
|----------|---------------|
| `openai`   | 5 |
| `mistral`  | 10 |
| `google`   | 10 |
| `anthropic`| 5 |
| `ollama`   | 2 |

## Transfer / Upload (Tus.io)
| Property | Default Limit | Minimum |
|----------|---------------|---------|
| `partSize` (S3) | 8 MB (`8 * 1024 * 1024`) | 5 MB |
| `maxSize`  | None: required, in bytes; `0` is no limit | 0 |

- `maxSize` bounds one upload. What one owner may store in all is `canCreate`, asked before each creation: anything
  but `true` answers 413.
- Two requests are kept off the same upload by a lock in the memory of the process. Several instances on one store
  need a shared `locker`, or a balancer that sends every request for an upload to the same instance.
- On S3 the sweep and `removeOwned` list everything under `prefix`, and `removeOwned` reads the `.info` of every
  upload there, 16 at a time: its time grows with all the uploads, not with those of the owner. Give the uploads a
  `prefix` or a bucket of their own.
- The sweep and `removeOwned` go on past an upload they cannot delete and reject at the end, naming it: it stays whole,
  and the next call tries it again.
- On S3 a multipart upload that has no `.info`, left by a creation that failed halfway, is never swept: a lifecycle
  rule of the bucket (`AbortIncompleteMultipartUpload`), longer than `expireAfterMs`, clears it.

## MFA Token Verification
| Setting | Default Value | Description |
|---------|---------------|-------------|
| `window` | 1 | Acceptable time window (+/- 30 seconds) |

## Storage (S3, MinIO)
| Setting | Default Value | Limits |
|---------|---------------|--------|
| `region` | `us-east-1` | |
| `useSSL` | `true` | |
| `pathStyle` | `true` | |
| `partSize` | 16 MiB (`16 * 1024 * 1024`) | 5 MiB or more |
| `expiry` (signed URL) | 15 minutes (`15 * 60` seconds) | whole seconds, from 1 to 604800 (7 days) |

- A stream is uploaded two parts at a time: 32 MiB in memory for each upload at the default size, whatever the
  length of the stream.
- S3 takes 10,000 parts for an object, 160 GB at the default size. Give `size` for a longer stream and the parts grow
  to hold it.
- `deleteFiles` sends 1000 keys for each request, all S3 takes.
