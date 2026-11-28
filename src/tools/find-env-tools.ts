/**
 * `cocos_find_env` — validate directories the user says their checkouts live in.
 *
 * The one thing this tool must not do is guess. There is no upward walk, no disk
 * scan and no remembered location: it tests exactly the directories it was
 * handed, plus the two fixed subdirectory names inside each one, because users
 * habitually paste the *parent* of `cocos-cli-main` and `engine-src` rather than
 * the checkouts themselves. That is 16 × 2 × 2 = 64 synchronous `stat` calls in
 * the worst case, which is cheap enough to stay synchronous and side-effect free.
 *
 * The answer is a list of what each candidate turned out to be, not a verdict:
 * a path that is a CLI checkout in one call and a plain directory in the next is
 * a fact about the filesystem, and the model decides what to do with it. Nothing
 * is written, cached or remembered — `cocos_configure_env` is the tool that
 * persists a decision.
 *
 * @module dsh-cocos-workbench/tools/find-env-tools
 */

import { join, resolve } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import { acceptCliCheckout } from '../env/cli.js'
import { acceptEngineRoot } from '../env/engine.js'
import { describeInstallRoot, FIXED_CLI_DIR, FIXED_ENGINE_DIR } from '../env/install-root.js'
import { COCOS_FIND_ENV } from '../gating/names.js'

/** The kinds a candidate may be tested as. */
type CandidateKind = 'cli' | 'engine'

/** Upper bound on candidates, so one call cannot become a disk scan. */
const CANDIDATE_LIMIT = 16

/** The fixed subdirectory each kind lives in when a candidate is a parent. */
const CHILD_DIRECTORY: Record<CandidateKind, string> = {
  cli: FIXED_CLI_DIR,
  engine: FIXED_ENGINE_DIR,
}

/** One accepted directory. */
interface FoundEntry {
  kind: CandidateKind
  path: string
  version: string | null
  matchedBy: 'candidate' | 'candidate-child'
}

/** One rejected candidate/kind pair. */
interface RejectedEntry {
  candidate: string
  kind: CandidateKind
  reason: string
}

/** Test one directory as one kind, returning its version or a reason. */
function test(candidate: string, kind: CandidateKind): { ok: true; version: string | null } | { ok: false; reason: string } {
  if (kind === 'cli') {
    const verdict = acceptCliCheckout(candidate)
    return verdict.ok ? { ok: true, version: verdict.version ?? null } : { ok: false, reason: verdict.reason ?? 'rejected' }
  }
  const verdict = acceptEngineRoot(candidate)
  return verdict.ok ? { ok: true, version: verdict.version ?? null } : { ok: false, reason: verdict.reason ?? 'rejected' }
}

/** Which kinds a `kind` argument asks for. */
function kindsOf(kind: 'cli' | 'engine' | 'both'): CandidateKind[] {
  return kind === 'both' ? ['cli', 'engine'] : [kind]
}

