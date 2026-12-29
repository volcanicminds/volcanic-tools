import * as log from './logger.js'

/** Writes a failure nobody awaits to the host's logger, or to the console when the host has none on. */
export function report(message: string, error: unknown): void {
  if (global.isLoggingEnabled && global.log) log.error({ err: error }, message)
  else console.error(`${message}:`, error)
}
