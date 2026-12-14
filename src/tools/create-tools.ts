/**
 * `cocos_create` — scaffold a Cocos Creator project and make it buildable.
 *
 * `cocos create` alone is not enough: it writes `package.json` and `settings/`
 * but no `assets/` directory, so the builder's default `startScene` stays `""`
 * and `cocos build` fails with `Build parameter startScene("") validation failed`
 * (exit code 34). This tool runs the scaffold and then creates one scene through
 * the MCP server, which is what makes the result immediately buildable.
 *
 * It also claims the session default project, so every later tool targets the
 * project that was just created without the model repeating its path.
 *
 * @module dsh-cocos-workbench/tools/create-tools
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'

import {
  DEFAULT_CREATE_TIMEOUT_MS,
  DEFAULT_SCENE_NAME,
  DEFAULT_SCENE_TIMEOUT_MS,
  createProject,
  normaliseTemplate,
  normaliseType,
  validateSceneName,
} from '../create/creator.js'
import type { CreateOutcome } from '../create/types.js'
import { COCOS_CREATE } from '../gating/names.js'
import { workspaceKeyOfAgent } from './project.js'

/**
 * Output schema.
 *
 * Every field is optional except `ok`/`buildable`/`message`: the registry
 * validates tool output with `additionalProperties: false`, so the object below
 * is the complete list of keys the tool may ever return.
 */
const CREATE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: {
      type: 'boolean',
      required: true,
      description: 'True when the project exists and a scene is on disk, i.e. it can be built.',
    },
    buildable: {
      type: 'boolean',
      required: true,
      description:
        'True only when a scene file exists on disk. A project without a scene fails `cocos build` with '
        + 'startScene validation (exit code 34).',
    },
    message: {
      type: 'string',
      required: true,
      description: 'Rendered summary, including the next step when something is missing.',
    },
    projectPath: { type: 'string', description: 'Absolute path of the project.' },
    type: { type: 'string', description: 'Project flavour: "2d" or "3d".' },
    created: {
      type: 'boolean',
      description: 'False when the directory already held a Cocos project (never overwritten).',
    },
    sceneName: { type: 'string', description: 'Base name of the initial scene, without the extension.' },
    sceneUrl: { type: 'string', description: 'Asset-database URL of the scene, e.g. db://assets/Main.scene.' },
    sceneUuid: { type: 'string', description: 'Asset UUID of the scene, as recorded in its .meta file.' },
    sceneFile: { type: 'string', description: 'Absolute path of the .scene file on disk.' },
    sceneOpened: {
      type: 'boolean',
      required: true,
      description:
        'True when the MCP server has the scene open, which is what cocos_scene_node and '
        + 'cocos_scene_query (target "current") need. False when the scene could not be opened, or when '
        + 'skipScene was set and there is no scene.',
    },
    sceneOpenReason: {
      type: 'string',
      description: 'Why the scene is not open, when it is not. The message repeats the cocos_mcp_call that opens it.',
    },
    nodePath: { type: 'string', description: 'Node 24 binary used for the CLI (never the system Node).' },
    cliPath: { type: 'string', description: 'Absolute path of the cocos CLI entry script.' },
    enginePath: { type: 'string', description: 'Engine SDK root handed to the CLI via --engine-path.' },
    durationMs: { type: 'integer', description: 'Wall-clock duration of the whole call.' },
    warnings: {
      type: 'array',
      items: { type: 'string' },
      description: 'Non-fatal notes: reused scene, missing engine override, skipped scene.',
    },
    reason: { type: 'string', description: 'Why the project is not buildable, when it is not.' },
  },
} as const

/** Render the outcome for the model. */
function renderCreateOutcome(_args: unknown, value: { message?: string; ok?: boolean }) {
  return [{ type: 'text' as const, text: value.message ?? 'cocos_create produced no summary' }]
}

