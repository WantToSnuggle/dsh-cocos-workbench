/**
 * Minimal logging shim.
 *
 * The build layer runs both inside Cordis (where a scoped logger exists) and in
 * standalone verification scripts (where there is none), so it keeps its own
 * tiny sink instead of threading a Cordis context through every function. The
 * plugin swaps in the Cordis logger at activation.
 *
 * @module dsh-cocos-workbench/build/logger
 */

/** Anything with the console-like signature the build layer uses. */
export interface BuildLogger {
  debug(message: string, ...args: unknown[]): void
  info(message: string, ...args: unknown[]): void
  warn(message: string, ...args: unknown[]): void
}

const PREFIX = '[dsh-cocos-workbench]'

const consoleLogger: BuildLogger = {
  debug(message, ...args) {
    if (!process.env['DSH_COCOS4_DEBUG']) return
    console.debug(`${PREFIX} ${message}`, ...args)
  },
  info(message, ...args) {
    console.log(`${PREFIX} ${message}`, ...args)
  },
  warn(message, ...args) {
    console.warn(`${PREFIX} ${message}`, ...args)
  },
}

let sink: BuildLogger = consoleLogger

/**
 * Route build logging through a host logger.
 *
 * Cordis loggers take a printf-style format string, which is what the call sites
 * already use, so the adapter is a thin pass-through.
 */
export function setBuildLogger(logger: BuildLogger): void {
  sink = logger
}

/** Restore console logging. */
export function resetBuildLogger(): void {
  sink = consoleLogger
}

export const logger: BuildLogger = {
  debug(message, ...args) {
    sink.debug(message, ...args)
  },
  info(message, ...args) {
    sink.info(message, ...args)
  },
  warn(message, ...args) {
    sink.warn(message, ...args)
  },
}
