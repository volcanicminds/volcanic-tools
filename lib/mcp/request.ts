import type { ApiCaller, ApiMethod } from '../ai/tool.js'

// The glue between a route and the MCP handler. The request is typed by the members read here, which a
// Fastify 5 request has, so nothing of Fastify is imported.

type RequestHeaders = Record<string, string | string[] | undefined>

export interface InjectOptions {
  method: ApiMethod
  url: string
  query?: Record<string, string>
  payload?: object
  headers: Record<string, string>
  remoteAddress: string
  signal?: AbortSignal
}

export interface InjectedResponse {
  statusCode: number
  headers: Record<string, unknown>
  body: string
  json(): unknown
}

/** What `injectCaller` reads of a Fastify request. */
export interface InjectableRequest {
  headers: RequestHeaders
  ip: string
  server: { inject(options: InjectOptions): Promise<InjectedResponse> }
}

/** What `toWebRequest` reads of a Fastify request. */
export interface IncomingWebRequest {
  headers: RequestHeaders
  method: string
  url: string
  protocol: string
  host: string
  raw: { socket: ClientSocket }
}

export interface ClientSocket {
  destroyed?: boolean
  once(event: 'close', listener: () => void): unknown
}

// The credential headers, and only those: the API call must not depend on anything else the
// assistant's request carried.
const CREDENTIALS = ['cookie', 'authorization'] as const

/** The API as the person behind `request`: their cookie or Authorization header, through `server.inject`. */
export function injectCaller(request: InjectableRequest): ApiCaller {
  const headers: Record<string, string> = {}
  for (const name of CREDENTIALS) {
    const value = request.headers[name]
    if (typeof value === 'string') headers[name] = value
  }
  return async ({ method, path, query, body }, { signal } = {}) => {
    const response = await request.server.inject({
      method,
      url: path,
      query,
      payload: body as object | undefined,
      headers,
      // Logs, tracking and rate limits see the assistant's address, not the loopback of inject.
      remoteAddress: request.ip,
      signal
    })
    const json = String(response.headers['content-type'] ?? '').startsWith('application/json')
    return { status: response.statusCode, body: json ? response.json() : response.body || null }
  }
}

// The credentials go to `injectCaller`, so the MCP server never holds one; the length and hop-by-hop
// headers described the message the framework already read, and the host is in the URL.
const NOT_FORWARDED = new Set(['cookie', 'authorization', 'host', 'content-length', 'transfer-encoding', 'connection'])

/**
 * The request as the web-standard `Request` the MCP handler takes; the body travels as `parsedBody`. Its
 * signal aborts when the client's connection closes.
 */
export function toWebRequest(request: IncomingWebRequest): Request {
  const headers = new Headers()
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined || NOT_FORWARDED.has(name)) continue
    headers.set(name, Array.isArray(value) ? value.join(', ') : value)
  }
  return new Request(new URL(request.url, `${request.protocol}://${request.host}`), {
    method: request.method,
    headers,
    signal: disconnection(request.raw.socket)
  })
}

const disconnections = new WeakMap<ClientSocket, AbortSignal>()

// The socket, because the request's own 'close' (and the `signal` Fastify derives from it) comes as soon
// as its body has been read. One listener for each socket: a kept-alive one carries many requests.
function disconnection(socket: ClientSocket): AbortSignal {
  if (socket.destroyed) return AbortSignal.abort()
  let signal = disconnections.get(socket)
  if (!signal) {
    const controller = new AbortController()
    socket.once('close', () => controller.abort())
    signal = controller.signal
    disconnections.set(socket, signal)
  }
  return signal
}

/**
 * The origins of a comma separated list, such as `CORS_ORIGINS`, for `allowedOrigins`. Blanks go, and so
 * does `*`, which is not an origin: a list that holds nothing else admits no browser.
 */
export function originsFromList(text: string | undefined): string[] {
  return (text ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin !== '' && origin !== '*')
}
