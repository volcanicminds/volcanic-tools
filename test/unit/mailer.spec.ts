/* eslint-disable @typescript-eslint/no-explicit-any */
import net from 'node:net'
import { expect } from 'expect'
import nodemailer from 'nodemailer'
import { Mailer } from '../../lib/mailer/index.js'
import { logged } from '../fixtures/host-log.js'

// We swap the internal transporter for nodemailer's built-in `jsonTransport`,
// which runs the real send pipeline but emits the message as JSON instead of
// hitting an SMTP server. This exercises Mailer's payload mapping & html->text
// fallback without any network.
function makeMailer(overrides: Partial<any> = {}): Mailer {
  const mailer = new Mailer({ host: 'smtp.test', port: 587, defaultFrom: 'from@test.io', ...overrides } as any)
  ;(mailer as any).transporter = nodemailer.createTransport({ jsonTransport: true })
  return mailer
}

async function sent(mailer: Mailer, options: any): Promise<any> {
  const info: any = await mailer.send(options)
  return JSON.parse(info.message) // { from, to, subject, html, text, ... }
}

describe('Mailer', () => {
  it('maps fields and uses defaultFrom', async () => {
    const msg = await sent(makeMailer(), { to: 'a@test.io', subject: 'Hi', html: '<p>Hello</p>' })
    expect(msg.from.address).toBe('from@test.io')
    expect(msg.to[0].address).toBe('a@test.io')
    expect(msg.subject).toBe('Hi')
    expect(msg.html).toBe('<p>Hello</p>')
  })

  it('generates a plain-text fallback from html', async () => {
    const msg = await sent(makeMailer(), {
      to: 'a@test.io',
      subject: 'S',
      html: '<p>Line one</p><p>Line two</p><br>End'
    })
    expect(msg.text).toContain('Line one')
    expect(msg.text).toContain('Line two')
    expect(msg.text).not.toContain('<p>')
  })

  it('keeps an explicit text body when provided', async () => {
    const msg = await sent(makeMailer(), { to: 'a@test.io', subject: 'S', html: '<p>x</p>', text: 'custom' })
    expect(msg.text).toBe('custom')
  })

  describe('plain-text fallback', () => {
    const text = async (html: string) => (await sent(makeMailer(), { to: 'a@test.io', subject: 'S', html })).text

    it('keeps the url of a link next to its text', async () => {
      expect(await text('<p>Click <a class="b" href="https://x.test/r?a=1&amp;b=2"><b>here</b></a>.</p>')).toBe(
        'Click here (https://x.test/r?a=1&b=2).'
      )
      expect(await text("<a href='https://x.test/r'>here</a> <a href=https://x.test/s>there</a>")).toBe(
        'here (https://x.test/r) there (https://x.test/s)'
      )
    })

    it('writes the url once when the link shows it, or shows no text', async () => {
      expect(await text('<a href="https://x.test/?a=1&amp;b=2">https://x.test/?a=1&amp;b=2</a>')).toBe('https://x.test/?a=1&b=2')
      expect(await text('<a href="https://x.test/"><img src="logo.png"></a>')).toBe('https://x.test/')
    })

    it('writes a mailto link without its scheme', async () => {
      expect(await text('<a href="mailto:help@x.test">help@x.test</a>')).toBe('help@x.test')
      expect(await text('<a href="mailto:help@x.test">Help</a>')).toBe('Help (help@x.test)')
    })

    it('leaves out the content of head, style and script, not of header', async () => {
      const html =
        '<head><title>T</title></head><style type="text/css">p { color: red }</style><script>if (a < b) go()</script>' +
        '<header>Top</header><p>Body</p>'
      expect(await text(html)).toBe('TopBody')
    })

    it('hides what an element that is never closed holds, and keeps the text of such a link', async () => {
      expect(await text('<p>Body</p><style>p { color: red }')).toBe('Body')
      expect(await text('<a href="https://x.test/r">one <a href="https://x.test/s">two')).toBe('one (https://x.test/r)two (https://x.test/s)')
    })

    // Time squared would take minutes here: the bound is wide enough for a slow machine.
    for (const unit of ['<style', '<style>', '<a href="', '<a x', '<a href=x>', '</a>', '<']) {
      it(`reads a megabyte of '${unit}' in a time that follows its length`, async () => {
        const start = performance.now()
        await text(unit.repeat(1_000_000 / unit.length))
        expect(performance.now() - start).toBeLessThan(5_000)
      })
    }

    it('decodes the entities once, after the tags are gone', async () => {
      expect(await text('<p>a &lt;b&gt; &amp;lt; &quot;q&quot; it&#39;s&nbsp;5 &amp; 6</p>')).toBe('a <b> &lt; "q" it\'s 5 & 6')
    })
  })

  it('hands array recipients to the transport as arrays', async () => {
    const mailer = makeMailer()
    let payload: any
    ;(mailer as any).transporter = { sendMail: async (mail: any) => (payload = mail) }
    const lists = { to: ['"Doe, Jane" <a@test.io>', 'b@test.io'], cc: ['c@test.io'], bcc: ['d@test.io'] }
    await mailer.send({ ...lists, subject: 'S', html: '<p>x</p>' })
    expect(payload).toMatchObject(lists)
  })

  it('reaches every address of the to / cc / bcc lists', async () => {
    const msg = await sent(makeMailer(), {
      to: ['a@test.io', 'b@test.io'],
      cc: ['c@test.io'],
      bcc: ['d@test.io', 'e@test.io'],
      subject: 'S',
      html: '<p>x</p>'
    })
    expect(msg.to.map((x: any) => x.address)).toEqual(['a@test.io', 'b@test.io'])
    expect(msg.cc.map((x: any) => x.address)).toEqual(['c@test.io'])
    expect(msg.bcc.map((x: any) => x.address)).toEqual(['d@test.io', 'e@test.io'])
  })

  it('applies defaultReplyTo and lets options.from override the default', async () => {
    const msg = await sent(makeMailer({ defaultReplyTo: 'reply@test.io' }), {
      to: 'a@test.io',
      from: 'override@test.io',
      subject: 'S',
      html: '<p>x</p>'
    })
    expect(msg.from.address).toBe('override@test.io')
    expect(msg.replyTo[0].address).toBe('reply@test.io')
  })

  it('throws when no from address is available', async () => {
    const mailer = makeMailer({ defaultFrom: undefined })
    await expect(mailer.send({ to: 'a@test.io', subject: 'S', html: '<p>x</p>' })).rejects.toThrow(/"from" address/)
  })

  it('wraps transport errors as the cause, without the recipient in the message', async () => {
    const mailer = makeMailer()
    const down = new Error('550 a@test.io unknown')
    ;(mailer as any).transporter = { sendMail: async () => Promise.reject(down) }
    const error: any = await mailer.send({ to: 'a@test.io', subject: 'S', html: '<p>x</p>' }).catch((e) => e)
    expect(error.message).toBe('Failed to send email')
    expect(error.cause).toBe(down)
  })

  describe('transport', () => {
    const base = { host: 'smtp.test', port: 587 }
    const auth = { user: 'u', pass: 'p' }
    const options = (config: object) => (new Mailer({ ...base, ...config }) as any).transporter.options

    it('requires TLS when it has credentials for a connection that starts in clear', () => {
      expect(options({ auth }).requireTLS).toBe(true)
      expect(options({}).requireTLS).toBe(false)
      expect(options({ auth, port: 465 })).toMatchObject({ secure: true, requireTLS: false })
      expect(options({ auth, requireTLS: false }).requireTLS).toBe(false)
      expect(options({ requireTLS: true }).requireTLS).toBe(true)
    })

    it('has short timeouts, each configurable, and forwards pool', () => {
      expect(options({})).toMatchObject({ connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 30_000 })
      const own = { connectionTimeout: 1, greetingTimeout: 2, socketTimeout: 3, pool: true }
      expect(options(own)).toMatchObject(own)
    })

    it('refuses a timeout that nodemailer would replace with its own', () => {
      expect(() => new Mailer({ ...base, socketTimeout: 0 })).toThrow(/`socketTimeout` must be a whole number of milliseconds/)
    })

    it('reads no file and no URL, unless the config allows it', async () => {
      const closed = options({})
      expect(closed).toMatchObject({ disableFileAccess: true, disableUrlAccess: true })
      const open = options({ allowFileAndUrlAccess: true })
      expect(open).toMatchObject({ disableFileAccess: false, disableUrlAccess: false })

      const send = ({ disableFileAccess, disableUrlAccess }: any) => {
        const mailer = makeMailer()
        ;(mailer as any).transporter = nodemailer.createTransport({ jsonTransport: true, disableFileAccess, disableUrlAccess } as any)
        const attachments = [{ filename: 'package.json', path: 'package.json' }]
        return sent(mailer, { to: 'a@test.io', subject: 'S', html: '<p>x</p>', attachments })
      }
      await expect(send(closed)).rejects.toThrow('Failed to send email')
      expect((await send(open)).attachments).toHaveLength(1)
    })

    it('sends no credentials to a server that offers no STARTTLS', async () => {
      const commands: string[] = []
      const server = net.createServer((socket) => {
        socket.on('error', () => {})
        socket.write('220 plain.test ESMTP\r\n')
        socket.on('data', (data) => {
          const command = data.toString().trim()
          commands.push(command.split(' ')[0].toUpperCase())
          if (/^EHLO/i.test(command)) socket.write('250-plain.test\r\n250 AUTH PLAIN LOGIN\r\n')
          else if (/^AUTH/i.test(command)) socket.write('235 ok\r\n')
          else socket.write('502 not implemented\r\n')
        })
      })
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      try {
        const { port } = server.address() as net.AddressInfo
        const mailer = new Mailer({ host: '127.0.0.1', port, auth, defaultFrom: 'from@test.io' })
        await expect(mailer.send({ to: 'a@test.io', subject: 'S', html: '<p>x</p>' })).rejects.toThrow('Failed to send email')
        expect(commands).toContain('EHLO')
        expect(commands).not.toContain('AUTH')
      } finally {
        server.close()
      }
    })
  })

  it('verifyConnection returns true/false based on the transport', async () => {
    const ok = makeMailer()
    ;(ok as any).transporter = { verify: async () => true }
    expect(await ok.verifyConnection()).toBe(true)

    const ko = makeMailer()
    ;(ko as any).transporter = { verify: async () => Promise.reject(new Error('nope')) }
    const lines = await logged(async () => {
      expect(await ko.verifyConnection()).toBe(false)
    })
    expect(lines).toEqual([['Mailer connection verification failed', 'nope']])
  })
})
