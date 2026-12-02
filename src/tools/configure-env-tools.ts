/**
 * `cocos_configure_env` — turn "the checkouts are over there" into the plugin's answer.
 *
 * The tool exists because the durable place for that answer is not writable by
 * an agent: `cordis.patch.yml` is re-read by the loader at profile load, so a
 * change there only takes effect after a reload, and asking the user to restart
 * DSH to see whether a path was right is a bad trade. So one call writes two
 * files and then proves the result:
 *
 * 1. validate both paths — a wrong path must not reach the disk at all;
 * 2. probe the environment as it would be *after* the change and refuse an
 *    engine version the CLI does not support, again before anything is written;
 * 3. write the patch row (the durable copy the loader reads next time);
 * 4. write `cocos-env.local.json` (the copy this process reads right now), with
 *    a `shadow` fingerprint of the row as it reads back after step 3;
 * 5. drop the resolver cache and re-probe, so the returned `env` is the new
 *    truth rather than a repeat of the old one. If the configuration that
 *    actually landed fails the same compatibility check — the disk can change
 *    between the two probes — both files are restored to what they were.
 *
 * Steps 3 and 4 can fail independently, and the report says which. When the row
 * cannot be written — a read-only profile, a row that was renamed away, a
 * `config:` block that is not where it should be — the local file is still
 * written, with a shadow of the row's *current* values. It keeps working until
 * someone edits that row, and `shadowedBy` names exactly that: the local file is
 * in charge until the row moves.
 *
 * @module dsh-cocos-workbench/tools/configure-env-tools
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import { acceptCliCheckout } from '../env/cli.js'
import { acceptEngineRoot, matchEngineVersion } from '../env/engine.js'
import type { EnvironmentSnapshot } from '../env/types.js'
import { readLocalOverrides, restoreLocalOverrides, snapshotLocalOverrides, writeLocalOverrides } from '../env/env-config.js'
import type { LocalOverrideSnapshot } from '../env/env-config.js'
import { readPatchRowPaths, restorePatchBackup, writePatchRowPaths } from '../env/patch-row.js'
import type { PatchRowWrite } from '../env/patch-row.js'
import { clearEnvironmentCache, resolveEnvironment } from '../env/resolver.js'
import { COCOS_CONFIGURE_ENV } from '../gating/names.js'
import { getMcpService, hasMcpService } from '../mcp.js'
import type { DaemonReclaim } from '../mcp.js'

/** How long the post-write re-probe may take. */
const REPROBE_TIMEOUT_MS = 15_000

/** One validated path, as reported back. */
interface ValidationView {
  path: string
  ok: boolean
  version: string | null
  reason: string | null
}

/** One written file's outcome. */
type WriteState = 'yes' | 'no' | 'failed' | 'skipped'

/** Validate one path for one kind. */
function validate(path: string | null, kind: 'cli' | 'engine'): ValidationView {
  // `null` 是「把这一项清掉」（见参数说明），不是一条待校验的路径；当成校验失败会让
  // 清除永远写不进去，还回一句 "no path was given"。
  if (path === null) return { path: '', ok: true, version: null, reason: null }
  const verdict = kind === 'cli' ? acceptCliCheckout(path) : acceptEngineRoot(path)
  return {
    path,
    ok: verdict.ok,
    version: verdict.version ?? null,
    reason: verdict.ok ? null : verdict.reason ?? 'rejected',
  }
}

/** Whether the resolved engine's version is inside the CLI's compatibility policy. */
function engineVersionSupported(snapshot: EnvironmentSnapshot): boolean {
  const version = snapshot.engine.version
  return version !== null && matchEngineVersion(version, snapshot.compatibility)
}

/**
 * 兼容性校验的结论：引擎版本已知、且不在 CLI 支持范围内，才算「不通过」。
 *
 * 版本未知（还没装引擎）不算不通过——否则「先配 CLI、再装引擎」这条路就永远写不进去了；
 * 那种情形照旧写入、照旧在输出里报告 `compatibilityPassed: false`。
 */
function engineVersionRejection(snapshot: EnvironmentSnapshot): string | null {
  const version = snapshot.engine.version
  if (version === null || matchEngineVersion(version, snapshot.compatibility)) return null
  return `Engine version ${version} at ${snapshot.engine.path} is outside the CLI's supported range (${snapshot.compatibility.stable}); builds would fail.`
}

