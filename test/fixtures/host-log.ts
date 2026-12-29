/* eslint-disable @typescript-eslint/no-explicit-any */

/** What the package logs while `work` runs, on the host's logger: the errors, with their messages. */
export async function logged(work: () => Promise<void>): Promise<[message: string, error: string][]> {
  const host = globalThis as any
  const { isLoggingEnabled, log } = host
  const lines: [string, string][] = []
  host.isLoggingEnabled = true
  host.log = { error: ({ err }: any, message: string) => lines.push([message, err.message]) }
  try {
    await work()
  } finally {
    Object.assign(host, { isLoggingEnabled, log })
  }
  return lines
}
