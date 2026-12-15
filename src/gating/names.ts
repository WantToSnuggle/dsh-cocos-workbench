/**
 * The sixteen tool names this plugin registers, in one place.
 *
 * The gate has to name exactly the tools it masks, and a typo is not a silent
 * no-op: `tools.restrict()` rejects an unknown name and the throw happens while
 * an agent scope is being prepared. So the list lives here once and every
 * registration site imports its own name from it — a rename then breaks the
 * build instead of the session.
 *
 * @module dsh-cocos-workbench/gating/names
 */

/** `cocos_ping` — plugin liveness and version. */
export const COCOS_PING = 'cocos_ping'
/** `cocos_doctor` — the environment self-check. */
export const COCOS_DOCTOR = 'cocos_doctor'
/** `cocos_create` — scaffold a project and its first scene. */
export const COCOS_CREATE = 'cocos_create'
/** `cocos_scene_create` — create a scene asset. */
export const COCOS_SCENE_CREATE = 'cocos_scene_create'
/** `cocos_scene_node` — create/update/delete one node. */
export const COCOS_SCENE_NODE = 'cocos_scene_node'
/** `cocos_scene_batch` — apply many node operations in one call. */
export const COCOS_SCENE_BATCH = 'cocos_scene_batch'
/** `cocos_scene_query` — read the open scene or one node. */
export const COCOS_SCENE_QUERY = 'cocos_scene_query'
/** `cocos_build` — the asynchronous build. */
export const COCOS_BUILD = 'cocos_build'
/** `cocos_preview` — serve a build output. */
export const COCOS_PREVIEW = 'cocos_preview'
/** `cocos_game` — run the game in the workbench shell and play it as the agent. */
export const COCOS_GAME = 'cocos_game'
/** `cocos_mcp_status` — MCP daemon state. */
export const COCOS_MCP_STATUS = 'cocos_mcp_status'
/** `cocos_mcp_list` — search the server's ~105-tool catalog. */
export const COCOS_MCP_LIST = 'cocos_mcp_list'
/** `cocos_mcp_call` — the raw MCP escape hatch. */
export const COCOS_MCP_CALL = 'cocos_mcp_call'
/** `cocos_find_env` — validate candidate checkout directories. */
export const COCOS_FIND_ENV = 'cocos_find_env'
/** `cocos_configure_env` — persist a checkout path and re-probe. */
export const COCOS_CONFIGURE_ENV = 'cocos_configure_env'
/** `cocos_fetch` — download from GitHub through the fastest mirror that passes verification. */
export const COCOS_FETCH = 'cocos_fetch'

/**
 * Every tool name the session switch may hide.
 *
 * The order follows the tool table in `README.md`; `restrict()` takes the names
 * as a set, so it does not have to match the registration order in `apply`.
 * What has to hold is that every name here is registered: an unregistered one
 * makes `restrict()` throw while an agent scope is being prepared, and a
 * registered tool missing from this list would silently stay visible.
 */
export const GATEABLE_TOOLS = [
  COCOS_PING,
  COCOS_DOCTOR,
  COCOS_CREATE,
  COCOS_SCENE_CREATE,
  COCOS_SCENE_NODE,
  COCOS_SCENE_BATCH,
  COCOS_SCENE_QUERY,
  COCOS_BUILD,
  COCOS_PREVIEW,
  COCOS_GAME,
  COCOS_MCP_STATUS,
  COCOS_MCP_LIST,
  COCOS_MCP_CALL,
  COCOS_FIND_ENV,
  COCOS_CONFIGURE_ENV,
  COCOS_FETCH,
] as const

/** One gateable tool name. */
export type GateableTool = (typeof GATEABLE_TOOLS)[number]

/** How many tools the switch governs; quoted in command output and logs. */
export const GATEABLE_TOOL_COUNT = GATEABLE_TOOLS.length