/** 输出里的 `env` 字段：一次解析的结果。 */
function envView(snapshot: EnvironmentSnapshot) {
  return {
    cli: {
      path: snapshot.cli === null ? null : snapshot.cli.root,
      source: snapshot.cli === null ? null : snapshot.cli.source,
      version: snapshot.cli?.version ?? null,
    },
    engine: {
      path: snapshot.engine.path,
      source: snapshot.engine.source,
      version: snapshot.engine.version,
    },
    requiredFilesPass: snapshot.requiredFilesPass,
    compatibilityPassed: snapshot.engine.path !== null && engineVersionSupported(snapshot),
    warnings: snapshot.warnings,
  }
}

/**
 * 把这次调用写的两份文件都退回去：patch 行用写之前的备份，本地覆盖文件用写之前的字节
 * （原先没有文件就删掉）。返回没能恢复的地方；空数组表示回滚干净。
 */
function undoWrites(patchWrite: PatchRowWrite, previousLocal: LocalOverrideSnapshot): string[] {
  const problems: string[] = []
  if (patchWrite.written && patchWrite.backupPath !== null && patchWrite.path !== null) {
    if (!restorePatchBackup(patchWrite.backupPath, patchWrite.path)) {
      problems.push(`${patchWrite.path} could not be restored from ${patchWrite.backupPath}`)
    }
  }
  const local = restoreLocalOverrides(previousLocal)
  if (!local.restored) problems.push(local.reason ?? 'the local override could not be restored')
  return problems
}

/**
 * Stop the daemons that were spawned with the environment as it was before this
 * call, so the next scene/build call talks to a server that sees the new paths.
 *
 * `ensureRunning` reuses a `ready` daemon without re-reading the environment
 * (`src/daemon/manager.ts`), so without this the model points `cocos_configure_env`
 * at the new checkout and keeps getting errors from the old one — the "I fixed the
 * paths and it still fails" loop. A daemon that is serving a call right now (a
 * build holds it `busy` for minutes) is left alone and reported instead.
 *
 * Never throws: a plugin that is not active, or a teardown failure, must not turn
 * a successful configuration write into a failed tool call.
 */
async function reclaimDaemons(): Promise<{ stopped: string[]; kept: DaemonReclaim['kept']; note: string | null }> {
  if (!hasMcpService()) {
    return { stopped: [], kept: [], note: 'the MCP service is not active, so no daemon was restarted' }
  }
  try {
    const reclaimed = await getMcpService().stopForEnvironmentChange()
    return { stopped: reclaimed.stopped, kept: reclaimed.kept, note: null }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return { stopped: [], kept: [], note: `the running daemons could not be stopped (${reason}); call cocos_mcp_status with action "restart"` }
  }
}

