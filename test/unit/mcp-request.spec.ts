import { once } from 'node:events'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect } from 'expect'
import { injectCaller, toWebRequest, originsFromList } from '../../lib/mcp/index.js'
import type { InjectOptions, InjectedResponse, IncomingWebRequest } from '../../lib/mcp/request.js'

describe('MCP injectCaller', () => {
  function request(headers: Record<string, string | string[] | undefined>, answer: Partial<InjectedResponse> = {}) {
    const injected: InjectOptions[] = []
    const inject = async (options: InjectOptions): Promise<InjectedResponse> => {
      injected.push(options)
      return { statusCode: 200, headers: {}, body: '', json: () => JSON.parse(answer.body ?? ''), ...answer }
    }
    return { request: { headers, ip: '203.0.113.7', server: { inject } }, injected }
  }

  it('forwards the credentials of the request and nothing else of it', async () => {
    const { request: req, injected } = request({
      cookie: 'session=1',
      authorization: 'Bearer t',
      'x-forwarded-for': '10.0.0.1',
      origin: 'https://x.test'
    })
    const { signal } = new AbortController()
    await injectCaller(req)({ method: 'POST', path: '/orders', query: { dry: '1' }, body: { a: 1 } }, { signal })
    expect(injected).toEqual([
      {
        method: 'POST',
        url: '/orders',
        query: { dry: '1' },
        payload: { a: 1 },
        headers: { cookie: 'session=1', authorization: 'Bearer t' },
        remoteAddress: '203.0.113.7',
        signal
      }
    ])
  })

  it('sends no credential header the request did not have', async () => {
    const { request: req, injected } = request({ 'x-api-key': 'k' })
    await injectCaller(req)({ method: 'GET', path: '/me' })
    expect(injected[0].headers).toEqual({})
  })

  it('answers with the parsed JSON, the text, or null', async () => {
    const answer = (type: string | undefined, body: string, statusCode = 200) =>
      injectCaller(request({}, { statusCode, headers: { 'content-type': type }, body }).request)({ method: 'GET', path: '/' })
    expect(await answer('application/json; charset=utf-8', '{"code":"X"}', 403)).toEqual({ status: 403, body: { code: 'X' } })
    expect(await answer('text/plain', 'hi')).toEqual({ status: 200, body: 'hi' })
    expect(await answer(undefined, '', 204)).toEqual({ status: 204, body: null })
  })
})

describe('MCP toWebRequest', () => {
  let server: http.Server
  let port: number
  let handle: (request: IncomingWebRequest, res: http.ServerResponse) => void

  // A real connection, with the members a Fastify request adds on top of the raw one.
  before(async () => {
    server = http.createServer(async (raw, res) => {
      await once(raw.resume(), 'end') // as a framework that has parsed the body
      const { headers, method = '', url = '' } = raw
      handle({ headers, method, url, protocol: 'http', host: headers.host ?? '', raw }, res)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as AddressInfo).port
  })
  after(() => {
    server.closeAllConnections()
    server.close()
  })

  const post = (agent: http.Agent, headers: http.OutgoingHttpHeaders = {}) =>
    http.request({ port, host: '127.0.0.1', method: 'POST', path: '/mcp?a=1', agent, headers })

  it('carries url, method and headers, without the credentials and the message framing', async () => {
    let web: Request | undefined
    handle = (request, res) => {
      web = toWebRequest(request)
      res.end()
    }
    const agent = new http.Agent()
    await new Promise<void>((resolve, reject) => {
      const headers = { cookie: 'session=1', authorization: 'Bearer t', origin: 'https://x.test', 'content-type': 'application/json' }
      post(agent, headers).on('response', (res) => res.resume().on('end', resolve)).on('error', reject).end('{}')
    })
    expect(web?.method).toBe('POST')
    expect(web?.url).toBe(`http://127.0.0.1:${port}/mcp?a=1`)
    expect(Object.fromEntries(web?.headers ?? [])).toEqual({ origin: 'https://x.test', 'content-type': 'application/json' })
  })

  it('aborts when the client goes away before the answer, and not before', async () => {
    const received = new Promise<Request>((resolve) => {
      handle = (request) => resolve(toWebRequest(request))
    })
    const client = post(new http.Agent())
    client.on('error', () => {}) // the hang-up below
    client.end('{}')
    const { signal } = await received
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(signal.aborted).toBe(false)

    const aborted = new Promise((resolve) => signal.addEventListener('abort', resolve))
    client.destroy()
    await aborted
  })

  it('listens once to a connection that carries many requests', async () => {
    const listeners: number[] = []
    handle = (request, res) => {
      toWebRequest(request)
      listeners.push((request.raw as http.IncomingMessage).socket.listenerCount('close'))
      res.end()
    }
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
    for (let i = 0; i < 3; i++) {
      await new Promise<void>((resolve, reject) => {
        post(agent).on('response', (res) => res.resume().on('end', resolve)).on('error', reject).end('{}')
      })
    }
    agent.destroy()
    expect(new Set(listeners).size).toBe(1)
  })

  it('is born aborted on a connection that has closed', () => {
    const raw = { socket: { destroyed: true, once: () => undefined } }
    const web = toWebRequest({ headers: {}, method: 'GET', url: '/mcp', protocol: 'https', host: 'x.test', raw })
    expect(web.signal.aborted).toBe(true)
  })
})

describe('MCP originsFromList', () => {
  it('splits on commas, without blanks and without *', () => {
    expect(originsFromList(' https://a.test, ,https://b.test:8443,*,')).toEqual(['https://a.test', 'https://b.test:8443'])
  })

  it('admits nobody for a list that is missing, empty or only *', () => {
    for (const text of [undefined, '', '*']) expect(originsFromList(text)).toEqual([])
  })
})
