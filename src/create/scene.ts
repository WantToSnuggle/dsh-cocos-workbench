/**
 * The initial-scene step of `cocos_create`: create the scene, then open it.
 *
 * `cocos create` leaves the project with no `assets/` directory at all, so the
 * builder's default `startScene` resolves to `""` and `cocos build` fails with
 * `Build parameter startScene("") validation failed` (exit code 34). One
 * `scene-create` call fixes that permanently: the builder then derives its
 * default scene from the asset database.
 *
 * The scene is created through the resident MCP server rather than by writing a
 * `.scene` file, because a hand-written scene would need a valid asset UUID plus
 * a matching `.meta` for the importer to accept it — exactly the bookkeeping the
 * Cocos asset manager already does.
 *
 * Creating the asset is only half of it. `scene-create` writes the file but does
 * not make it the *open* scene, and every node-level tool reads the open scene,
 * so a freshly created project answered its second documented step with
 * `Failed to create node: the scene is not opened.` {@link openScene} closes that
 * gap; it is deliberately non-fatal, because a scene that exists but could not be
 * opened is still buildable.
 *
 * @module dsh-cocos-workbench/create/scene
 */

import { join } from 'node:path'

import { isFile } from '../env/fs-util.js'
import { getMcpService } from '../mcp.js'
import { describeError } from '../tools/mcp-tools.js'
import type { McpToolOutcome } from '../daemon/types.js'
import type { SceneOpenResult, SceneResult, SceneTemplate } from './types.js'

/** Absolute path of a scene file in the project's asset root. */
export function sceneFileOf(projectPath: string, sceneName: string): string {
  return join(projectPath, 'assets', `${sceneName}.scene`)
}

/** Read the fields `scene-create` reports out of its structured payload. */
function readCreated(outcome: McpToolOutcome): Pick<SceneResult, 'assetName' | 'assetUrl' | 'assetUuid'> {
  const payload = (outcome.value ?? outcome.data) as Record<string, unknown> | undefined
  if (payload === undefined || payload === null || typeof payload !== 'object') return {}
  const pick = (key: string): string | undefined => {
    const value = (payload as Record<string, unknown>)[key]
    return typeof value === 'string' && value !== '' ? value : undefined
  }
  const result: Pick<SceneResult, 'assetName' | 'assetUrl' | 'assetUuid'> = {}
  const name = pick('assetName')
  const url = pick('assetUrl')
  const uuid = pick('assetUuid')
  if (name !== undefined) result.assetName = name
  if (url !== undefined) result.assetUrl = url
  if (uuid !== undefined) result.assetUuid = uuid
  return result
}

/** True when a `scene-create` rejection is only the "asset already exists" guard. */
function isAlreadyExists(outcome: McpToolOutcome): boolean {
  const reason = `${outcome.reason ?? ''} ${outcome.text ?? ''}`.toLowerCase()
  return outcome.code === 500 && reason.includes('already exist')
}

/** Input for one scene-creation run. */
export interface SceneInput {
  projectPath: string
  sceneName: string
  templateType: SceneTemplate
  timeoutMs: number
  signal?: AbortSignal
}

/**
 * Create the initial scene and confirm the file landed on disk.
 *
 * Success is decided by `stat`, not by the envelope code alone: the builder reads
 * the asset database, so a scene the server thinks it created but that never
 * reached `assets/` would still fail the build.
 */
export async function runScene(input: SceneInput): Promise<SceneResult> {
  const startedAt = Date.now()
  const sceneFile = sceneFileOf(input.projectPath, input.sceneName)
  const callOptions: { projectPath: string; timeoutMs: number; signal?: AbortSignal } = {
    projectPath: input.projectPath,
    timeoutMs: input.timeoutMs,
  }
  if (input.signal !== undefined) callOptions.signal = input.signal

  let outcome: McpToolOutcome
  try {
    outcome = await getMcpService().mcpCall(
      'scene-create',
      { options: { dbURL: 'db://assets', baseName: input.sceneName, templateType: input.templateType } },
      callOptions,
    )
  } catch (error) {
    return { ok: false, reason: describeError(error), durationMs: Date.now() - startedAt }
  }

  const durationMs = Date.now() - startedAt
  const fields = readCreated(outcome)

  if (!outcome.ok && isAlreadyExists(outcome) && isFile(sceneFile)) {
    // A previous run created the scene and then failed later; the project is
    // still buildable, so this is a success with a note rather than an error.
    return {
      ok: true,
      ...fields,
      assetUrl: fields.assetUrl ?? `db://assets/${input.sceneName}.scene`,
      code: outcome.code,
      reason: `${input.sceneName}.scene already existed; reused it.`,
      durationMs,
    }
  }

  if (!outcome.ok) {
    const reason = outcome.reason ?? outcome.text ?? 'the Cocos MCP server rejected scene-create'
    return {
      ok: false,
      ...fields,
      ...(outcome.code === undefined ? {} : { code: outcome.code }),
      reason,
      durationMs,
    }
  }

  if (!isFile(sceneFile)) {
    return {
      ok: false,
      ...fields,
      ...(outcome.code === undefined ? {} : { code: outcome.code }),
      reason: `scene-create reported success but ${sceneFile} is missing.`,
      durationMs,
    }
  }

  return {
    ok: true,
    ...fields,
    assetUrl: fields.assetUrl ?? `db://assets/${input.sceneName}.scene`,
    ...(outcome.code === undefined ? {} : { code: outcome.code }),
    durationMs,
  }
}

/** Input for the open step; the scene already exists at this point. */
export interface SceneOpenInput {
  projectPath: string
  /** Asset-database URL or UUID of the scene to open. */
  dbURLOrUUID: string
  timeoutMs: number
  signal?: AbortSignal
}

/**
 * Open the scene in the MCP server so the node-level tools can address it.
 *
 * `scene-create` writes the asset; it does not make it the *open* scene. Every
 * node tool reads the open scene, so without this call the documented pipeline
 * breaks on its second step:
 *
 *     scene-create-node-by-type failed (code 500): Failed to create node: the scene is not opened.
 *
 * Failure is reported, never thrown, and never fatal to `cocos_create`: the tool's
 * contract is "produce a buildable project", and a scene that exists but could
 * not be opened is still buildable. The caller downgrades this to a warning.
 */
export async function openScene(input: SceneOpenInput): Promise<SceneOpenResult> {
  const startedAt = Date.now()
  const callOptions: { projectPath: string; timeoutMs: number; signal?: AbortSignal } = {
    projectPath: input.projectPath,
    timeoutMs: input.timeoutMs,
  }
  if (input.signal !== undefined) callOptions.signal = input.signal

  let outcome: McpToolOutcome
  try {
    outcome = await getMcpService().mcpCall(
      'scene-open',
      { options: { dbURLOrUUID: input.dbURLOrUUID } },
      callOptions,
    )
  } catch (error) {
    return { ok: false, reason: describeError(error), durationMs: Date.now() - startedAt }
  }

  const durationMs = Date.now() - startedAt
  if (!outcome.ok) {
    const reason = outcome.reason ?? outcome.text ?? 'the Cocos MCP server rejected scene-open'
    return {
      ok: false,
      ...(outcome.code === undefined ? {} : { code: outcome.code }),
      reason,
      durationMs,
    }
  }

  return {
    ok: true,
    ...(outcome.code === undefined ? {} : { code: outcome.code }),
    durationMs,
  }
}