/** The tool definition. */
export const configureEnvTool = defineTool({
  name: COCOS_CONFIGURE_ENV,
  description:
    'Point the plugin at a cocos-cli checkout and/or an Engine SDK root. Validates both paths first, writes the '
    + 'profile-local override plus the loader patch row, then re-resolves the environment and returns the new state '
    + 'in the same call. An engine version outside the CLI\'s supported range is refused before anything is written. '
    + 'Pass null to clear a value. Use cocos_find_env first when you are not sure a path is right.',
  parameters: {
    cliPath: {
      oneOf: [{ type: 'string' }, { type: 'null' }],
      description: 'Absolute cocos-cli checkout root (the directory holding dist/cli.js). Null clears it; omit to leave it unchanged.',
    },
    enginePath: {
      oneOf: [{ type: 'string' }, { type: 'null' }],
      description: 'Absolute Engine SDK root (the directory holding package.json). Null clears it; omit to leave it unchanged.',
    },
    dryRun: {
      type: 'boolean',
      default: false,
      description: 'Validate and report what would be written, without touching either file.',
    },
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', description: 'True when the paths validated and the local override is in force.' },
        message: { type: 'string', description: 'Human-readable summary of what was written and what answered.' },
        validated: {
          type: 'object',
          additionalProperties: false,
          description: 'What the two paths turned out to be.',
          properties: {
            cli: {
              oneOf: [
                {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    path: { type: 'string', description: 'The path that was tested.' },
                    ok: { type: 'boolean', description: 'Whether it is a usable checkout.' },
                    version: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'Version from package.json.' },
                    reason: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'Why it was refused, or null.' },
                  },
                },
                { type: 'null' },
              ],
              description: 'The CLI path, or null when this call did not touch it.',
            },
            engine: {
              oneOf: [
                {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    path: { type: 'string', description: 'The path that was tested.' },
                    ok: { type: 'boolean', description: 'Whether it is a usable engine root.' },
                    version: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'Version from package.json.' },
                    reason: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'Why it was refused, or null.' },
                  },
                },
                { type: 'null' },
              ],
              description: 'The engine path, or null when this call did not touch it.',
            },
          },
        },
        written: {
          type: 'object',
          additionalProperties: false,
          description: 'What happened to each file.',
          properties: {
            localFile: { type: 'string', description: 'yes | no | failed | skipped.' },
            patchFile: { type: 'string', description: 'yes | no | failed | skipped.' },
            localPath: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'The override file, when one was written.' },
            patchPath: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'The patch file, when one was written.' },
            backups: {
              type: 'array',
              description: 'Backup files created before the patch was rewritten.',
              items: { type: 'string' },
            },
          },
        },
        shadowedBy: {
          oneOf: [{ type: 'string' }, { type: 'null' }],
          description: 'Set when the patch row could not be written and the local override is carrying the new value.',
        },
        env: {
          type: 'object',
          additionalProperties: false,
          description: 'The environment as re-probed after the write.',
          properties: {
            cli: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'Resolved checkout root.' },
                source: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'Which probe step answered.' },
                version: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'Its version.' },
              },
            },
            engine: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'Resolved engine root.' },
                source: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'Which probe step answered.' },
                version: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'Its version.' },
              },
            },
            requiredFilesPass: { type: 'boolean', description: 'Whether every required engine file is present.' },
            compatibilityPassed: { type: 'boolean', description: 'Whether the engine version matches the CLI policy.' },
            warnings: {
              type: 'array',
              description: 'Non-fatal notes from the re-probe.',
              items: { type: 'string' },
            },
          },
        },
        cache: { type: 'string', description: 'fresh when the re-probe recomputed, cached when it reused a snapshot.' },
        daemons: {
          type: 'object',
          additionalProperties: false,
          description:
            'What happened to the already-running Cocos MCP servers, which were started with the previous paths.',
          properties: {
            stopped: {
              type: 'array',
              description: 'Projects whose daemon was stopped; the next tool call spawns a server on the new paths.',
              items: { type: 'string' },
            },
            kept: {
              type: 'array',
              description:
                'Projects left running because a call was in flight (e.g. a build); restart them once it finishes.',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  projectPath: { type: 'string', description: 'The project that is still being served.' },
                  state: { type: 'string', description: 'Daemon state, e.g. busy or starting.' },
                  inflight: { type: 'number', description: 'How many calls were in flight.' },
                },
              },
            },
            note: {
              oneOf: [{ type: 'string' }, { type: 'null' }],
              description: 'Set when the daemons could not be reclaimed, with the reason.',
            },
          },
        },
      },
    },
    render(_args, value) {
      return [{ type: 'text', text: value.message ?? 'cocos_configure_env produced no summary' }]
    },
  },
  async execute(args, exec) {
    const wantsCli = Object.hasOwn(args, 'cliPath')
    const wantsEngine = Object.hasOwn(args, 'enginePath')
    const cliPath = wantsCli ? args.cliPath ?? null : null
    const enginePath = wantsEngine ? args.enginePath ?? null : null
    const dryRun = args.dryRun === true

    const cli = wantsCli ? validate(cliPath, 'cli') : null
    const engine = wantsEngine ? validate(enginePath, 'engine') : null
    const refused = [cli, engine].filter((entry): entry is ValidationView => entry !== null && !entry.ok)
    if (refused.length > 0) {
      return {
        ok: false,
        message: [
          'Nothing was written: a path did not validate.',
          ...refused.map((entry) => `  ${entry.path}: ${entry.reason ?? 'rejected'}`),
          'A cocos-cli checkout holds dist/cli.js; an Engine SDK root holds a package.json with a version.',
        ].join('\n'),
        validated: { cli, engine },
        written: { localFile: 'skipped' as WriteState, patchFile: 'skipped' as WriteState, localPath: null, patchPath: null, backups: [] },
        shadowedBy: null,
        env: {
          cli: { path: null, source: null, version: null },
          engine: { path: null, source: null, version: null },
          requiredFilesPass: false,
          compatibilityPassed: false,
          warnings: [],
        },
        cache: 'cached',
        daemons: { stopped: [], kept: [], note: null },
      }
    }

    // The local file is a mirror of the row, so it has to carry both values:
    // whatever this call set, plus whatever the row already had for the other
    // one. Reading it first also tells us whether there is anything to merge.
    const before = readPatchRowPaths()
    const previous = readLocalOverrides(before)
    const base = previous.status === 'usable' && previous.values !== undefined
      ? previous.values
      : { cliPath: before.cliPath, enginePath: before.enginePath }
    const next = {
      cliPath: wantsCli ? cliPath : base.cliPath,
      enginePath: wantsEngine ? enginePath : base.enginePath,
    }

    if (dryRun) {
      return {
        ok: true,
        message: [
          'Dry run: both paths validated and nothing was written.',
          `  cliPath: ${next.cliPath ?? '(unset)'}`,
          `  enginePath: ${next.enginePath ?? '(unset)'}`,
          'Call again without dryRun to write them.',
        ].join('\n'),
        validated: { cli, engine },
        written: { localFile: 'skipped' as WriteState, patchFile: 'skipped' as WriteState, localPath: null, patchPath: null, backups: [] },
        shadowedBy: null,
        env: {
          cli: { path: null, source: null, version: null },
          engine: { path: null, source: null, version: null },
          requiredFilesPass: false,
          compatibilityPassed: false,
          warnings: [],
        },
        cache: 'cached',
        daemons: { stopped: [], kept: [], note: null },
      }
    }

    // Step 0: 写之前先按「将要生效的合并值」探一遍。兼容性不通过就一个字节都不写——
    // 以前是先写再重探测，不兼容的组合照样落盘，等构建时才失败。
    // 注意必须带 `pendingOverride`：本地覆盖文件排在探测链最前面，不带它探到的永远是旧答案。
    const preview = await resolveEnvironment({
      pendingOverride: next,
      refresh: true,
      timeoutMs: REPROBE_TIMEOUT_MS,
      signal: exec.signal,
    })
    const rejection = engineVersionRejection(preview)
    if (rejection !== null) {
      return {
        ok: false,
        message: [
          'Nothing was written: the change would leave an environment the CLI does not support.',
          `  ${rejection}`,
          'Use a supported engine, or a CLI whose compatibility policy covers this version.',
        ].join('\n'),
        validated: { cli, engine },
        written: { localFile: 'skipped' as WriteState, patchFile: 'skipped' as WriteState, localPath: null, patchPath: null, backups: [] },
        shadowedBy: null,
        env: envView(preview),
        cache: preview.cache,
        daemons: { stopped: [], kept: [], note: null },
      }
    }
    // 回滚要用的原样：写之前把本地覆盖文件的字节记下来（读不了就在这里失败，还没写任何东西）。
    const previousLocal = snapshotLocalOverrides()

    // Step 1: the durable copy. A row that cannot be written is not fatal — the
    // local file still answers this session — but it must be reported.
    const patchWrite = writePatchRowPaths({
      ...(wantsCli ? { cliPath } : {}),
      ...(wantsEngine ? { enginePath } : {}),
    })
    const patchState: WriteState = patchWrite.written ? 'yes' : 'failed'
    const backups = patchWrite.backupPath === null ? [] : [patchWrite.backupPath]

    // Step 2: the copy this process reads. Its shadow is the row *as it reads
    // back now*, not as it read before the write, or the file would be born stale.
    const afterPatch = patchWrite.row
    const localWrite = writeLocalOverrides(next, patchWrite.written ? afterPatch : before)
    const localState: WriteState = localWrite.written ? 'yes' : 'failed'

    // Step 3: roll back a patch write whose companion could not be written, so a
    // failed call never leaves the two files disagreeing.
    let rolledBack = false
    if (patchWrite.written && !localWrite.written && patchWrite.backupPath !== null && patchWrite.path !== null) {
      rolledBack = restorePatchBackup(patchWrite.backupPath, patchWrite.path)
    }

    // Step 4: prove it, in this process, without waiting for a reload.
    clearEnvironmentCache()
    let snapshot = await resolveEnvironment({ refresh: true, timeoutMs: REPROBE_TIMEOUT_MS, signal: exec.signal })

    // Step 4b: 写之后再核一次。预探测和真实落盘之间磁盘可能变（另一个进程改了引擎或 CLI），
    // 真写进去的组合若不兼容，就把两份文件都退回这次调用之前的样子，并说明退回得干不干净。
    let lateReason: string | null = null
    let rollbackProblems: string[] = []
    if (localWrite.written) {
      lateReason = engineVersionRejection(snapshot)
      if (lateReason !== null) {
        rollbackProblems = undoWrites(patchWrite, previousLocal)
        clearEnvironmentCache()
        snapshot = await resolveEnvironment({ refresh: true, timeoutMs: REPROBE_TIMEOUT_MS, signal: exec.signal })
      }
    }
    const rolledBackLate = lateReason !== null
    const cliResolution = snapshot.cli
    const engineResolution = snapshot.engine

    const shadowedBy = patchWrite.written
      ? null
      : `${patchWrite.path ?? 'cordis.patch.yml'} still says cliPath=${before.cliPath ?? '(unset)'}; the local override `
        + 'carries the new value until someone edits the row'
    const ok = !rolledBackLate && localWrite.written && snapshot.cli !== null

    // Step 5: the daemons are still running on the *old* paths. Stop them so the
    // next scene/build call spawns a server that reads the new environment.
    // Gated on the local override actually landing, not on the patch row: a
    // read-only or absent cordis.patch.yml leaves the row unwritten while the
    // local override — the file this process reads — is in force.
    // 已经回滚的调用不去动 daemon：环境又变回了这次调用之前的样子。
    const reclaim = localWrite.written && !rolledBackLate
      ? await reclaimDaemons()
      : { stopped: [], kept: [], note: null }

    const lines: string[] = []
    if (rolledBackLate) {
      lines.push('Nothing was kept: the configuration that landed failed the compatibility check, so both files were restored to what they were before this call.')
      lines.push(`  ${lateReason ?? ''}`)
      for (const problem of rollbackProblems) lines.push(`  rollback problem: ${problem}`)
    } else if (ok) {
      lines.push('Environment configured and re-probed in this session.')
    } else if (rolledBack) {
      lines.push('Nothing was changed: the patch row was written but the local override could not be, so the patch was restored.')
    } else {
      lines.push('The paths validated but the environment still does not resolve.')
    }
    lines.push(`  cli: ${snapshot.cli === null ? 'NOT FOUND' : `${snapshot.cli.version ?? '?'} at ${snapshot.cli.root} (${snapshot.cli.source ?? '?'})`}`)
    lines.push(`  engine: ${engineResolution.path === null ? 'NOT FOUND' : `${engineResolution.version ?? '?'} at ${engineResolution.path} (${engineResolution.source ?? '?'})`}`)
    lines.push(`  required files: ${snapshot.requiredFilesPass ? 'PASS' : 'MISSING'}`)
    lines.push(`  patch row: ${patchState === 'yes' ? 'written' : `not written — ${patchWrite.reason ?? 'unknown reason'}`}`)
    lines.push(`  local override: ${localState === 'yes' ? `written to ${localWrite.path ?? '(unknown)'}` : `not written — ${localWrite.reason ?? 'unknown reason'}`}`)
    if (shadowedBy !== null) lines.push(`  note: ${shadowedBy}`)
    if (reclaim.stopped.length > 0) {
      lines.push(`  daemons: stopped ${reclaim.stopped.length} running server(s); the next call starts one on the new paths`)
    } else if (reclaim.kept.length > 0) {
      lines.push(`  daemons: kept ${reclaim.kept.length} server(s) that are serving a call right now — the new paths apply after they finish`)
      for (const entry of reclaim.kept) {
        lines.push(`    ${entry.projectPath} (${entry.state}, ${entry.inflight} call(s) in flight)`)
      }
      lines.push('  next step: once the running build finishes, call cocos_mcp_status with action "restart" to pick up the new paths')
    }
    if (reclaim.note !== null) lines.push(`  daemons: ${reclaim.note}`)
    for (const warning of snapshot.warnings) lines.push(`  warning: ${warning}`)
    for (const error of snapshot.errors) lines.push(`  error: ${error}`)

    return {
      ok,
      message: lines.join('\n'),
      validated: { cli, engine },
      written: {
        localFile: rolledBackLate ? 'no' as WriteState : localState,
        patchFile: rolledBack || rolledBackLate ? 'no' as WriteState : patchState,
        localPath: localWrite.path,
        patchPath: patchWrite.path,
        backups,
      },
      shadowedBy,
      env: envView(snapshot),
      cache: snapshot.cache,
      daemons: { stopped: reclaim.stopped, kept: reclaim.kept, note: reclaim.note },
    }
  },
  presentCall(args) {
    const target = args.cliPath ?? args.enginePath ?? '(clear)'
    return { card: 'generic', title: `cocos_configure_env ${target}`, kind: 'edit' }
  },
})

/** Register the configuration tool on a context. */
export function registerConfigureEnvTools(ctx: Context): void {
  ctx.tools.register(configureEnvTool)
}
