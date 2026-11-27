/**
 * One answer to "which project does this call act on?".
 *
 * Every tool that takes an optional `project` used to answer that question its
 * own way, and two of them (`cocos_build`, `cocos_preview`) never asked the MCP
 * service — so `cocos_create` then `cocos_build` failed with "No Cocos project
 * is selected" even though `cocos_create` had just announced the project as the
 * session default. The MCP tools worked only because `McpService.#projectFor`
 * did the fallback internally.
 *
 * Precedence, highest first:
 *
 * 1. the `project` argument of this call;
 * 2. the MCP service's session default — seeded from `config.projectPath` and
 *    overwritten by `cocos_create`, exactly like `McpService.#projectFor`;
 * 3. `config.projectPath` read straight from the environment resolver, which
 *    only matters when the MCP service is not installed at all.
 *
 * @module dsh-cocos-workbench/tools/project
 */

import { isAbsolute, resolve } from 'node:path'

import { environmentDefaults } from '../env/resolver.js'
import { getMcpService, hasMcpService } from '../mcp.js'

/** Resolve the project for one tool call, or `undefined` when nothing was chosen. */
export function resolveProjectPath(requested: string | undefined): string | undefined {
  let session: string | undefined
  if (hasMcpService()) {
    try {
      session = getMcpService().defaultProjectPath
    } catch {
      // The service exists but is disposed mid-call; fall through to config.
      session = undefined
    }
  }

  const candidate = requested ?? session ?? environmentDefaults().projectPath
  if (candidate === undefined || candidate.trim() === '') return undefined
  return isAbsolute(candidate) ? candidate : resolve(candidate)
}

/** The message to return when {@link resolveProjectPath} found nothing. */
export const NO_PROJECT_REASON =
  'No Cocos project is selected. Pass `project` with an absolute path, run `cocos_create` '
  + 'first (it makes the project the session default), or set `projectPath` in the dsh-cocos-workbench plugin config.'
