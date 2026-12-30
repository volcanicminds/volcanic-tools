/**
 * Runs in a process of its own: `without-peers.ts <packages> <entry> [driver]`. The packages, separated
 * by commas, are looked for where nothing is installed, so the error is the one Node gives for a missing
 * package. Prints what came of loading the entry, and of a TransferManager on `driver` when it is given.
 */
import { createRequire, registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [, , packages = '', entry = '', driver] = process.argv
const missing = packages.split(',').filter(Boolean)
const nowhere = pathToFileURL(join(tmpdir(), 'nothing-installed', 'index.js')).href

registerHooks({
  resolve(specifier, context, nextResolve) {
    const away = missing.some((name) => specifier === name || specifier.startsWith(`${name}/`))
    // A `require` keeps its own parent whatever the context says: the error comes from one that starts there.
    if (away && context.parentURL !== nowhere) createRequire(nowhere)(specifier)
    return nextResolve(specifier, context)
  }
})

const outcome = async (): Promise<{ loaded: string[] } | { error: string }> => {
  try {
    const module = await import(new URL(`../../${entry}`, import.meta.url).href)
    if (driver) {
      const s3 = { endPoint: '127.0.0.1', accessKey: 'a', secretKey: 'b', bucket: 'c' }
      const local = { directory: process.env.TRANSFER_DIRECTORY }
      new module.TransferManager({ driver, path: '/files', maxSize: 1, local, s3 }).close()
    }
    return { loaded: Object.keys(module) }
  } catch (error) {
    return { error: (error as Error).message }
  }
}

console.log(JSON.stringify(await outcome()))
