/**
 * Port selection for the Cocos MCP server.
 *
 * The CLI itself retries `port + 1` when the preferred port is busy, so the
 * port we hand it must already be free; otherwise the server would bind a port
 * we are not polling. We therefore probe a port by actually listening on it and
 * closing again before spawning.
 *
 * @module dsh-cocos-workbench/daemon/port
 */

import { createServer } from 'node:net'

/** Default port used by `cocos start-mcp-server` (the CLI default, not the docs' 3000). */
export const DEFAULT_MCP_PORT = 9527

/** Inclusive range for random fallback ports. */
export const RANDOM_PORT_MIN = 10_000
export const RANDOM_PORT_MAX = 60_000

/**
 * Resolve `true` when nothing is listening on `127.0.0.1:<port>`.
 *
 * @param port — TCP port to test.
 */
export async function isPortFree(port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const probe = createServer()
    probe.unref()
    probe.once('error', () => resolve(false))
    probe.listen(port, '127.0.0.1', () => {
      probe.close(() => resolve(true))
    })
  })
}

/** Pick a random integer in `[min, max]`. */
function randomPort(min: number, max: number): number {
  return min + Math.floor(Math.random() * (max - min + 1))
}

/**
 * Choose a free port: the preferred one when free, else a random free port in
 * the documented fallback range.
 *
 * @param preferred — first candidate; defaults to {@link DEFAULT_MCP_PORT}.
 * @param attempts — how many random candidates to try before giving up.
 * @throws when no candidate is free, naming the last port tried.
 */
export async function pickFreePort(
  preferred: number = DEFAULT_MCP_PORT,
  attempts = 40,
): Promise<number> {
  if (await isPortFree(preferred)) return preferred

  let last = preferred
  for (let i = 0; i < attempts; i += 1) {
    const candidate = randomPort(RANDOM_PORT_MIN, RANDOM_PORT_MAX)
    last = candidate
    if (await isPortFree(candidate)) return candidate
  }
  throw new Error(`no free TCP port found (preferred ${preferred} busy, ${attempts} random candidates busy; last ${last})`)
}
