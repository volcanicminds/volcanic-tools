import type { Transporter, SendMailOptions } from 'nodemailer'
import { wholeNumber } from '../util/number.js'
import { requirePeer } from '../util/peer.js'
import { report } from '../util/report.js'

const nodemailer = requirePeer<typeof import('nodemailer')>('nodemailer', '@volcanicminds/tools/mailer', 'nodemailer@10')

export interface MailerConfig {
  host: string
  port: number
  secure?: boolean // true for 465, false for other ports
  /**
   * Refuse to go on when the server does not upgrade the connection with STARTTLS. Default: true with
   * `auth` on a connection that is not `secure`, so the password never travels in clear.
   */
  requireTLS?: boolean
  auth?: {
    user: string
    pass: string
  }
  defaultFrom?: string
  defaultReplyTo?: string
  tls?: {
    rejectUnauthorized?: boolean
    ciphers?: string
  }
  pool?: boolean // keep the connections open between messages, default false
  connectionTimeout?: number // ms to connect, default 10000
  greetingTimeout?: number // ms to the server's greeting, default 10000
  socketTimeout?: number // ms of silence on an open connection, default 30000
  /**
   * Let a message take content from a file or a URL (an attachment's `path`). Default false: a path that
   * comes from a request would mail any file the process can read.
   */
  allowFileAndUrlAccess?: boolean
}

export interface MailAttachment {
  filename: string
  content?: string | Buffer
  path?: string // a file or a URL: needs `allowFileAndUrlAccess` in the config, the send fails without it
  contentType?: string
  cid?: string
}

export interface MailOptions {
  to: string | string[]
  subject: string
  html: string
  text?: string // If not provided, it will be generated from html
  from?: string
  cc?: string | string[]
  bcc?: string | string[]
  replyTo?: string
  attachments?: MailAttachment[]
}

const MAX_TIMEOUT = 2 ** 31 - 1 // a Node timer set beyond it fires at once

const NAME_REGEX = /^<(\/?[a-z][a-z0-9]*)/i
const HREF_REGEX = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i
const ENTITY_REGEX = /&(?:amp|lt|gt|quot|#39|nbsp);/g

const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&nbsp;': ' '
}

// One pass: '&amp;lt;' is the text '&lt;', not '<'.
function decodeEntities(text: string): string {
  return text.replace(ENTITY_REGEX, (entity) => ENTITIES[entity] ?? entity)
}

/** A link as `text (url)`, still encoded; only the url when the text says nothing else. */
function linkToText(content: string, href: string): string {
  const url = href.trim().replace(/^mailto:/i, '')
  const text = content.trim()
  return !text || decodeEntities(text) === decodeEntities(url) ? url : `${text} (${url})`
}

/**
 * The plain text fallback of an HTML body, in one pass over its tags: a pattern that looks for the end of
 * an element from each of its starts takes time squared on a body that opens many and closes none, and
 * the process serves nobody else meanwhile.
 */
function toPlainText(html: string): string {
  const tags = /<[^>]*>?/g
  const parts: string[] = []
  let link: { href: string; at: number } | undefined
  let from = 0

  const endLink = () => {
    if (link) parts.push(linkToText(parts.splice(link.at).join(''), link.href))
    link = undefined
  }

  for (let tag = tags.exec(html); tag; tag = tags.exec(html)) {
    parts.push(html.slice(from, tag.index))
    from = tags.lastIndex
    const name = NAME_REGEX.exec(tag[0])?.[1]?.toLowerCase()
    if (name === 'title' || name === 'style' || name === 'script') {
      // What a reader never sees. Its end is looked for by name, as the content may hold a '<' of its own;
      // without one it hides the rest, as in a browser.
      const end = new RegExp(`</${name}\\s*>`, 'gi')
      end.lastIndex = from
      from = tags.lastIndex = end.test(html) ? end.lastIndex : html.length
    } else if (name === 'a') {
      endLink()
      const href = HREF_REGEX.exec(tag[0])
      if (href) link = { href: href[1] ?? href[2] ?? href[3] ?? '', at: parts.length }
    } else if (name === '/a') {
      endLink()
    } else if (name === 'br') {
      parts.push('\n')
    } else if (name === '/p') {
      parts.push('\n\n')
    }
  }
  parts.push(html.slice(from))
  endLink()
  // Last, or an encoded '<' would be read as the start of a tag.
  return decodeEntities(parts.join('')).trim()
}

function timeout(name: string, value: number): number {
  // From 1: nodemailer reads 0 as "not set" and falls back to its own minutes.
  return wholeNumber(`Mailer: \`${name}\``, value, 'milliseconds', 1, MAX_TIMEOUT)
}

/**
 * Mailer class wrapper around nodemailer.

 * Designed to be tree-shakeable and configuration-driven without relying on process.env directly.
 */
export class Mailer {
  private transporter: Transporter
  private defaultFrom?: string
  private defaultReplyTo?: string

  constructor(config: MailerConfig) {
    this.defaultFrom = config.defaultFrom
    this.defaultReplyTo = config.defaultReplyTo

    const secure = config.secure ?? config.port === 465 // Default secure if port is 465
    const closed = !config.allowFileAndUrlAccess

    this.transporter = nodemailer.createTransport({
      host: config.host,
      port: config.port,
      secure,
      requireTLS: config.requireTLS ?? (!secure && config.auth !== undefined),
      pool: config.pool,
      connectionTimeout: timeout('connectionTimeout', config.connectionTimeout ?? 10_000),
      greetingTimeout: timeout('greetingTimeout', config.greetingTimeout ?? 10_000),
      socketTimeout: timeout('socketTimeout', config.socketTimeout ?? 30_000),
      disableFileAccess: closed,
      disableUrlAccess: closed,
      auth: config.auth
        ? {
            user: config.auth.user,
            pass: config.auth.pass
          }
        : undefined,
      tls: config.tls
    })
  }

  /**
   * Sends an email.
   * @param options Mail options including to, subject, html, etc.
   * @returns The info object from nodemailer.
   * @throws `Failed to send email`, with nodemailer's error as `cause`. The message names no address, so
   * it can go to a log or a client; the cause may name them.
   */
  public async send(options: MailOptions): Promise<unknown> {
    const from = options.from || this.defaultFrom
    const replyTo = options.replyTo || this.defaultReplyTo

    if (!from) {
      throw new Error('Email "from" address is required (either in options or config.defaultFrom)')
    }

    const mailPayload: SendMailOptions = {
      from,
      to: options.to,
      subject: options.subject,
      html: options.html,
      text: options.text || toPlainText(options.html ?? ''),
      attachments: options.attachments
    }

    if (options.cc) {
      mailPayload.cc = options.cc
    }

    if (options.bcc) {
      mailPayload.bcc = options.bcc
    }

    if (replyTo) {
      mailPayload.replyTo = replyTo
    }

    try {
      const info = await this.transporter.sendMail(mailPayload)
      return info
    } catch (cause: unknown) {
      throw new Error('Failed to send email', { cause })
    }
  }

  /**
   * Verifies the connection configuration.
   */
  public async verifyConnection(): Promise<boolean> {
    try {
      await this.transporter.verify()
      return true
    } catch (error) {
      report('Mailer connection verification failed', error)
      return false
    }
  }
}
