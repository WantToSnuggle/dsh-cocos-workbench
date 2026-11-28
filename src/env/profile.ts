/**
 * Where this DSH profile keeps its per-profile files.
 *
 * Two files live here. `cordis.patch.yml` is the loader's own patch list, where
 * a repair suggestion tells the user to paste a `cliPath`; `cocos-env.local.json`
 * is this plugin's profile-local override, which the `cocos_configure_env` tool
 * writes so a new answer takes effect in the same session. Both are derived from
 * the environment DSH itself exports — no install prefix is hard-coded.
 *
 * @module dsh-cocos-workbench/env/profile
 */

import { join } from 'node:path'

/** A profile directory plus which rule found it. */
export interface ProfileDirectory {
  /** Absolute directory, or null when nothing identifies the profile. */
  path: string | null
  /** `profile`: `DSH_PROFILE_DIR`; `home`: derived from `DSH_HOME`. */
  scope: 'profile' | 'home' | 'none'
}

/**
 * The directory that holds this profile's loader patches and this plugin's own
 * override file.
 *
 * `DSH_PROFILE_DIR` wins because DSH exports it verbatim; otherwise the profile
 * is derived from `DSH_HOME` + `DSH_PROFILE`, and finally `DSH_HOME` alone.
 * Returns `{ path: null, scope: 'none' }` when neither is set, so callers can
 * degrade to in-memory behaviour instead of inventing a location.
 */
export function profileDirectory(): ProfileDirectory {
  const profileDir = process.env.DSH_PROFILE_DIR
  if (profileDir !== undefined && profileDir.trim() !== '') {
    return { path: profileDir, scope: 'profile' }
  }
  const home = process.env.DSH_HOME
  if (home === undefined || home.trim() === '') return { path: null, scope: 'none' }
  const profile = process.env.DSH_PROFILE
  if (profile !== undefined && profile.trim() !== '') {
    return { path: join(home, 'profiles', profile), scope: 'profile' }
  }
  return { path: home, scope: 'home' }
}

/**
 * Where DSH keeps this profile's loader patches.
 *
 * A missing `cliPath` / `enginePath` is a *configuration* problem, and the only
 * place that configuration can be written is the `cocos4` entry in the profile's
 * `cordis.patch.yml`. Telling the user to "set `cliPath`" is useless unless the
 * message names that file. Returns `null` when nothing identifies the profile —
 * the caller then describes the file by role instead.
 */
export function profilePatchPath(): string | null {
  const directory = profileDirectory()
  return directory.path === null ? null : join(directory.path, 'cordis.patch.yml')
}

/**
 * Where this plugin keeps the override it can write by itself.
 *
 * The patch file above is the durable answer, but it only takes effect when the
 * profile is loaded again, and the loader owns its shape. This file is the
 * session-local mirror: the `cocos_configure_env` tool writes both, and the
 * probe chain reads this one first. It carries a `shadow` fingerprint of the
 * patch row at write time, so a later hand-edit of that row makes this file
 * obsolete instead of silently winning — see `readLocalOverrides`.
 *
 * Returns `null` when nothing identifies the profile.
 */
export function localOverridesPath(): string | null {
  const directory = profileDirectory()
  return directory.path === null ? null : join(directory.path, 'cocos-env.local.json')
}
