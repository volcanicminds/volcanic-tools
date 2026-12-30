import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

/**
 * Whether `error` says that `peer` itself is not installed. The quotes matter: a package that `peer`
 * needs and does not find is a broken installation, and has to surface as its own error.
 */
export function isMissingPeer(error: unknown, peer: string): boolean {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown }
  if (code !== 'ERR_MODULE_NOT_FOUND' && code !== 'MODULE_NOT_FOUND') return false
  return String(message).includes(`'${peer}'`)
}

/**
 * Loads an optional peer at once, for a module that cannot do without it: a static import would fail
 * with an error that does not say what to install, and a top-level `await` would keep the module from
 * being loaded with `require`.
 *
 * @param feature What needs the peer, as the application names it.
 * @param install What to install, each package with its major: the newest one may be past the peer range.
 */
export function requirePeer<T>(peer: string, feature: string, install: string): T {
  try {
    return require(peer)
  } catch (error) {
    if (!isMissingPeer(error, peer)) throw error
    throw new Error(`${feature} needs the optional peer '${peer}', which is not installed: npm install ${install}`, {
      cause: error
    })
  }
}
