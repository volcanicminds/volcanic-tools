[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![opensource](https://img.shields.io/badge/open-source-blue)](https://en.wikipedia.org/wiki/Open_source)
[![volcanic-typeorm](https://img.shields.io/badge/volcanic-minds-orange)](https://github.com/volcanicminds/volcanic-typeorm)
[![npm](https://img.shields.io/badge/package-npm-white)](https://www.npmjs.com/package/@volcanicminds/tools)

# volcanic-tools

Tools for the volcanic (minds) backend. This library provides a collection of modular utilities designed to be tree-shakeable.

## Installation

```bash
npm install @volcanicminds/tools
```

The packages a module works with are optional peers: install those of the modules you import, and no
other. A module whose package is missing stops with an error that says what to install.

| Module | Packages |
| --- | --- |
| `/mailer` | `nodemailer@10` |
| `/mfa` | `otpauth@9 qrcode@1` |
| `/storage` | `@aws-sdk/client-s3@3 @aws-sdk/lib-storage@3 @aws-sdk/s3-request-presigner@3` |
| `/transfer`, files on disk | `@tus/server@2 @tus/file-store@2` |
| `/transfer`, files on S3 | `@tus/server@2 @tus/s3-store@2` |
| `/ai` | `ai@7 zod@4` and the package of the provider, see [AI module](#ai-module) |
| `/mcp` | `@modelcontextprotocol/server@2 zod@4` |
| `/logger` | none |

## Requirements

- Node.js >= 26.x
- ESM project (`"type": "module"`)

## How to upgrade packages

```bash
npm run upgrade-deps
```

## Documentation

For detailed information about hardcoded limits, default configuration values (e.g., AI concurrency, chunk sizes, token window), and advanced setup, please refer to the [`docs/`](./docs) folder:
- [Configuration & Limits](./docs/limits.md)

## Usage

Each module has its own subpath. The root exports only the ones that load with no optional peer installed, as
the namespaces `log`, `ai` and `mcp`.

```typescript
import * as mfa from '@volcanicminds/tools/mfa'
import { Mailer } from '@volcanicminds/tools/mailer'
import * as logger from '@volcanicminds/tools/logger'
import { StorageManager } from '@volcanicminds/tools/storage'
import { TransferManager } from '@volcanicminds/tools/transfer'
import { createEmbedder, embedText, PgVectorStore } from '@volcanicminds/tools/ai'
```

---

## Features

### MFA (Multi-Factor Authentication)

Utilities for generating secrets, QR codes, and verifying TOTP tokens based on `otpauth`.

```typescript
import * as mfa from '@volcanicminds/tools/mfa'

// 1. Generate a generic base32 secret (Optional, useful if you need to store it before setup)
const secret = mfa.generateSecret()

// 2. Generate Setup Details for the User (returns secret, otpauth URI, and QR Code Data URL)
// If secret is omitted, a new one is generated automatically.
const setup = await mfa.generateSetupDetails('MyApp', 'user@example.com', secret)

console.log(setup.secret) // Save this to DB
console.log(setup.qrCode) // Send this to Frontend to display QR

// 3. Verify a Token provided by the user
const userToken = '123456' // From input
const isValid = mfa.verifyToken(userToken, setup.secret)

if (isValid) {
  // Proceed with login/action
}

// 4. Generate a valid token (Useful for testing or recovery codes)
const currentToken = mfa.generateToken(setup.secret)
```

---

### Mailer

A wrapper around `nodemailer` designed for simplicity and configuration injection. It writes the text body from the HTML one when it is missing.

#### Configuration & Initialization

```typescript
import { Mailer } from '@volcanicminds/tools/mailer'

// Initialize with a config object (not bound to process.env)
const mailer = new Mailer({
  host: 'smtp.example.com',
  port: 587,
  secure: false, // true for 465, false for other ports
  auth: {
    user: 'my-user',
    pass: 'my-password'
  },
  defaultFrom: '"My Service" <noreply@example.com>', // Optional: used if not specified in send()
  defaultReplyTo: 'support@example.com' // Optional
})

// Optional: Verify connection on startup
const isConnected = await mailer.verifyConnection()
if (isConnected) console.log('SMTP Ready')
```

- **TLS:** with `auth` on a connection that is not `secure`, `requireTLS` is on: a server that offers no STARTTLS
  gets no password, and the send fails. A relay in clear on a trusted network needs `requireTLS: false`.
- **Timeouts:** `connectionTimeout` and `greetingTimeout` are 10 seconds, `socketTimeout` 30, all in milliseconds.
- **Pool:** `pool: true` keeps the connections open between messages.
- **Files and URLs:** a message cannot take content from a file or a URL, so an attachment with a `path` makes the
  send fail. `allowFileAndUrlAccess: true` opens both: never pass a `path` that comes from a request.

#### Sending Emails

```typescript
try {
  const info = await mailer.send({
    // Optional if defaultFrom is set in config, otherwise Mandatory
    from: '"Support Team" <support@example.com>',

    to: 'user@destination.com', // Can be a string or array of strings
    cc: ['manager@destination.com'],
    subject: 'Welcome to Volcanic Tools',

    // Text version is automatically generated from HTML if omitted: a link becomes
    // `text (url)`, <br> a newline, and the tags go.
    text: 'Hello, World! Welcome aboard.',
    html: '<p>Hello, <strong>World</strong>!<br/>Welcome aboard.</p>',

    attachments: [
      {
        filename: 'license.txt',
        content: 'MIT License...'
      }
    ]
  })

  console.log('Message sent: %s', info.messageId)
} catch (error) {
  // 'Failed to send email', without the address; what nodemailer raised is in error.cause
  console.error(error)
}
```

---

### Logging

Use Pino logger wrapper if in your project you have a `global.log` with a valid instance.

```typescript
import * as log from '@volcanicminds/tools/logger'

log.info('Application started')
log.error({ err: new Error('Oops') }, 'Something went wrong')
```

---

### Storage (S3, MinIO)

File operations on one bucket of any S3 compatible storage, AWS S3 and MinIO included, on the AWS SDK v3.

```typescript
import { StorageManager } from '@volcanicminds/tools/storage'

const storage = new StorageManager({
  endPoint: 'minio.example.com',
  port: 9000, // default the one of the scheme
  useSSL: true, // the default; false for a local MinIO over http
  accessKey: 'minioadmin',
  secretKey: 'minioadmin',
  bucket: 'my-bucket', // created by the first upload when missing
  region: 'us-east-1', // the default
  pathStyle: true, // the default; false puts the bucket in the host name
  partSize: 16 * 1024 * 1024 // the default: the bytes of each part of a stream, 5 MiB or more
})

// Check connection
const isConnected = await storage.verifyConnection() // true/false

// Upload a file: a Buffer, a string (the content, not a path) or a stream of any length
const info = await storage.uploadFile('folder/image.png', fileBuffer, {
  contentType: 'image/png',
  metadata: { owner: '123' } // user metadata, sent as x-amz-meta-owner
})
console.log('ETag:', info.etag)

await storage.uploadFile('folder/video.mp4', createReadStream('./video.mp4'), {
  contentType: 'video/mp4',
  signal: AbortSignal.timeout(10 * 60 * 1000) // gives it up, and leaves nothing of it in the bucket
})

// Signed URLs, for a browser that goes straight to the storage: 15 minutes unless told otherwise, 7 days at most
const downloadUrl = await storage.getFileUrl('folder/image.png', { expiry: 3600 })
const uploadUrl = await storage.getUploadUrl('folder/new-image.png', {
  contentType: 'image/png', // the PUT must send this type
  size: 20480 // and exactly these bytes
})

// Check existence, read
const exists = await storage.fileExists('folder/image.png')
const { size, contentType, lastModified } = await storage.getFileStat('folder/image.png')
const stream = await storage.getFileStream('folder/image.png')

// Delete
await storage.deleteFile('folder/image.png')
await storage.deleteFiles(['a.txt', 'b.txt']) // rejects when S3 refused some: the error's `cause` lists them
```

A stream is sent two parts at a time, so its length does not matter to the memory of the process. A signed upload URL
with no `contentType` and no `size` takes any file: give both whenever you know them. The permissions each method
needs are in [`llms.txt`](./llms.txt).

---

### Transfer (Resumable Uploads - Tus.io)

A wrapper around `@tus/server` to implement resumable file uploads (standard protocol). Supports both local filesystem and S3 backends.

#### Initialization

```typescript
import { TransferManager } from '@volcanicminds/tools/transfer'

const transfer = new TransferManager({
  driver: 'local', // or 's3'
  path: '/files', // The HTTP endpoint path (e.g. http://localhost:3000/files)
  maxSize: 10 * 1024 * 1024 * 1024, // 10 GB for one upload; required, 0 is no limit
  canCreate: async (owner, uploadLength) => hasRoomFor(owner, uploadLength), // your quota (optional): anything but true answers 413
  expireAfterMs: 24 * 60 * 60 * 1000, // unfinished uploads go after a day (the default); 0 keeps them
  expireFinishedAfterMs: 0, // finished uploads are kept (the default); set it if you move each one elsewhere

  // If driver is 'local'
  local: {
    directory: './uploads'
  },

  // If driver is 's3'
  s3: {
    bucket: 'uploads',
    prefix: 'tus/', // before every key (default none), when the bucket holds other things too
    endPoint: 'minio.example.com',
    useSSL: true, // the default; false for a local MinIO over http
    accessKey: '...',
    secretKey: '...',
    partSize: 8 * 1024 * 1024 // 8MB chunks
  }
})
```

Two requests are kept off the same upload by a lock in the memory of the process. With several instances on one
store, pass a `locker` they share (a `Locker` of `@tus/server`), or have the balancer send every request for an
upload to the same instance.

#### With @volcanicminds/backend

`TransferManager` implements the backend's `TransferManagement`: inject it as it is, and the backend
mounts the endpoint at `getPath()`.

```typescript
await startServer({ ...layer, transferManager: transfer })
```

The backend serves authenticated requests. One that carries no credential gets 401, unless the
check given to `setAnonymousAccess` answers `true` for it, a signed upload link for instance:

```typescript
transfer.setAnonymousAccess((req) => verifyUploadSignature(req.headers['x-upload-signature']))
```

A page on another origin uploads when the backend's CORS policy (`CORS_ORIGINS`) lets it, as on every other
route: there is nothing to configure here.

`setValidator` is a different gate: it runs inside tus on every request that creates an upload or reaches one,
with the web `Request` tus builds and the upload's id, and a validator that throws refuses the request. Throw an
object with a `status_code` and a `body` to choose the answer: any other error answers a fixed text and, with no
`status_code`, 500 and a line in the log.

Each upload belongs to whoever created it: the backend passes the request's subject to `handle`, and
an upload bound to one subject answers 404 to every other, as if it did not exist. An upload left
unfinished is deleted after `expireAfterMs`, a finished one after `expireFinishedAfterMs` from its last
byte when you set it; the manager sweeps on its own. `cleanUpExpired()` and `removeOwned(owns)` go on past an
upload the store refuses to delete, and reject at the end with an `AggregateError` that names each one left.

#### Integration with Fastify/Node Key

The `transfer` instance exposes a standard Node.js request handler (`handle`). You can use it within a Fastify route or raw Node server.

```typescript
// Fastify 5, with the uploads in a scope of their own
await fastify.register(async (uploads) => {
  // tus reads the body itself: Fastify must leave it in the socket
  uploads.addContentTypeParser('application/offset+octet-stream', (_req, _payload, done) => done(null))
  // Your authentication: it refuses the request, or sets req.user
  uploads.addHook('onRequest', authenticate)

  const serve = async (req, reply) => {
    // The raw request and response, and the owner the upload is bound to
    await transfer.handle(req.raw, reply.raw, req.user.id)
    // tus has answered: Fastify sends nothing
    reply.hijack()
  }
  uploads.all('/files', serve) // creates an upload
  uploads.all('/files/*', serve) // the upload itself
})
```

Call `reply.hijack()` after `handle`, not before: on a hijacked reply Fastify answers for no error, and a `handle`
that rejects would leave the client waiting. `@volcanicminds/backend` mounts the endpoint by itself.

On its own the endpoint answers CORS itself, to any origin: `allowedOrigins` (a list, or a function) limits it,
and `allowedCredentials: true` lets those pages send cookies. A server with a CORS policy of its own sets its
headers on the raw response and calls `transfer.handle(req.raw, reply.raw, owner, { cors: 'host' })`: tus then
adds none.

#### Events

You can listen for upload lifecycle events. Each hook gets the upload (its id alone on terminate) and the web
`Request` tus built from the Node one; finish and terminate also get the web `Response`. A hook can be
asynchronous, but tus does not wait for it: one that throws or rejects is logged, and the upload stands.

```typescript
transfer.onUploadCreate((upload, req) => {
  console.log('Upload started:', upload.id, req.headers.get('user-agent'))
})

transfer.onUploadFinish((upload, req, res) => {
  console.log('Upload finished:', upload.id)
})

transfer.onUploadTerminate((id) => {
  console.log('Upload deleted:', id)
})
```

### AI module

The AI module wires the [AI SDK](https://ai-sdk.dev) (version 7): models from a config or the environment, and
agents that are the SDK's own `ToolLoopAgent`.

**Features:**

- **Unified Model Factory:** Create models with `createModel` supporting OpenAI, Mistral, Ollama, Anthropic, Google.
  The configured `apiKey` and `baseUrl` win over the provider's own environment variable.
- **Environment Variable Fallback:** Automatically uses `AI_PROVIDER`, `OPENAI_API_KEY`, etc. if no config is provided.
- **Agents:** `createAgent` returns the AI SDK's `ToolLoopAgent` as it is. The model may be a config; the agent's
  `name` becomes its `id` and the `functionId` of its telemetry, so its spans are grouped by agent. Every other
  setting (`instructions`, `tools`, `stopWhen`, `prepareCall`, `telemetry`) is the SDK's, except with tools from
  `defineTool`: then the caller comes with each call (see below).
- **Tools:** `defineTool` defines a tool once, for the AI SDK (`toAiTools`) and for an MCP server
  (`@volcanicminds/tools/mcp`), acting as the person using it (see below).
- **Telemetry:** with `@ai-sdk/otel` installed, AI calls are traced over OpenTelemetry, without their content
  unless asked for (see below).
- **Concurrency Guard:** Manage concurrent AI requests per provider to avoid rate limits.
- **Embeddings:** `createEmbedder` / `embedText` / `embedTexts` produce vectors (OpenAI, Mistral, Google, Ollama), parametrizable via config or env.
- **Vector store:** `PgVectorStore`, an engine‑agnostic pgvector helper that runs identically on real Postgres and embedded PGlite.

**Usage:**

```typescript
import { tool } from 'ai'
import { z } from 'zod'
import { createModel, createAgent, ConcurrencyGuard } from '@volcanicminds/tools/ai'

// 1. Create a Model (uses Env vars by default)
const model = await createModel()

// 2. Create an Agent: the AI SDK's ToolLoopAgent
const agent = await createAgent({
  name: 'auditor',
  instructions: 'You are an auditor.',
  model, // or a config: { provider: 'openai', model: '<model-id>' }
  tools: {
    invoice: tool({
      description: 'An invoice by number',
      inputSchema: z.object({ number: z.string() }),
      execute: async ({ number }) => findInvoice(number)
    })
  }
})
const { text } = await agent.generate({ prompt: 'Check invoice 42' })

// 3. Concurrency Control
const guard = new ConcurrencyGuard()
await guard.run('openai', () => agent.generate({ prompt: 'Check invoice 42' }))
```

`run` gives the slot back when its promise settles. A stream outlives that promise, so it takes the slot with
`acquire`, which resolves with the function that releases it, and gives it back when the stream is over:

```typescript
const release = await guard.acquire('openai', { signal }) // signal: aborts when the client goes away
try {
  const result = streamText({ model, prompt, abortSignal: signal })
  for await (const text of result.textStream) send(text)
} finally {
  release() // calling it twice is harmless
}
```

Where the response is handed to the framework and nobody loops over it, release from the callbacks of `streamText`
and from the signal, because no callback runs for a stream that nobody reads, not even when it aborts:

```typescript
const release = await guard.acquire('openai', { signal })
signal.addEventListener('abort', release, { once: true })
const result = streamText({ model, prompt, abortSignal: signal, onEnd: release, onError: release, onAbort: release })
```

A call waiting in the queue leaves it when `signal` aborts. Limits are whole numbers from 1, and 100 calls may wait
for each provider (`new ConcurrencyGuard({ ollama: 1 }, { maxQueueSize: 20 })`).

**Installation:**

The AI module needs `ai` (version 7), which asks for `zod` as its own peer. Both are optional peers of this
package, so the other modules install without them:

```bash
npm install ai zod
```

And the provider SDKs you need (version 4).

_Example for OpenAI:_

```bash
npm install @ai-sdk/openai
```

_Example for Anthropic:_

```bash
npm install @ai-sdk/anthropic
```

_Example for Google (Gemini):_

```bash
npm install @ai-sdk/google
```

_Example for Ollama:_

```bash
npm install ai-sdk-ollama
```

**Telemetry (OpenTelemetry):**

Installing `@ai-sdk/otel` turns it on: the first call of this module (`createModel`, `createEmbedder`,
`createAgent`, `embedText`, `embedTexts`) registers the AI SDK's OpenTelemetry integration, once per process. The
spans go to the tracer provider already running, the one `@volcanicminds/backend` starts from the `OTEL_*`
variables for instance: one per agent run, per step, per model call and per tool call, with the agent's name in
`gen_ai.agent.name`.

```bash
npm install @ai-sdk/otel
```

| Variable | Effect | Default |
| --- | --- | --- |
| `AI_TELEMETRY` | `false` registers nothing | on, when `@ai-sdk/otel` is installed |
| `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT` | `true` records prompts, instructions, responses, tool arguments and results, embedded texts | `false` |

Content stays out of the spans by default, because prompts and responses may carry personal data. A call's own
setting wins over the variable, for one agent:

```typescript
const agent = await createAgent({ name: 'auditor', model, telemetry: { recordInputs: true } })
```

Things to know:

- The registry is process-wide: from the first call on, every AI SDK call is traced, including the ones the
  application makes directly with `generateText` or `embed`, with the same default on content. Calls made before
  it are not.
- An application that registers the integration itself (`registerTelemetry(new OpenTelemetry())` from `ai`) keeps
  it: this module adds none, so the spans do not come twice. Register it before the first call of this module,
  and the content default above no longer applies: the SDK's does, which records it.
- `@ai-sdk/otel` pins `ai` to its own exact version: with another `ai` 7 release the application gets a second
  copy of `ai` in `node_modules`. It works, because the registry lives on `globalThis`, but it weighs.

### Tools for agents and MCP

A tool is defined once with `defineTool` and served by two adapters: `toAiTools` builds an AI SDK tool set,
`createMcpHandler` (subpath `@volcanicminds/tools/mcp`) an MCP server for an external assistant. A tool
reaches the application only through `call`, its API with the credential of the person using the tool, so it sees
what that person would see. The application writes the caller per request:

```typescript
import { generateText } from 'ai'
import { z } from 'zod'
import { defineTool, toAiTools, callerContext, type ApiCaller } from '@volcanicminds/tools/ai'

const listVehicles = defineTool({
  name: 'list_vehicles',
  description: 'Vehicles on sale, newest first',
  input: z.object({ brand: z.string().optional() }),
  execute: (input, { call }) => call({ method: 'GET', path: '/vehicles', query: input.brand ? { brand: input.brand } : {} })
})
const tools = [listVehicles] as const
const aiTools = toAiTools(tools) // once, at startup: the tool set holds no identity

// Per request: the API as the person behind it, here over HTTP with their own token. In a Fastify
// route, `injectCaller(req)` of `@volcanicminds/tools/mcp` does it without leaving the process.
const caller: ApiCaller = async ({ method, path, query, body }, { signal } = {}) => {
  const response = await fetch(`${api}${path}?${new URLSearchParams(query)}`, {
    method,
    headers: { authorization, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal
  })
  return { status: response.status, body: await response.json().catch(() => null) }
}
const { text } = await generateText({ model, tools: aiTools, toolsContext: callerContext(tools, caller), prompt })
```

A call without `toolsContext` does not compile; if it runs anyway, it throws an `AI_TypeValidationError` ("No
caller") before any tool runs, because the AI SDK validates the context of every tool.

An agent takes the same tools, and the caller as an option of each call:

```typescript
import { createAgent } from '@volcanicminds/tools/ai'

// Once, at startup: the agent holds nobody's credential.
const assistant = await createAgent({ name: 'sales', model, instructions: 'Answer about the stock.', tools })

// Per request.
const { text } = await assistant.generate({ prompt, options: { caller } })
```

`createAgent` writes the agent's `prepareCall`, which hands the caller to the tools, so a config that sets
`prepareCall`, `callOptionsSchema` or `toolsContext` is refused. A call without `options: { caller }` does not
compile; if it runs anyway, it fails before the model is called. An agent takes tools from `defineTool` (a list) or
SDK tools (a record), not both.

The same tools over MCP, mounted by the application on one of its own authenticated routes:

```typescript
import { createMcpHandler, injectCaller, originsFromList, toWebRequest } from '@volcanicminds/tools/mcp'

const mcp = await createMcpHandler({
  name: 'sales',
  version: '1.0.0',
  tools,
  allowedOrigins: originsFromList(process.env.CORS_ORIGINS), // browsers; a client that sends no Origin always passes
  onError: (error, tool) => log.error({ error, tool })
})

// In the authenticated Fastify 5 route, per request: a web-standard Request in, a Response out.
const response = await mcp.fetch(toWebRequest(req), { caller: injectCaller(req), parsedBody: req.body })
return reply.send(response)
```

The three helpers read a Fastify request without importing Fastify:

- `injectCaller(request)` is an `ApiCaller` through `server.inject`, with the person's `cookie` and `authorization`
  headers and nothing else of the request; the API sees the address of the client.
- `toWebRequest(request)` leaves those two headers out, and its signal aborts when the client's connection closes.
- `originsFromList(text)` splits a comma separated list and drops the blanks and `*`.

Things to know:

- The input schema must be Standard Schema and Standard JSON Schema at once, which both SDKs take as it is. Zod
  4.2 or later is; Zod 3 is not. This package does not install `zod`: the application brings it.
- `call` takes an API path, never a URL; a path that names another host (`//host`, `/\host`) is refused before the
  API is called. A 2xx resolves with the body; anything else throws a `ToolCallError` whose message carries the
  API's `code` (`STEP_UP_REQUIRED: Recent authentication required`).
- Errors: the message of a `ToolError` (and `ToolCallError`) reaches the model or the MCP client as it is. Any
  other error becomes "Tool '<name>' failed", so no internal detail leaks; the original is the error's `cause` for
  the AI SDK and goes to `onError` for MCP. Over MCP an output that JSON cannot write (a cycle, a `bigint`) is such
  an error.
- Abort: when the agent's call aborts (`abortSignal`) or the MCP client goes away, `call` tells the caller through
  its second argument, `{ signal }`. A tool that does other work finds the same `signal` next to `call`.
- The MCP server is stateless Streamable HTTP, built on `createMcpHandler` of `@modelcontextprotocol/server` 2: a
  server per request, with the caller carried to the tools through `AsyncLocalStorage`. It checks no credential:
  the route that mounts it authenticates the request and builds the caller.
- It checks the `Origin`, which the MCP specification (2026-07-28, Streamable HTTP) asks of every server against
  DNS rebinding and the SDK leaves to whoever mounts it: an `Origin` not in `allowedOrigins` gets 403 before any
  tool runs, a request without one passes. Entries are exact origins (`scheme://host[:port]`); `*`, a path or a
  trailing slash stop the handler from being created, and an empty list admits no browser.
- `./mcp` re-exports `defineTool` and the errors, so an MCP server alone does not need `ai`.
  `@volcanicminds/backend` knows nothing about MCP.

```bash
npm install @modelcontextprotocol/server zod
```

### Embeddings & Vector Search (pgvector)

Generate embeddings and run similarity search. The vector store is **engine‑agnostic**: give it any pg‑compatible
`query` executor — a TypeORM `dataSource.query`, an embedded PGlite instance, or a node‑postgres pool — and the
same code runs on a real Postgres (with `pgvector` installed) and on PGlite (with `vector: true`). Everything is
parametrizable via config: provider/model for embeddings, table name, vector `dimensions`, and `distance`
(`cosine` | `l2` | `ip`).

```typescript
import { createEmbedder, embedText, PgVectorStore } from '@volcanicminds/tools/ai'

// 1. Embeddings — provider/model resolved from config or env
//    (AI_EMBEDDING_PROVIDER falls back to AI_PROVIDER; e.g. OPENAI_EMBEDDING_MODEL).
const vector = await embedText('hello world')               // number[]
// const embedder = await createEmbedder({ provider: 'openai', model: 'your-embedding-model' })
// await embedTexts(texts, embedder, { abortSignal, maxRetries: 5, maxParallelCalls: 2 })   // the SDK's own options

// 2. Vector store — works on Postgres or embedded PGlite unchanged
const store = new PgVectorStore({
  query: (sql, params) => dataSource.query(sql, params),     // any pg-compatible executor
  table: 'documents',
  dimensions: 1536,                                          // match your embedding model
  distance: 'cosine',
  // schema: 'tenant_a'                                      // optional, for multi-tenant isolation
})

await store.init()                                          // extension, table and indexes (idempotent)
await store.upsert('doc-1', 'the text', vector, { source: 'docs' })
const matches = await store.search(await embedText('a query'), 5, { metadata: { source: 'docs' } })
//   -> [{ id, content, metadata, distance }, ...] nearest first, only the rows whose metadata contains the filter
```

Things to know:

- `init()` creates an HNSW index for the configured distance, up to 4000 dimensions (above 2000 in half precision,
  which needs pgvector 0.7), and a GIN index on `metadata`. Above 4000 dimensions pgvector has no HNSW index for
  these vectors, so a search reads the whole table.
- The extension goes in the schema `public`, and every statement names its schema: the store works on a connection
  whose `search_path` holds one tenant only. Keep the extension out of the tenants' schemas, because dropping its
  schema drops every vector column of the database: `ALTER EXTENSION vector SET SCHEMA public` moves it.
- A table made for another number of dimensions is refused by `init()`: recreate it.
- `upsertMany` writes 500 rows a statement, checks every embedding before the first one, and keeps the last row of
  a repeated `id`. Each statement is atomic, the whole call is not.
- `k` goes from 1 to 1000. The filter needs pgvector 0.8 to fill `k` when few rows match; see `docs/limits.md`.

**Installation:** the store itself needs only your DB executor. For embeddings install `ai` + a provider SDK
(see below). To back it with embedded PGlite use the backend's `type: 'pglite'` engine (`vector: true`) — see
[`@volcanicminds/backend` docs/PGLITE.md](../volcanic-backend/docs/PGLITE.md).

### Advanced Model Examples

#### 1. Anthropic (Claude)

Configured via Environment Variables:

```bash
AI_PROVIDER=anthropic
ANTHROPIC_API_KEY=sk-ant-...
ANTHROPIC_MODEL=<model-id>
```

Or explicit configuration:

```typescript
const model = await createModel({
  provider: 'anthropic',
  apiKey: 'sk-ant-...',
  model: '<model-id>'
})
```

#### 2. Google (Gemini)

Configured via Environment Variables:

```bash
AI_PROVIDER=google
GOOGLE_API_KEY=AIza...
GOOGLE_MODEL=<model-id>
```

Or explicit configuration:

```typescript
const model = await createModel({
  provider: 'google',
  apiKey: 'AIza...',
  model: '<model-id>'
})
```

#### 3. Ollama (local)

Configured via Environment Variables:

```bash
AI_PROVIDER=ollama
OLLAMA_BASE_URL=http://localhost:11434/api
OLLAMA_MODEL=<model-id>
```

Or explicit configuration:

```typescript
const model = await createModel({
  provider: 'ollama',
  baseUrl: 'http://localhost:11434/api',
  model: '<model-id>'
})
```
