/**
 * An application installs the packages of the modules it uses, and no other: the rest of the library
 * loads without them, and a module that needs one says which and how to install it.
 */
import { expect } from 'expect'
import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { isMissingPeer } from '../../lib/util/peer.js'

const fixture = fileURLToPath(new URL('../fixtures/without-peers.ts', import.meta.url))
const { dependencies, peerDependencies, peerDependenciesMeta } = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8')
) as {
  dependencies: Record<string, string>
  peerDependencies: Record<string, string>
  peerDependenciesMeta: Record<string, { optional?: boolean }>
}
const PEERS = Object.keys(peerDependencies)

describe('Optional peers', () => {
  let directory: string

  before(() => {
    directory = mkdtempSync(join(tmpdir(), 'tools-peers-'))
  })

  after(() => {
    rmSync(directory, { recursive: true, force: true })
  })

  const load = async (missing: string[], entry: string, driver = ''): Promise<{ loaded?: string[]; error?: string }> => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--import=tsx', fixture, missing.join(','), entry, driver],
      { env: { ...process.env, TRANSFER_DIRECTORY: directory } }
    )
    return JSON.parse(stdout)
  }

  it('are optional, every one, and leave one small package to install for all', () => {
    expect(PEERS.filter((name) => !peerDependenciesMeta[name]?.optional)).toEqual([])
    expect(Object.keys(dependencies)).toEqual(['@standard-schema/spec'])
  })

  it('none is needed to load the root, the logger, the AI helpers and the MCP server', async () => {
    const [root, ...others] = await Promise.all(
      ['index.ts', 'lib/util/logger.ts', 'lib/ai/index.ts', 'lib/mcp/index.ts'].map((entry) => load(PEERS, entry))
    )
    expect(root?.loaded?.sort()).toEqual(['ai', 'log', 'mcp'])
    for (const { error, loaded } of others) {
      expect(error).toBeUndefined()
      expect(loaded?.length).toBeGreaterThan(0)
    }
  })

  for (const [entry, feature, packages] of [
    ['mailer', '/mailer', ['nodemailer']],
    ['mfa', '/mfa', ['otpauth', 'qrcode']],
    ['storage', '/storage', ['@aws-sdk/client-s3', '@aws-sdk/lib-storage', '@aws-sdk/s3-request-presigner']],
    ['transfer', '/transfer', ['@tus/server']]
  ] as const) {
    it(`${feature} names the package it misses, and the command that installs all it needs`, async () => {
      const answers = await Promise.all(packages.map((name) => load([name], `lib/${entry}/index.ts`)))
      answers.forEach(({ error }, i) => {
        const [sentence, command = ''] = (error ?? '').split(': npm install ')
        expect(sentence).toBe(
          `@volcanicminds/tools${feature} needs the optional peer '${packages[i]}', which is not installed`
        )
        // Each with the major this library is written against, or npm brings the newest one.
        expect(command.split(' ')).toEqual(
          packages.map((name) => `${name}@${/\d+/.exec(peerDependencies[name] ?? '')?.[0]}`)
        )
      })
    })
  }

  it('/transfer needs the store of its driver alone', async () => {
    const entry = 'lib/transfer/index.ts'
    const [local, noLocal, s3, noS3] = await Promise.all([
      load(['@tus/s3-store', '@aws-sdk/client-s3'], entry, 'local'),
      load(['@tus/file-store'], entry, 'local'),
      load(['@tus/file-store'], entry, 's3'),
      load(['@tus/s3-store'], entry, 's3')
    ])
    expect(local?.loaded).toEqual(['TransferManager'])
    expect(s3?.loaded).toEqual(['TransferManager'])
    expect(noLocal?.error).toBe(
      "TransferManager: driver 'local' needs the optional peer '@tus/file-store', which is not installed: npm install @tus/file-store@2"
    )
    expect(noS3?.error).toBe(
      "TransferManager: driver 's3' needs the optional peer '@tus/s3-store', which is not installed: npm install @tus/s3-store@2"
    )
  })

  it('a package that a peer needs and does not find is an error of its own', async () => {
    const { error } = await load(['@tus/utils'], 'lib/transfer/index.ts')
    expect(error).toContain("'@tus/utils'")
    expect(error).not.toContain('optional peer')
  })

  it('tells a missing peer from any other failure to load it', () => {
    const failure = (code: string, message: string) => Object.assign(new Error(message), { code })
    expect(isMissingPeer(failure('MODULE_NOT_FOUND', "Cannot find module 'qrcode'"), 'qrcode')).toBe(true)
    expect(isMissingPeer(failure('ERR_MODULE_NOT_FOUND', "Cannot find package 'qrcode' imported from /a"), 'qrcode')).toBe(true)
    expect(isMissingPeer(failure('MODULE_NOT_FOUND', "Cannot find module 'dijkstrajs'"), 'qrcode')).toBe(false)
    // Node lists the files that asked for the package, and their path holds the name of the peer.
    const asked = "Cannot find module 'dijkstrajs'\nRequire stack:\n- /a/node_modules/qrcode/lib/index.js"
    expect(isMissingPeer(failure('MODULE_NOT_FOUND', asked), 'qrcode')).toBe(false)
    expect(isMissingPeer(failure('ERR_REQUIRE_ASYNC_MODULE', "cannot require 'qrcode'"), 'qrcode')).toBe(false)
    expect(isMissingPeer(undefined, 'qrcode')).toBe(false)
  })
})