const createTool = defineTool({
  name: COCOS_CREATE,
  description:
    'Create a new Cocos Creator 4 project and make it immediately buildable. '
    + 'Runs `cocos create` (which writes package.json and settings/ but NO assets/ directory) and then creates '
    + 'one scene through the MCP server, because a project without a scene fails `cocos build` with '
    + '`Build parameter startScene("") validation failed` (exit code 34). '
    + '`project` is the absolute target directory; it is created when missing. An existing project is NEVER '
    + 'overwritten: `cocos create` is skipped and only the scene step runs, which is how you repair a project the '
    + 'CLI already scaffolded (a warning says so). '
    + '`type` is "2d" or "3d" (default "3d"); `sceneName` defaults to "Main"; `templateType` ("2d" | "3d" | '
    + '"quality") defaults to the project type. '
    + 'The scene is created AND opened, so cocos_scene_node and cocos_scene_query (target "current") work '
    + 'immediately; `sceneOpened` reports whether that succeeded, and an open failure is a warning, not a failed '
    + 'create (the project is still buildable). '
    + 'A new project also gets the `assets/` skeleton (scripts, prefabs, textures, ui, audio, resources; models '
    + 'and materials for 3d), which is where later assets go; the summary repeats the layout. '
    + 'On success the project becomes the session default, so cocos_scene_* and cocos_build target it without a '
    + '`project` argument. No MCP restart is needed: the server for a project is started on first use. '
    + 'Making it the session default also closes the previews of every other project (the same rule as switching '
    + 'projects in the workbench); start them again with cocos_preview if they are still needed. '
    + 'Returns {projectPath, sceneUrl, sceneUuid, sceneOpened, buildable} plus the toolchain actually used.',
  parameters: {
    project: {
      type: 'string',
      required: true,
      description: 'Absolute path of the directory to create the project in, e.g. "D:/work/MyGame".',
    },
    type: {
      type: 'string',
      enum: ['2d', '3d'],
      description: 'Project flavour. Defaults to "3d". Anything else is normalised to "3d" by the CLI.',
    },
    sceneName: {
      type: 'string',
      description: `Base name of the initial scene, without ".scene". Defaults to "${DEFAULT_SCENE_NAME}".`,
    },
    templateType: {
      type: 'string',
      enum: ['2d', '3d', 'quality'],
      description: 'Scene template. Defaults to the project type.',
    },
    skipScene: {
      type: 'boolean',
      description:
        'Create the scaffold only. The result is NOT buildable until a scene exists; only useful when a scene '
        + 'will be added another way.',
    },
    timeoutMs: {
      type: 'integer',
      description: `Budget for the \`cocos create\` process in ms. Defaults to ${DEFAULT_CREATE_TIMEOUT_MS}.`,
    },
    sceneTimeoutMs: {
      type: 'integer',
      description:
        `Budget for the scene-creation call in ms. Defaults to ${DEFAULT_SCENE_TIMEOUT_MS}, because the first `
        + 'call also boots the MCP server.',
    },
  },
  output: {
    schema: CREATE_OUTPUT_SCHEMA,
    render: renderCreateOutcome,
  },
  async execute(args, exec) {
    const type = normaliseType(args.type)
    const sceneName = args.sceneName ?? DEFAULT_SCENE_NAME
    const nameProblem = validateSceneName(sceneName)
    if (nameProblem !== undefined) {
      const rejected: CreateOutcome = {
        ok: false,
        buildable: false,
        sceneOpened: false,
        message: nameProblem,
        projectPath: args.project,
        type,
        created: false,
        sceneName,
        durationMs: 0,
        warnings: [],
        reason: nameProblem,
      }
      return { ...rejected, message: nameProblem }
    }

    const workspace = workspaceKeyOfAgent(exec.agent)
    return createProject({
      projectPath: args.project,
      type,
      sceneName,
      templateType: normaliseTemplate(args.templateType, type),
      skipScene: args.skipScene === true,
      timeoutMs: args.timeoutMs ?? DEFAULT_CREATE_TIMEOUT_MS,
      sceneTimeoutMs: args.sceneTimeoutMs ?? DEFAULT_SCENE_TIMEOUT_MS,
      signal: exec.signal,
      ...(workspace === undefined ? {} : { workspace }),
    })
  },
  presentCall(args) {
    // 产出是一整个项目目录（package.json、settings/、assets/ 骨架），不是跑一次动作。
    return { card: 'generic', title: `cocos_create ${args.project}`, kind: 'edit' }
  },
})

/** Register the project-creation tool on a context. */
export function registerCreateTools(ctx: Context): void {
  ctx.tools.register(createTool)
}
