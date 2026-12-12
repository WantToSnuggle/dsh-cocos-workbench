/**
 * `game-design/`: the project's design notes, as the document page reads,
 * writes, creates and deletes them.
 *
 * **Why a directory of its own, outside `assets/`.** `assets/` belongs to the
 * Cocos asset database: every file there gets a `.meta` sidecar, is imported
 * into `library/`, and can be pulled into a build. A design note is none of
 * those things, so putting one there would mean the engine tracking a document
 * it has no use for. `game-design/` sits next to `assets/` instead, and the
 * engine never looks at it.
 *
 * **Flat, deliberately.** Documents live directly in `game-design/`, not in
 * subdirectories. The page shows a single list of names, which is what it was
 * asked to show; a nested tree would add a path-shaped argument to every route
 * for a structure nobody asked to navigate. A name is therefore one segment, and
 * {@link assertSafeName} can reject anything that is not one — which is a much
 * smaller hole to argue about than a traversal-checked relative path.
 *
 * **Every destructive step is recoverable.** Overwriting backs the previous
 * bytes up to `game-design/.backup/` first, and deleting moves them there too.
 * The backup directory is skipped by {@link listDocs} so it never shows up as a
 * document, and {@link pruneBackups} keeps the newest {@link BACKUPS_KEPT} per
 * name so a page that saves every few seconds cannot fill the disk.
 *
 * @module dsh-cocos-workbench/workbench/docs
 */

import {
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, join, resolve, sep } from 'node:path'

import { pruneBackups } from '../env/fs-util.js'
import { WB_CODES, type WorkbenchCode } from './types.js'

/** The directory design notes live in, relative to the project root. */
export const DESIGN_DIR = 'game-design'

/** Where previous revisions go. Inside {@link DESIGN_DIR}, never listed. */
export const DESIGN_BACKUP_DIR = '.backup'

/**
 * 文档插图落盘的子目录，相对 `game-design/`。
 *
 * 与 `DESIGN_BACKUP_DIR` 平级但用途相反：`.backup` 是历史版本、从不出现在列表里，
 * 这个是文档正文要引用的素材，属于文档的一部分。**不放在 `assets/`**，因为
 * `assets/` 是游戏要打包的资源，而设计文档里的参考图、moodboard 通常不进包。
 * 文档写 `images/xxx.png`，相对路径以 `.md` 所在目录为基准。
 */
export const DESIGN_IMAGE_DIR = 'images'

/**
 * The largest document this module will read or write, in bytes.
 *
 * 512 KB is roughly 170k Chinese characters — several times the longest design
 * document anyone writes by hand. The cap exists so one accidental paste of a
 * minified file cannot turn a save into a 40 MB request the browser then has to
 * render.
 */
export const MAX_DOC_BYTES = 512 * 1024

/** How many revisions of one document are kept. */
const BACKUPS_KEPT = 10

/**
 * The generated index document's name.
 *
 * Lives beside the documents it indexes rather than in a hidden folder: the
 * point of an index is that a reader — or an agent handed `@game-design/索引.md`
 * — can reach it from the same list as everything else, and `.backup/` is the
 * only thing this page hides.
 *
 * It is **rewritten** on every save, create, rename, copy and delete. The body
 * says so in its own first lines, because a user who edits it by hand would
 * otherwise lose that edit on the next save with no explanation.
 */
export const DESIGN_INDEX_NAME = '索引.md'

/**
 * Documents larger than this get no headings in the index.
 *
 * `listDocs` runs on every poll of the page (once per 5 s), and reading every
 * document in full on every poll would turn a 10-document folder into a few MB
 * of disk traffic per tick. 64 KB is far above a design document with headings
 * worth indexing; anything larger is an outlier that the index simply skips.
 */
const HEADINGS_MAX_BYTES = 64 * 1024

/** One row in the document list. */
export interface DesignDocEntry {
  /** File name including `.md`. */
  readonly name: string
  readonly size: number
  readonly mtimeMs: number
}

/** `GET /docs` payload. */
export interface DesignDocListing {
  /** Absolute path of the directory, whether or not it exists. */
  readonly dir: string
  /**
   * False when the project has no `game-design/` yet.
   *
   * Not an error: a project created before this feature existed simply has no
   * directory, and the page offers to create one. Answering 404 would make an
   * ordinary state look like a fault.
   */
  readonly exists: boolean
  readonly entries: readonly DesignDocEntry[]
}

/** `GET /docs/file` payload. */
export interface DesignDoc {
  readonly name: string
  readonly content: string
  readonly size: number
  readonly mtimeMs: number
  /**
   * Absolute path of the file.
   *
   * Carried so the page can label a quote with where the text came from without
   * rebuilding the path from the project root and the directory name — the two
   * places that would have to agree are in different modules.
   */
  readonly path: string
  /**
   * Every heading in this document, in document order.
   *
   * The page needs the slugs to build `文件.md#小节` references. It cannot compute
   * them itself without a second copy of {@link slugifyHeading} — and a copy that
   * drifts by one character sends the reader to the top of the file instead of
   * the section. So the server that owns the rule ships the result.
   */
  readonly headings: readonly DesignDocHeading[]
}

/** The outcome of a successful write or create. */
export interface DesignDocWrite {
  readonly name: string
  readonly size: number
  /** Absolute path of the backup holding the previous bytes; null for a create. */
  readonly backupPath: string | null
}

