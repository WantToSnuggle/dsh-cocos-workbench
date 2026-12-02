/**
 * The codes and the rejection class of the run flow, in a module nothing imports back.
 *
 * `run.ts` imports `routes.ts` for the panel's platform selection, `routes.ts` imports
 * `routes-run.ts`, and `routes-run.ts` reads these values *while it evaluates* (`RUN_CODES`).
 * With the definitions in `run.ts`, reaching `run.ts` first turned that cycle into a
 * temporal-dead-zone error — which is exactly what happens once a tool imports it.
 * `run.ts` re-exports everything here, so importers of `./run.js` are unaffected.
 *
 * @module dsh-cocos-workbench/workbench/run-codes
 */

/** Used when neither the request nor the panel picked a platform. */
export const DEFAULT_RUN_PLATFORM = 'web-mobile'

/**
 * The `no-project` code as the frozen route contract names it.
 *
 * `WB_CODES.noProject` is `'no-project'`, but design §8.3 step 1 and the route
 * contract both spell this one `run.no-project`. The `run.` prefix is how the
 * *server* groups the orchestration domain apart from the request domain (see
 * `statusFor` in `routes.ts`: `run.*` answers 200, request errors answer 4xx).
 * The client does not parse the prefix — it reads `body.ok` / `body.code` /
 * `body.message` and nothing else.
 */
export const RUN_NO_PROJECT = 'run.no-project'

/**
 * Reported when a build for this project has already spent its time budget.
 *
 * `/run` never waits, so this only fires in the window between the manager's
 * deadline and the task settling. It exists because the alternative answer —
 * `{ phase: 'building' }` forever — is exactly the "the spinner never stops"
 * failure in design §9.
 */
export const RUN_BUILD_TIMEOUT = 'run.build-timeout'

/**
 * Raised when the run cannot start at all; `code` is the wire code.
 *
 * A class of its own rather than `WorkbenchHttpError` because `routes.ts` imports
 * the run flow: reusing that class would make the cycle load-order sensitive
 * instead of merely live-binding sensitive.
 */
export class RunRejectedError extends Error {
  readonly code: string
  readonly hint: string | undefined

  constructor(code: string, message: string, hint?: string) {
    super(message)
    this.name = 'RunRejectedError'
    this.code = code
    this.hint = hint
  }
}
