# Configuration & Limits

## AI Concurrency
| Provider | Default Limit |
|----------|---------------|
| `openai`   | 5 |
| `mistral`  | 10 |
| `google`   | 10 |
| `anthropic`| 5 |
| `ollama`   | 2 |
| any other  | 2 |

- A limit is a whole number from 1. The guard counts the calls of one process.
- `maxQueueSize`: 100 calls waiting for each provider; the next one is refused with a `ConcurrencyQueueError`.

## Mailer
| Setting | Default Value | Limits |
|---------|---------------|--------|
| `requireTLS` | `true` with `auth` and without `secure` | |
| `connectionTimeout` | 10 seconds (`10000` ms) | whole milliseconds, 1 or more |
| `greetingTimeout` | 10 seconds (`10000` ms) | whole milliseconds, 1 or more |
| `socketTimeout` | 30 seconds (`30000` ms) | whole milliseconds, 1 or more |
| `allowFileAndUrlAccess` | `false` | |

## Vector Store (pgvector)
| Property | Default Value | Limits |
|----------|---------------|--------|
| `dimensions` | None: required | whole number from 1 to 16000 |
| `table`, `schema` | `embeddings`, none | letters, digits and `_`, not a digit first, 63 at most |
| `k` | 5 | whole number from 1 to 1000 |
| rows of one INSERT | 500 | |

- The HNSW index covers 4000 dimensions: up to 2000 as `vector`, above as `halfvec` (pgvector 0.7 or later), whose
  half precision decides the distances too. Above 4000 there is none, and a search reads the whole table.
- The index is approximate. A search asks it for at least `k` candidates (`hnsw.ef_search`) and, with pgvector 0.8 or
  later, goes on until `k` rows pass the metadata filter (`hnsw.iterative_scan`), or until `hnsw.max_scan_tuples` rows
  have been read, 20000 by default. Before 0.8 the filter applies to the candidates only: fewer than `k` rows may
  come back.
- A search sets those two for its own statement. Inside a transaction of yours they last until its end.
- An embedding of zeros is not in a cosine index: a search through the index does not return it.
- On a table that already holds many rows, `init()` builds the missing indexes with the writes blocked.
- `init()` sends a statement again when a parallel start created the same object first. Do not run it in an open
  transaction: there the first failure ends the transaction.

## Transfer / Upload (Tus.io)
| Property | Default Limit | Minimum |
|----------|---------------|---------|
| `partSize` (S3) | 8 MB (`8 * 1024 * 1024`) | 5 MB |
| `maxSize`  | None: required, in bytes; `0` is no limit | 0 |

- Without `allowedOrigins` a page of any origin may upload where nothing in front answers CORS. Mounted by
  `@volcanicminds/backend`, the backend's policy decides and the option is not read.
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