/** The tool definition. */
export const findEnvTool = defineTool({
  name: COCOS_FIND_ENV,
  description:
    'Validate candidate directories as a cocos-cli checkout or an Engine SDK root. Use this when the user says '
    + 'where their source lives. It checks only the paths you pass (plus the fixed subdirectory names inside them); '
    + 'it never walks up or scans disks. Pass a path you believe is the install root to discover both checkouts at '
    + 'once. Nothing is written or remembered — call cocos_configure_env to persist an answer.',
  parameters: {
    candidates: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Absolute directories to test, at most 16. Each is tested as a checkout itself, then as an install root '
        + 'holding cocos-cli-main/ and engine-src/.',
    },
    kind: {
      type: 'string',
      enum: ['cli', 'engine', 'both'],
      default: 'both',
      description: 'Which kind to look for. Defaults to both.',
    },
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', description: 'True when at least one candidate was accepted.' },
        message: { type: 'string', description: 'Human-readable summary of what was found and rejected.' },
        installRoot: {
          oneOf: [
            {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string', description: 'Absolute path of the fixed install root.' },
                drive: { type: 'string', description: 'Drive letter on Windows; omitted elsewhere.' },
                exists: { type: 'boolean', description: 'Whether that directory exists.' },
              },
            },
            { type: 'null' },
          ],
          description: 'The fixed install root this machine would use, or null when no profile is identifiable.',
        },
        found: {
          type: 'array',
          description: 'Every accepted directory, deduplicated by kind and real path.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              kind: { type: 'string', description: 'cli | engine.' },
              path: { type: 'string', description: 'Absolute path that was accepted.' },
              version: {
                oneOf: [{ type: 'string' }, { type: 'null' }],
                description: 'Version from package.json, or null when it declares none.',
              },
              matchedBy: {
                type: 'string',
                description: 'candidate when the path itself matched, candidate-child when a fixed subdirectory did.',
              },
            },
          },
        },
        rejected: {
          type: 'array',
          description: 'Every candidate/kind pair that was tested and refused, with the reason.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              candidate: { type: 'string', description: 'The directory that was tested.' },
              kind: { type: 'string', description: 'cli | engine.' },
              reason: { type: 'string', description: 'Why it was refused, e.g. "dist/cli.js not found".' },
            },
          },
        },
      },
    },
    render(_args, value) {
      return [{ type: 'text', text: value.message ?? 'cocos_find_env produced no summary' }]
    },
  },
  async execute(args) {
    const requested = Array.isArray(args.candidates) ? args.candidates : []
    const kinds = kindsOf(args.kind ?? 'both')
    const found: FoundEntry[] = []
    const rejected: RejectedEntry[] = []
    const seen = new Set<string>()

    const record = (kind: CandidateKind, path: string, version: string | null, matchedBy: FoundEntry['matchedBy']): void => {
      const key = `${kind}|${path}`
      if (seen.has(key)) return
      seen.add(key)
      found.push({ kind, path, version, matchedBy })
    }

    for (const raw of requested.slice(0, CANDIDATE_LIMIT)) {
      const candidate = resolve(raw)
      for (const kind of kinds) {
        const direct = test(candidate, kind)
        if (direct.ok) {
          record(kind, candidate, direct.version, 'candidate')
          continue
        }
        const child = join(candidate, CHILD_DIRECTORY[kind])
        const nested = test(child, kind)
        if (nested.ok) {
          record(kind, child, nested.version, 'candidate-child')
          continue
        }
        // Report the direct reason: the child's "directory not found" is the
        // consequence of the same fact, and two reasons for one candidate reads
        // as two problems.
        rejected.push({ candidate, kind, reason: direct.reason })
      }
    }

    const installRoot = describeInstallRoot()
    const lines: string[] = []
    if (found.length === 0) {
      lines.push('None of the candidate directories is a cocos-cli checkout or an Engine SDK root.')
    } else {
      for (const entry of found) {
        const label = entry.kind === 'cli' ? 'cocos-cli' : 'Engine SDK'
        const suffix = entry.matchedBy === 'candidate-child' ? ' (found in its fixed subdirectory)' : ''
        lines.push(`${label}: ${entry.path}${entry.version === null ? '' : ` (${entry.version})`}${suffix}`)
      }
    }
    if (rejected.length > 0) {
      lines.push('Rejected:')
      for (const entry of rejected) {
        lines.push(`  ${entry.candidate} as ${entry.kind}: ${entry.reason}`)
      }
    }
    lines.push(
      found.length === 0
        ? 'Check the path: a cocos-cli checkout holds dist/cli.js, an Engine SDK root holds a package.json with a version.'
        : 'Call cocos_configure_env with these paths to make them the answer this plugin uses.',
    )

    return {
      ok: found.length > 0,
      message: lines.join('\n'),
      installRoot: {
        path: installRoot.path,
        ...(installRoot.drive === null ? {} : { drive: installRoot.drive }),
        exists: installRoot.exists,
      },
      found,
      rejected,
    }
  },
  presentCall(args) {
    const count = Array.isArray(args.candidates) ? args.candidates.length : 0
    return { card: 'generic', title: `cocos_find_env ${count} candidate(s)`, kind: 'read' }
  },
})

/** Register the candidate-validation tool on a context. */
export function registerFindEnvTools(ctx: Context): void {
  ctx.tools.register(findEnvTool)
}