/** The outcome of a successful delete. */
export interface DesignDocRemoval {
  readonly name: string
  /** Absolute path of the backup the bytes now live in. */
  readonly backupPath: string
}

/** The outcome of a successful rename. */
export interface DesignDocRename {
  readonly from: string
  readonly to: string
}

/**
 * A refusal the route layer turns into an envelope.
 *
 * `code` is a {@link WB_CODES} value rather than a private string so the HTTP
 * status mapping in `routes.ts` stays the single place that decides 400 vs 404
 * vs 413.
 */
export class DocsError extends Error {
  readonly code: WorkbenchCode
  readonly hint: string | undefined

  constructor(code: WorkbenchCode, message: string, hint?: string) {
    super(message)
    this.name = 'DocsError'
    this.code = code
    this.hint = hint
  }
}

// ---------------------------------------------------------------------------
// Path safety.
// ---------------------------------------------------------------------------

/**
 * Characters no document name may contain.
 *
 * The set is Windows' own (`< > : " / \ | ? *` plus control characters), not a
 * POSIX one: a name this module accepted but NTFS refused would fail at
 * `writeFileSync` with an errno the user cannot act on, long after the request
 * looked well-formed.
 */
const FORBIDDEN_IN_NAME = /[<>:"/\\|?*\u0000-\u001f]/

/**
 * Windows device names, which cannot be used as file names even with an
 * extension (`CON.md` is still `CON`).
 */
const RESERVED_NAMES = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
])

function invalidName(message: string): DocsError {
  return new DocsError(
    WB_CODES.docsInvalidName,
    message,
    `Use a plain name ending in .md, with no slashes, no drive letters and none of < > : " | ? *.`,
  )
}

/**
 * Validate a document name and return it trimmed.
 *
 * Everything here is a lexical rule, and each one exists because the name ends
 * up as a path segment:
 *
 * - a separator or a colon would address something outside the directory;
 * - `.` / `..` are not names, and a leading dot would hide the file from the
 *   list *and* collide with {@link DESIGN_BACKUP_DIR};
 * - a name without `.md` would let the page open a `.json` as prose.
 *
 * @throws DocsError `docs.invalid-name`.
 */
export function assertSafeName(raw: string): string {
  const name = raw.trim()
  if (name === '') {
    throw invalidName('A document name is required.')
  }
  if (FORBIDDEN_IN_NAME.test(name)) {
    throw invalidName(`"${name}" contains a character that is not allowed in a file name.`)
  }
  if (name === '.' || name === '..') {
    throw invalidName(`"${name}" is not a document name.`)
  }
  if (name.startsWith('.')) {
    throw invalidName(`"${name}" starts with a dot, which this page reserves for its backup folder.`)
  }
  if (!name.toLowerCase().endsWith('.md')) {
    throw invalidName(`"${name}" is not a Markdown file: the name must end in .md.`)
  }
  const stem = name.slice(0, name.length - 3).toLowerCase()
  if (stem === '') {
    throw invalidName('The name needs something before ".md".')
  }
  if (RESERVED_NAMES.has(stem)) {
    throw invalidName(`"${name}" is a reserved device name on Windows and cannot be created.`)
  }
  return name
}

/**
 * Lexically contain `candidate` inside `root`, with **both sides resolved**.
 *
 * The same rule as `assets.ts:155`, kept as its own copy for the same reason
 * that one is a copy: exporting a private helper across modules makes it part of
 * a public API it was never designed for.
 */
function isInside(root: string, candidate: string): boolean {
  const base = resolve(root)
  const target = resolve(candidate)
  if (target === base) return true
  const prefix = base.endsWith(sep) ? base : base + sep
  return target.startsWith(prefix)
}

/** Absolute path of the design directory for a project. */
export function designDirOf(projectRoot: string): string {
  return join(resolve(projectRoot), DESIGN_DIR)
}

/**
 * Resolve a name to an absolute path inside the design directory, or throw.
 *
 * Three gates, and the third is the one that matters after the fact: a name is
 * checked lexically, resolved against the directory, and — for anything that
 * exists — compared again through `realpathSync`, which is the only way to catch
 * a symlink whose *name* is inside and whose *target* is not.
 *
 * @param mustExist - when true, a missing file is `docs.not-found`; when false
 *   (the create path) a missing file is the point.
 */
function resolveDocPath(projectRoot: string, rawName: string, mustExist: boolean): {
  dir: string
  file: string
} {
  const name = assertSafeName(rawName)
  const dir = designDirOf(projectRoot)

  if (!existsSync(dir)) {
    throw new DocsError(
      WB_CODES.docsNoDir,
      `This project has no ${DESIGN_DIR}/ directory yet.`,
      `Create it from the document page, or make the folder ${DESIGN_DIR} in the project root.`,
    )
  }

  const candidate = join(dir, name)
  if (!isInside(dir, candidate)) {
    throw new DocsError(
      WB_CODES.docsOutsideProject,
      `"${name}" resolves outside ${DESIGN_DIR}/.`,
      `Document names must stay inside ${DESIGN_DIR}/.`,
    )
  }

  if (!mustExist) return { dir, file: candidate }

  if (!existsSync(candidate)) {
    throw new DocsError(
      WB_CODES.docsNotFound,
      `No such document: ${name}`,
      'It may have been renamed or deleted outside the panel; reload the list.',
    )
  }
  let real: string
  try {
    real = realpathSync(candidate)
  } catch {
    throw new DocsError(WB_CODES.docsNotFound, `No such document: ${name}`)
  }
  let realDir: string
  try {
    realDir = realpathSync(dir)
  } catch {
    realDir = dir
  }
  if (!isInside(realDir, real)) {
    throw new DocsError(
      WB_CODES.docsOutsideProject,
      `"${name}" escapes ${DESIGN_DIR}/ through a link.`,
      `Document names must stay inside ${DESIGN_DIR}/.`,
    )
  }
  return { dir, file: real }
}

