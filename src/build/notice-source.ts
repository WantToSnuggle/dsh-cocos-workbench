/**
 * The build completion notice's message-source identity.
 *
 * Session format v4 requires a producer-owned source kind: the retired
 * `{ kind: 'plugin', plugin: '…' }` wrapper is refused at admission with
 * `format v4 message requires a producer-owned source kind`, and
 * `MessageSourceMap` is merge-extensible with no catch-all `plugin` kind. A
 * producer therefore owns its kind outright, and the kind a plugin wrapper
 * becomes during the v3→v4 migration is `plugin:<package name>` — so declaring
 * exactly that keeps a stored notice and a freshly minted one identical.
 *
 * Kept in a leaf with no cordis or node imports: importing it must not pull the
 * rest of the plugin (and its optional peers) into a type-only context.
 *
 * @module dsh-cocos-workbench/build/notice-source
 */

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'plugin:dsh-cocos-workbench': {
      readonly kind: 'plugin:dsh-cocos-workbench'
    }
  }
}

/** Source of the build completion notice: one producer-owned kind, no private fields. */
export const BUILD_NOTICE_SOURCE: Readonly<{ readonly kind: 'plugin:dsh-cocos-workbench' }> = Object.freeze({
  kind: 'plugin:dsh-cocos-workbench',
})