// ---------------------------------------------------------------------------
// Headings and the index.
// ---------------------------------------------------------------------------

/** One heading, as the index lists it. */
export interface DesignDocHeading {
  /** `1` for `#`, `6` for `######`. */
  readonly level: number
  /** The heading text with its `#` marks and trailing `#`s removed. */
  readonly text: string
  /**
   * The fragment that addresses this heading: `设计文档.md#核心循环`.
   *
   * Stable across saves as long as the heading text is unchanged, because it is
   * derived from the text alone — no counters, no offsets. Duplicates within one
   * document get `-2`, `-3`, … in document order, which is what every Markdown
   * renderer does and therefore what a reader's browser will scroll to.
   */
  readonly slug: string
}

/**
 * Strip the characters a fragment cannot carry.
 *
 * The set is punctuation only: CJK characters, Latin letters and digits all
 * survive, because `#核心循环` is a perfectly good fragment and transliterating
 * it would make the slug unreadable in the very documents that use it.
 */
function slugifyHeading(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[`*_~[\]()<>#!?:;,.·、。，；：！？「」『』《》〈〉“”‘’|\\/]/gu, '')
    .replace(/\s+/gu, '-')
    .replace(/-+/gu, '-')
    .replace(/^-|-$/gu, '')
}

/**
 * Every ATX heading in one document, in document order.
 *
 * Fenced code blocks are skipped: a `# comment` inside a shell snippet is not a
 * section, and an index that listed it would send a reader to a fragment that
 * does not exist. Both fence styles are recognised (``` and ~~~), and a fence is
 * only closed by its own marker at the same or greater length — the rule
 * CommonMark uses, which is what stops a ```` ``` ```` inside a ```` ```` ````
 * block from closing it early.
 */
export function extractHeadings(content: string): DesignDocHeading[] {
  const headings: DesignDocHeading[] = []
  const seen = new Map<string, number>()
  let fence: { marker: string; length: number } | null = null

  for (const line of content.split(/\r?\n/u)) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line)
    if (fenceMatch !== null) {
      const run = fenceMatch[1] ?? ''
      const info = fenceMatch[2] ?? ''
      const marker = run.slice(0, 1)
      const length = run.length
      if (fence === null) {
        fence = { marker, length }
        continue
      }
      // A closing fence carries no info string; anything else is content.
      if (marker === fence.marker && length >= fence.length && info.trim() === '') {
        fence = null
        continue
      }
    }
    if (fence !== null) continue

    const headingMatch = /^ {0,3}(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/u.exec(line)
    if (headingMatch === null) continue
    const marks = headingMatch[1] ?? ''
    const text = (headingMatch[2] ?? '').trim()
    if (text === '') continue
    const base = slugifyHeading(text)
    if (base === '') continue
    const count = seen.get(base) ?? 0
    seen.set(base, count + 1)
    headings.push({ level: marks.length, text, slug: count === 0 ? base : `${base}-${count + 1}` })
  }
  return headings
}

/** `YYYY-MM-DD HH:mm` in local time, for the index's mtime column. */
function shortStamp(mtimeMs: number): string {
  const date = new Date(mtimeMs)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + ` ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** Human-readable size, coarse on purpose: the index is a map, not a report. */
function shortSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * Render the index for one project, without touching the disk.
 *
 * Kept pure so the content can be asserted in a test and so a caller that only
 * wants to know what the index *would* say does not have to write it.
 *
 * The shape is deliberately a list of links rather than a table: the page
 * renders Markdown, and a link is what makes a fragment clickable — which is the
 * whole point of addressing sections.
 */
export function renderIndex(projectRoot: string): string {
  const dir = designDirOf(projectRoot)
  const lines: string[] = [
    '# 设计文档索引',
    '',
    '> 这份文件由 dsh-cocos-workbench 自动生成，每次保存、新建、重命名、复制或删除文档后重写。',
    '> 在这里手改的内容会在下一次保存后消失；要改就改对应的文档。',
    '',
  ]

  const listing = listDocs(projectRoot)
  const documents = listing.entries.filter((entry) => entry.name !== DESIGN_INDEX_NAME)
  if (documents.length === 0) {
    lines.push('（还没有设计文档。）', '')
    return lines.join('\n')
  }

  for (const entry of documents) {
    lines.push(`## ${entry.name}`, '')
    lines.push(`${shortSize(entry.size)} · 最后修改 ${shortStamp(entry.mtimeMs)}`, '')

    let headings: DesignDocHeading[] = []
    if (entry.size <= HEADINGS_MAX_BYTES) {
      try {
        headings = extractHeadings(readFileSync(join(dir, entry.name), 'utf8'))
      } catch {
        // 读不了就只列文件名：索引少几行，比整份索引生成失败强。
        headings = []
      }
    }
    // 文档自己的 `# 标题` 就是文档名，重复一遍只是噪音。
    const sections = headings.filter((heading) => heading.level > 1)
    if (sections.length === 0) {
      lines.push('- （这份文档还没有小节）', '')
      continue
    }
    for (const section of sections) {
      const indent = '  '.repeat(Math.max(0, section.level - 2))
      lines.push(`${indent}- [${section.text}](${entry.name}#${section.slug})`)
    }
    lines.push('')
  }
  return lines.join('\n')
}

/**
 * Rewrite the index file to match the directory.
 *
 * **Never throws.** Every caller is a write that has already succeeded; failing
 * it because the index could not be written would report a successful save as a
 * failure. A stale index is a smaller problem than a save the user has to redo.
 *
 * No `.backup/` entry: the index is derived data, and one backup per save would
 * push the ten revisions the real documents are entitled to out of the folder.
 *
 * @returns true when the file on disk now matches what {@link renderIndex}
 *   would produce.
 */
export function refreshIndex(projectRoot: string): boolean {
  try {
    const dir = designDirOf(projectRoot)
    if (!existsSync(dir)) return false
    const body = renderIndex(projectRoot)
    const target = join(dir, DESIGN_INDEX_NAME)
    const current = existsSync(target) ? readFileSync(target, 'utf8') : null
    // 内容没变就不写：每次保存都动一次 mtime 会让「最后修改」这列对索引自己撒谎。
    if (current === body) return true
    writeFileSync(target, body, 'utf8')
    return true
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Listing.
// ---------------------------------------------------------------------------

/**
 * List the documents in `game-design/`.
 *
 * A missing directory is reported as `exists: false` with no entries rather
 * than as an error: it is the normal state of every project created before this
 * page existed, and the page has a button for it.
 *
 * Only `.md` files are listed. The backup directory is skipped by name, and any
 * other dot-prefixed entry is skipped too — a stray `.DS_Store` is not a
 * document, and offering it to the reader would open a binary in a textarea.
 */
export function listDocs(projectRoot: string): DesignDocListing {
  const dir = designDirOf(projectRoot)
  if (!existsSync(dir)) return { dir, exists: false, entries: [] }

  let names: string[]
  try {
    names = readdirSync(dir)
  } catch (error) {
    throw new DocsError(
      WB_CODES.docsWriteFailed,
      `Cannot read ${dir}: ${error instanceof Error ? error.message : String(error)}`,
      'Check the folder permissions, then reload the page.',
    )
  }

  const entries: DesignDocEntry[] = []
  for (const name of names) {
    if (name.startsWith('.')) continue
    if (!name.toLowerCase().endsWith('.md')) continue
    const file = join(dir, name)
    let stats
    try {
      stats = statSync(file)
    } catch {
      // 读不了的一个条目不该让整页列不出来：跳过它，其余照常返回。
      continue
    }
    if (!stats.isFile()) continue
    entries.push({ name, size: stats.size, mtimeMs: stats.mtimeMs })
  }
  entries.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  return { dir, exists: true, entries }
}

// ---------------------------------------------------------------------------
// Reading.
// ---------------------------------------------------------------------------

/**
 * Read one document.
 *
 * @throws DocsError `docs.not-found` when it is missing, `docs.too-large` when
 *   it exceeds {@link MAX_DOC_BYTES}.
 */
export function readDoc(projectRoot: string, rawName: string): DesignDoc {
  const { file } = resolveDocPath(projectRoot, rawName, true)
  const name = basename(file)

  let size: number
  try {
    size = statSync(file).size
  } catch (error) {
    throw new DocsError(
      WB_CODES.docsNotFound,
      `Cannot read ${name}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (size > MAX_DOC_BYTES) {
    throw new DocsError(
      WB_CODES.docsTooLarge,
      `${name} is ${size} bytes, larger than the ${MAX_DOC_BYTES}-byte limit.`,
      'Edit it in an editor outside the panel, or split it into smaller documents.',
    )
  }

  let content: string
  try {
    content = readFileSync(file, 'utf8')
  } catch (error) {
    throw new DocsError(
      WB_CODES.docsNotFound,
      `Cannot read ${name}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  return { name, content, size, mtimeMs: statSync(file).mtimeMs, path: file, headings: extractHeadings(content) }
}

// ---------------------------------------------------------------------------
// Writing.
// ---------------------------------------------------------------------------

/** `YYYYMMDD-HHmmss` in local time, matching the settings backups' naming. */
function localStamp(now: Date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
    + `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

/** The backup directory, created on demand. */
function backupDirOf(dir: string): string {
  const backupDir = join(dir, DESIGN_BACKUP_DIR)
  mkdirSync(backupDir, { recursive: true })
  return backupDir
}

/**
 * Copy the current bytes of `file` into the backup directory.
 *
 * @returns the absolute backup path, or null when there was nothing to back up
 *   (a create).
 */
function backUp(dir: string, file: string, name: string, now?: Date): string | null {
  if (!existsSync(file)) return null
  const backupDir = backupDirOf(dir)
  const base = join(backupDir, `${name}.bak-${localStamp(now)}`)
  let target = base
  for (let sequence = 2; existsSync(target) && sequence < 1000; sequence += 1) {
    target = `${base}-${sequence}`
  }
  copyFileSync(file, target)
  return target
}

/**
 * Refuse to write, delete or rename the generated index.
 *
 * The index is a projection of the other documents. Letting one of these
 * through would either be undone by the next save (write), leave the index
 * pointing at a document that no longer exists (delete), or leave a file whose
 * name no longer matches the projection's (rename).
 *
 * @throws DocsError `docs.index-generated`.
 */
function refuseGenerated(name: string): void {
  if (name !== DESIGN_INDEX_NAME) return
  throw new DocsError(
    WB_CODES.docsIndexGenerated,
    `${DESIGN_INDEX_NAME} is generated from the other documents and cannot be changed directly.`,
    `Edit the document you want to change; ${DESIGN_INDEX_NAME} is rewritten on the next save.`,
  )
}

/**
 * Rewrite the index after a successful change.
 *
 * Called at the end of every write path rather than from the route layer: the
 * routes already have five call sites and a sixth would be added by whoever
 * writes the next one. `refreshIndex` never throws, so this cannot turn a
 * successful write into a failed request.
 */
function reindex(projectRoot: string): void {
  refreshIndex(projectRoot)
}

/**
 * Write one document, backing up whatever was there first.
 *
 * The write itself is `<file>.tmp` + `rename`, which is atomic on both NTFS and
 * POSIX: a concurrent reader sees either the old document or the new one, never
 * a half-written one. A failed rename restores the backup, so a save that
 * reports failure has not cost the user their previous text.
 *
 * @throws DocsError `docs.too-large` before anything touches the disk,
 *   `docs.write-failed` when the write fails (the backup is restored first).
 */
export function writeDoc(projectRoot: string, rawName: string, content: string): DesignDocWrite {
  const { dir, file } = resolveDocPath(projectRoot, rawName, true)
  const name = basename(file)
  refuseGenerated(name)

  const bytes = Buffer.byteLength(content, 'utf8')
  if (bytes > MAX_DOC_BYTES) {
    throw new DocsError(
      WB_CODES.docsTooLarge,
      `The new content is ${bytes} bytes, larger than the ${MAX_DOC_BYTES}-byte limit.`,
      'Nothing was written. Split the document, or trim it before saving.',
    )
  }

  let backupPath: string | null
  try {
    backupPath = backUp(dir, file, name)
  } catch (error) {
    throw new DocsError(
      WB_CODES.docsWriteFailed,
      `Could not back up ${name} before writing: ${error instanceof Error ? error.message : String(error)}`,
      'Nothing was changed. Check free disk space and folder permissions, then save again.',
    )
  }

  const temp = `${file}.tmp`
  try {
    writeFileSync(temp, content, 'utf8')
    renameSync(temp, file)
  } catch (error) {
    try {
      if (existsSync(temp)) unlinkSync(temp)
    } catch {
      // 残留的 .tmp 只是碍眼；回滚才是要紧的。
    }
    if (backupPath !== null) {
      try {
        copyFileSync(backupPath, file)
      } catch {
        // 恢复不了也只能靠错误信息里的备份路径手工找回。
      }
    }
    throw new DocsError(
      WB_CODES.docsWriteFailed,
      `Could not write ${name}: ${error instanceof Error ? error.message : String(error)}`,
      backupPath === null
        ? 'Nothing was changed.'
        : `The previous content was restored from ${backupPath}.`,
    )
  }

  // 回读：`saved` 只有在磁盘上的字节确实是刚写的内容时才算数。
  const verified = readFileSync(file, 'utf8')
  if (verified !== content) {
    if (backupPath !== null) {
      try {
        copyFileSync(backupPath, file)
      } catch {
        // 同上。
      }
    }
    throw new DocsError(
      WB_CODES.docsWriteFailed,
      `Wrote ${name} but reading it back returned different bytes.`,
      backupPath === null
        ? 'Nothing was changed.'
        : `The previous content was restored from ${backupPath}.`,
    )
  }

  if (backupPath !== null) pruneBackups(join(join(dir, DESIGN_BACKUP_DIR), name), BACKUPS_KEPT)
  reindex(projectRoot)
  return { name, size: bytes, backupPath }
}

/**
 * Create a new document.
 *
 * Refuses to overwrite: an existing name is `docs.exists`, not a silent
 * replacement. The page's "new document" box is the one place a user types a
 * name without seeing what is already there, so a collision is far more likely
 * to be a mistake than an intent.
 *
 * The design directory is created when missing, which is what makes the page's
 * "create the folder" button a single request rather than two.
 *
 * @throws DocsError `docs.exists`, `docs.invalid-name`, `docs.write-failed`.
 */
export interface DesignImageWrite {
  /** 文档正文里该写的相对路径，形如 `images/hero.png`。 */
  relativePath: string
  /** 实际落盘的文件名；重名时会带 `_1`、`_2` 后缀。 */
  name: string
  /** 是否因为重名而改了名字。 */
  renamed: boolean
  size: number
}

/**
 * 把一张图片存进 `game-design/images/`，返回文档里该写的相对路径。
 *
 * **为什么是复制而不是引用 `assets/`。** 从系统资源管理器拖进文档的图，本来
 * 就不在项目里；从资源页拖进来的图，用户要的是「这张图进游戏」，这时前端会
 * 走另一条路（直接写 `../assets/...` 引用，不复制）。这个函数只负责前者：
 * 让文档自包含，整个 `game-design/` 打包发出去就能读。
 *
 * **重名不覆盖。** 与 `writeAsset` 同一个理由，但这里更严格一点：文档引用的是
 * 相对路径，覆盖一张旧图会让**已经写好的文档**在没人动它的情况下改变内容。
 * 所以退让到 `name_1.png`，并且把实际名字回给调用方。
 *
 * @throws DocsError `docs.invalid-name`、`docs.too-large`、`docs.write-failed`。
 */
export function saveDocImage(options: {
  projectRoot: string
  /** 建议的文件名，只取最后一段；非法字符会被替换。 */
  name: string
  data: Buffer
}): DesignImageWrite {
  const projectRoot = resolve(options.projectRoot)
  const dir = join(designDirOf(projectRoot), DESIGN_IMAGE_DIR)

  if (options.data.length > MAX_DOC_BYTES) {
    throw new DocsError(
      WB_CODES.docsTooLarge,
      `The image is ${options.data.length} bytes, larger than the ${MAX_DOC_BYTES}-byte limit.`,
      '压缩到 512 KB 以内再插入，或把原图留在素材库里、文档只引用它。',
    )
  }

  try {
    mkdirSync(dir, { recursive: true })
  } catch (error) {
    throw new DocsError(
      WB_CODES.docsWriteFailed,
      `Cannot create ${dir}: ${error instanceof Error ? error.message : String(error)}`,
      'Check that the project folder still exists and is writable.',
    )
  }

  // 只取最后一段：浏览器传来的可能是 `C:\Users\x\Desktop\a.png` 或 `a/b.png`。
  // 换成安全字符而不是直接拒绝——一张叫 `截图 2026-12-09 17.42.33.png` 的图
  // 是用户的真实文件，不该因为名字里有空格和冒号就插不进去。
  const raw = basename(String(options.name ?? '').replace(/\\/g, '/')).trim()
  const cleaned = raw === '' ? 'image' : raw.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
  const stem = cleaned.replace(/\.[^.]*$/, '') || 'image'
  const ext = /\.[^.]*$/.test(cleaned) ? cleaned.slice(cleaned.lastIndexOf('.')) : ''
  const safeStem = RESERVED_NAMES.has(stem.toLowerCase()) ? stem + '_' : stem

  let name = safeStem + ext
  for (let attempt = 1; attempt <= 99; attempt += 1) {
    const target = join(dir, name)
    if (!isInside(dir, target)) {
      throw new DocsError(WB_CODES.docsOutsideProject, `"${name}" resolves outside ${DESIGN_DIR}/.`)
    }
    // `wx` 是这里的全部并发保障：两个面板同时拖同一张图，内核只会让一个成功。
    try {
      writeFileSync(target, options.data, { flag: 'wx' })
      return {
        relativePath: DESIGN_IMAGE_DIR + '/' + name,
        name: name,
        renamed: name !== safeStem + ext,
        size: options.data.length,
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EEXIST') {
        throw new DocsError(
          WB_CODES.docsWriteFailed,
          `Could not save ${name}: ${error instanceof Error ? error.message : String(error)}`,
          'Check the folder permissions and free disk space.',
        )
      }
      name = safeStem + '_' + attempt + ext
    }
  }
  throw new DocsError(
    WB_CODES.docsWriteFailed,
    `Too many files named like ${safeStem}${ext} in ${DESIGN_DIR}/${DESIGN_IMAGE_DIR}/.`,
    'Rename or remove some of them first.',
  )
}

export interface DesignImageFile {
  buffer: Buffer
  contentType: string
  size: number
  mtimeMs: number
}

/**
 * 图片扩展名 → Content-Type。
 *
 * 只登记文档插图会遇到的类型。刻意**不含** `text/html`、`image/svg+xml` 之外的
 * 脚本类型：一个 `.html` 被当图片请求时要落成 `application/octet-stream`，
 * 而不是在面板的源里当成页面跑起来。
 */
const DOC_IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jfif': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
}

/**
 * 读 `game-design/images/` 里的一个文件，给 `GET /docs/image` 用。
 *
 * 三道闸与 `assets.ts` 的同名函数一致，但根换成 `game-design/images/`：
 * 名字先做词法检查，再解析成绝对路径，最后对**存在**的文件用 `realpathSync`
 * 复核——只有最后一步能挡住一个名字在里面、目标在外面的符号链接。
 *
 * @throws DocsError `docs.invalid-name`、`docs.not-found`、`docs.too-large`。
 */
export function readDocImage(options: {
  projectRoot: string
  relativePath?: string | undefined
}): DesignImageFile {
  const projectRoot = resolve(options.projectRoot)
  const designRoot = designDirOf(projectRoot)
  const imageRoot = join(designRoot, DESIGN_IMAGE_DIR)

  const requested = String(options.relativePath ?? '').trim().replace(/\\/g, '/')
  if (requested === '') {
    throw new DocsError(WB_CODES.docsInvalidName, 'A `path` query parameter is required.',
      'Pass path=images/name.png.')
  }

  // 以 `game-design/` 为基准解析，而不是 `game-design/images/`：
  // 前端传过来的就是 markdown 里写的那个字符串（`images/hero.png`），
  // 两边基准一致才不用在调用方做字符串裁剪——裁剪是越界检查最爱出错的地方。
  const candidate = resolve(designRoot, requested)
  if (!isInside(imageRoot, candidate)) {
    throw new DocsError(WB_CODES.docsOutsideProject,
      `"${requested}" resolves outside ${DESIGN_DIR}/${DESIGN_IMAGE_DIR}/.`)
  }

  let real: string
  try {
    real = realpathSync(candidate)
  } catch {
    throw new DocsError(WB_CODES.docsNotFound, `Not found: ${requested}`,
      'The image may have been moved or renamed; update the path in the document.')
  }
  let realRoot: string
  try {
    realRoot = realpathSync(imageRoot)
  } catch {
    throw new DocsError(WB_CODES.docsNotFound,
      `This project has no ${DESIGN_DIR}/${DESIGN_IMAGE_DIR}/ directory.`,
      'Drag an image into the document to create it.')
  }
  if (!isInside(realRoot, real)) {
    throw new DocsError(WB_CODES.docsOutsideProject,
      `"${requested}" resolves outside ${DESIGN_DIR}/${DESIGN_IMAGE_DIR}/.`)
  }

  let stats
  try {
    stats = statSync(real)
  } catch {
    throw new DocsError(WB_CODES.docsNotFound, `Not found: ${requested}`)
  }
  if (!stats.isFile()) {
    throw new DocsError(WB_CODES.docsNotFound, `Not a file: ${requested}`)
  }
  if (stats.size > MAX_DOC_BYTES) {
    throw new DocsError(WB_CODES.docsTooLarge,
      `${requested} is ${stats.size} bytes; the limit is ${MAX_DOC_BYTES} bytes.`,
      '压缩这张图，或把它留在素材库里、文档只引用路径。')
  }

  const lower = real.toLowerCase()
  const dot = lower.lastIndexOf('.')
  const ext = dot === -1 ? '' : lower.slice(dot)

  return {
    buffer: readFileSync(real),
    contentType: DOC_IMAGE_TYPES[ext] ?? 'application/octet-stream',
    size: stats.size,
    mtimeMs: stats.mtimeMs,
  }
}

export function createDoc(projectRoot: string, rawName: string, content = ''): DesignDocWrite {
  const name = assertSafeName(rawName)
  refuseGenerated(name)
  const dir = designDirOf(projectRoot)

  try {
    mkdirSync(dir, { recursive: true })
  } catch (error) {
    throw new DocsError(
      WB_CODES.docsWriteFailed,
      `Cannot create ${dir}: ${error instanceof Error ? error.message : String(error)}`,
      'Check that the project folder still exists and is writable.',
    )
  }

  const file = join(dir, name)
  if (!isInside(dir, file)) {
    throw new DocsError(WB_CODES.docsOutsideProject, `"${name}" resolves outside ${DESIGN_DIR}/.`)
  }
  if (existsSync(file)) {
    throw new DocsError(
      WB_CODES.docsExists,
      `${name} already exists.`,
      'Pick another name, or open the existing document and edit it.',
    )
  }

  const bytes = Buffer.byteLength(content, 'utf8')
  if (bytes > MAX_DOC_BYTES) {
    throw new DocsError(
      WB_CODES.docsTooLarge,
      `The initial content is ${bytes} bytes, larger than the ${MAX_DOC_BYTES}-byte limit.`,
      'Create it empty and write the content in the editor instead.',
    )
  }

  // `wx` fails when the file appeared between the check above and this call,
  // which is the one race the `existsSync` cannot close.
  try {
    writeFileSync(file, content, { encoding: 'utf8', flag: 'wx' })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EEXIST') {
      throw new DocsError(
        WB_CODES.docsExists,
        `${name} already exists.`,
        'Pick another name, or open the existing document and edit it.',
      )
    }
    throw new DocsError(
      WB_CODES.docsWriteFailed,
      `Could not create ${name}: ${error instanceof Error ? error.message : String(error)}`,
      'Check the folder permissions and free disk space.',
    )
  }

  reindex(projectRoot)
  return { name, size: bytes, backupPath: null }
}

/**
 * Delete one document, keeping its bytes in the backup directory.
 *
 * Deleting is a `copy` followed by `rm`, not a `rename` into `.backup/`: a
 * rename would be cheaper, but it loses the timestamp in the backup name and
 * would silently overwrite a same-second revision. A failed copy aborts before
 * anything is removed, so a delete that reports failure has deleted nothing.
 *
 * @throws DocsError `docs.not-found`, `docs.write-failed`.
 */
export function removeDoc(projectRoot: string, rawName: string): DesignDocRemoval {
  const { dir, file } = resolveDocPath(projectRoot, rawName, true)
  const name = basename(file)
  refuseGenerated(name)

  let backupPath: string
  try {
    const written = backUp(dir, file, name)
    if (written === null) {
      throw new DocsError(WB_CODES.docsNotFound, `No such document: ${name}`)
    }
    backupPath = written
  } catch (error) {
    if (error instanceof DocsError) throw error
    throw new DocsError(
      WB_CODES.docsWriteFailed,
      `Could not back up ${name} before deleting: ${error instanceof Error ? error.message : String(error)}`,
      'Nothing was deleted. Check free disk space and folder permissions.',
    )
  }

  try {
    rmSync(file, { force: true })
  } catch (error) {
    throw new DocsError(
      WB_CODES.docsWriteFailed,
      `Could not delete ${name}: ${error instanceof Error ? error.message : String(error)}`,
      `Its content is safe in ${backupPath}; the file itself is still there.`,
    )
  }

  pruneBackups(join(join(dir, DESIGN_BACKUP_DIR), name), BACKUPS_KEPT)
  reindex(projectRoot)
  return { name, backupPath }
}

/**
 * Make sure `game-design/` exists, for the project-creation skeleton.
 *
 * @returns true when the directory is there afterwards.
 */
export function ensureDesignDir(projectRoot: string): boolean {
  try {
    mkdirSync(designDirOf(projectRoot), { recursive: true })
    return true
  } catch {
    return false
  }
}

/**
 * Rename one document.
 *
 * A plain `renameSync` inside the same directory, which is atomic: a reader
 * either sees the old name or the new one, never both or neither. The bytes are
 * not copied and the file's mtime is preserved, because a rename is not an edit.
 *
 * **No backup.** The old bytes still exist under the new name; backing them up
 * would leave a `.backup/` copy that looks like a deleted revision of a document
 * that is still there. The old *name* is not recoverable from the panel, which
 * is the one thing a rename costs — so the page offers rename rather than
 * delete-and-recreate precisely because the content survives.
 *
 * The destination is refused when it exists (`docs.exists`) rather than
 * overwriting: `renameSync` on Windows replaces the target silently, which would
 * destroy a document the user was not looking at.
 *
 * @throws DocsError `docs.invalid-name`, `docs.not-found`, `docs.exists`,
 *   `docs.write-failed`.
 */
export function renameDoc(projectRoot: string, rawFrom: string, rawTo: string): DesignDocRename {
  const { dir, file: source } = resolveDocPath(projectRoot, rawFrom, true)
  const from = basename(source)
  refuseGenerated(from)
  const to = assertSafeName(rawTo)
  refuseGenerated(to)
  if (to === from) return { from, to }

  const target = join(dir, to)
  if (!isInside(dir, target)) {
    throw new DocsError(WB_CODES.docsOutsideProject, `"${to}" resolves outside ${DESIGN_DIR}/.`)
  }
  if (existsSync(target)) {
    throw new DocsError(
      WB_CODES.docsExists,
      `${to} already exists.`,
      'Pick another name, or rename the existing document instead.',
    )
  }

  try {
    renameSync(source, target)
  } catch (error) {
    throw new DocsError(
      WB_CODES.docsWriteFailed,
      `Could not rename ${from} to ${to}: ${error instanceof Error ? error.message : String(error)}`,
      'The document is unchanged. Check that neither file is open in another program.',
    )
  }

  // 备份目录里旧名字的副本跟着改名，否则 `.backup/战斗设计.md.bak-*` 会一直
  // 挂在一个已经不存在的文档名下，而 pruneBackups 是按当前名字清旧的——那些
  // 副本就再也不会被清掉，越积越多。
  try {
    const backupDir = join(dir, DESIGN_BACKUP_DIR)
    const prefix = from + '.bak-'
    for (const entry of readdirSync(backupDir)) {
      if (!entry.startsWith(prefix)) continue
      try {
        renameSync(join(backupDir, entry), join(backupDir, to + '.bak-' + entry.slice(prefix.length)))
      } catch {
        // 备份改名失败不该让重命名本身报错：文件已经改好了，备份只是历史。
      }
    }
    pruneBackups(join(backupDir, to), BACKUPS_KEPT)
  } catch {
    // 备份目录不存在（这份文档从没被改过），没什么可搬的。
  }

  reindex(projectRoot)
  return { from, to }
}

/**
 * Copy one document to a new name.
 *
 * A byte copy, not a rename: the source stays. The new file is created with the
 * `wx` flag so a name that appeared between the `existsSync` check and the copy
 * is refused rather than silently overwritten — the same race `createDoc` closes.
 *
 * The copy carries the source's content but **not** its `.backup/` history: the
 * copy is a new document, and inheriting another document's revisions would make
 * `.backup/` claim the copy once had text it never had.
 *
 * @throws DocsError `docs.invalid-name`, `docs.not-found`, `docs.exists`,
 *   `docs.too-large`, `docs.write-failed`.
 */
export function copyDoc(projectRoot: string, rawFrom: string, rawTo: string): DesignDocWrite {
  const { dir, file: source } = resolveDocPath(projectRoot, rawFrom, true)
  const from = basename(source)
  refuseGenerated(from)
  const to = assertSafeName(rawTo)
  refuseGenerated(to)
  if (to === from) {
    throw new DocsError(
      WB_CODES.docsExists,
      `${to} already exists.`,
      'A copy needs a different name from the document it copies.',
    )
  }

  const target = join(dir, to)
  if (!isInside(dir, target)) {
    throw new DocsError(WB_CODES.docsOutsideProject, `"${to}" resolves outside ${DESIGN_DIR}/.`)
  }
  if (existsSync(target)) {
    throw new DocsError(
      WB_CODES.docsExists,
      `${to} already exists.`,
      'Pick another name, or delete the existing document first.',
    )
  }

  // 大小检查在拷贝之前：超限的文档本来就不该存在（写入时已经拦过），但磁盘上
  // 可能有别人手工放进去的大文件，拷一份会把问题复制成两份。
  const bytes = statSync(source).size
  if (bytes > MAX_DOC_BYTES) {
    throw new DocsError(
      WB_CODES.docsTooLarge,
      `${from} is ${bytes} bytes, larger than the ${MAX_DOC_BYTES}-byte limit.`,
      'Open it and trim it before copying.',
    )
  }

  try {
    copyFileSync(source, target, constants.COPYFILE_EXCL)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EEXIST') {
      throw new DocsError(WB_CODES.docsExists, `${to} already exists.`, 'Pick another name.')
    }
    throw new DocsError(
      WB_CODES.docsWriteFailed,
      `Could not copy ${from} to ${to}: ${error instanceof Error ? error.message : String(error)}`,
      'Check the folder permissions and free disk space.',
    )
  }

  reindex(projectRoot)
  return { name: to, size: bytes, backupPath: null }
}
