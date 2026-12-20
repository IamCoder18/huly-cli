import type { Doc, Ref, Space, Class, Data } from '@hcengineering/core'
import corePkg from '@hcengineering/core'
import type { PlatformClient } from '@hcengineering/api-client'
import textPkg from '@hcengineering/text'
import textCorePkg from '@hcengineering/text-core'
import textMarkdownPkg from '@hcengineering/text-markdown'
import type { PlatformClientWithMarkup } from '../types/markup-operations.js'
import { connectAccountCli } from '../transport/sdk.js'
import { normalizeSocialKey } from '../auth/social.js'

const { htmlToJSON, htmlToMarkup: textHtmlToMarkup } = textPkg
const { jsonToMarkup, markupToJSON } = textCorePkg
const { markdownToMarkup, markupToMarkdown } = textMarkdownPkg

const platformGenerateId: (() => Ref<Doc>) | undefined = (
  corePkg as unknown as { generateId?: (join?: string) => string }
).generateId

import { connectCli } from '../transport/sdk.js'
import { resolveRef, resolveRefs, buildIndex } from '../transport/ref-resolver.js'
import { shouldJson, json, table, type TableColumn, success, bulkRemoved } from '../output/format.js'
import { withSpinner } from '../output/progress.js'
import { CliError, ExitCode } from '../output/errors.js'
import { deleteDoc } from '../commands/dry-run.js'

/**
 * Sanitize HTML input before converting to prosemirror markup. The
 * prosemirror HTML parser uses `preserveWhitespace: 'full'`, so any literal
 * newline *between tags* becomes a phantom empty paragraph in the doc tree.
 * Newlines *inside* a text node (e.g. inside `<p>hello\nworld</p>`) are
 * preserved so the round-trip keeps the word boundary.
 */
export function normalizeMarkupInput(html: string): string {
  return (
    html
      .replace(/\r\n?/g, '\n')
      // Match whitespace that includes a newline only when it sits between
      // a `>` (end of one tag) and a `<` (start of the next). Removing the
      // whitespace entirely (not collapsing to a single space) prevents the
      // prosemirror parser from creating a text node of `" "` between the
      // two block elements, which would otherwise render as a phantom gap.
      .replace(/>\s*\n\s*</g, '><')
  )
}

/**
 * Convert raw HTML markup (what users pass to `--body`) to the prosemirror-JSON
 * markup format the collaborator actually expects. Without this conversion,
 * `markupToJSON` on the read side falls back to wrapping the raw HTML in a
 * single text node inside one paragraph — every `<h1>`, `<strong>`, etc.
 * shows up as visible text, not a rendered element.
 */
export function htmlToMarkup(html: string): string {
  const json = htmlToJSON(normalizeMarkupInput(html))
  return jsonToMarkup(json)
}

/**
 * Convert markdown text to the prosemirror-JSON markup format.
 */
export function mdToMarkup(md: string): string {
  return markdownToMarkup(md)
}

/**
 * Convert HTML to markup using the `@hcengineering/text` package's
 * `htmlToMarkup` (single-call alternative to htmlToJSON + jsonToMarkup).
 */
export function rawHtmlToMarkup(html: string): string {
  return textHtmlToMarkup(normalizeMarkupInput(html))
}

export function generateId(): Ref<Doc> {
  if (platformGenerateId) return platformGenerateId() as Ref<Doc>
  // Test-env fallback: produce a non-empty string id even when the platform
  // package isn't fully wired (e.g. vitest ESM module caching).
  return `gen-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}` as Ref<Doc>
}

/**
 * Convert user-provided body text to the prosemirror-JSON markup format the
 * collaborator expects. Pass-through dispatch by `kind`:
 *
 *   - 'markup'   (default) : input is HTML; goes through htmlToJSON → jsonToMarkup.
 *   - 'html'             : same path, kept as alias for clarity at call sites.
 *   - 'markdown'         : input is GitHub-flavored Markdown; goes through
 *                         text-markdown's markdownToMarkup.
 *
 * Empty / undefined body short-circuits to '' — uploading an empty blob
 * wastes MinIO storage and the prosemirror conversion would otherwise
 * produce an empty doc that the server round-trips as a phantom paragraph.
 */
function convertMarkup(body: string | undefined, kind: 'markup' | 'markdown' | 'html' | 'raw'): string {
  if (body === undefined || body.length === 0) return ''
  // 'raw': body is already prosemirror-JSON markup (e.g. a snapshot restore
  // or a message-derived issue description) — pass through untouched.
  if (kind === 'raw') return body
  if (kind === 'markdown') return mdToMarkup(body)
  if (kind === 'html') return rawHtmlToMarkup(body)
  return htmlToMarkup(body)
}

/**
 * Valid empty prosemirror doc. Sent when a caller asks to clear a
 * collaborative field — the collaborator rejects raw `''` (not a valid
 * prosemirror-JSON payload) and rejects a doc containing a single empty
 * paragraph (creates a stray visible node). An empty content array is the
 * canonical "no nodes" form.
 */
const EMPTY_PROSEMIRROR_DOC = '{"type":"doc","content":[]}'

/**
 * Upload body content via the SDK's `MarkupOperations.uploadMarkup` and
 * return the resulting MarkupBlobRef. The body is converted to
 * prosemirror-JSON before being sent.
 */
export async function uploadMarkup(
  client: PlatformClient,
  objectClass: Ref<Class<Doc>>,
  objectId: Ref<Doc>,
  objectAttr: string,
  body: string | undefined,
  kind: 'markup' | 'markdown' | 'html' | 'raw' = 'markup',
): Promise<string> {
  const converted = convertMarkup(body, kind)
  // Skip the round-trip entirely when there's no body. The ydoc gets
  // created lazily on first read or update; without a blob there is
  // nothing to upload and no ref to record.
  if (converted.length === 0) return ''
  // The PlatformClient interface doesn't expose `markup`, but PlatformClientImpl
  // does (set in its constructor). Cast for the runtime access. Guard the
  // specific sub-call so a partial/mock surface fails with a clear error
  // rather than a TypeError.
  const ops = (client as unknown as PlatformClientWithMarkup).markup
  if (ops?.uploadMarkup === undefined) {
    throw new CliError(
      ExitCode.Server,
      'client.markup.uploadMarkup is not available on this PlatformClient',
      'ensure you are connected to a recent Huly platform that exposes MarkupOperations',
    )
  }
  return await ops.uploadMarkup(objectClass, objectId, objectAttr, converted, 'markup')
}

/**
 * Update the ydoc binary for a collaborative field via the SDK's
 * underlying `CollaboratorClient.updateMarkup` (which calls `updateContent`
 * RPC). The ydoc is the source of truth for collaborative content once
 * it exists.
 *
 * On the first call (no ydoc exists yet) the collaborator auto-creates the
 * ydoc from the supplied markup. Passing an empty body clears the existing
 * ydoc contents (forwarded as a valid empty prosemirror doc — the
 * collaborator rejects raw `''`); `body === undefined` is treated as
 * "no-op" so callers that pass through optional flag values don't
 * accidentally clear.
 */
export async function updateMarkup(
  client: PlatformClient,
  objectClass: Ref<Class<Doc>>,
  objectId: Ref<Doc>,
  objectAttr: string,
  body: string | undefined,
  kind: 'markup' | 'markdown' | 'html' | 'raw' = 'markup',
): Promise<void> {
  if (body === undefined) return
  // Empty body must be sent as a valid prosemirror doc, not the raw '' —
  // the collaborator's `updateContent` RPC rejects anything that does
  // not parse as prosemirror-JSON.
  const converted = body.length === 0 ? EMPTY_PROSEMIRROR_DOC : convertMarkup(body, kind)
  await writeMarkup(client, objectClass, objectId, objectAttr, converted)
}

/**
 * Write an already-converted prosemirror-JSON markup string verbatim.
 * Used by snapshot restore, where the source markup must not be re-parsed
 * as HTML/markdown.
 */
export async function updateMarkupRaw(
  client: PlatformClient,
  objectClass: Ref<Class<Doc>>,
  objectId: Ref<Doc>,
  objectAttr: string,
  markupJson: string,
): Promise<void> {
  await writeMarkup(client, objectClass, objectId, objectAttr, markupJson)
}

async function writeMarkup(
  client: PlatformClient,
  objectClass: Ref<Class<Doc>>,
  objectId: Ref<Doc>,
  objectAttr: string,
  converted: string,
): Promise<void> {
  const ops = (client as unknown as PlatformClientWithMarkup).markup
  // Newer SDKs expose the public `MarkupOperations.updateMarkup(class, id,
  // attr, value, format)`; the pinned 0.7.423 SDK does not, so feature-
  // detect it and fall back to the private collaborator hack when absent.
  // `converted` is always prosemirror-JSON here, hence format 'markup'.
  if (typeof ops?.updateMarkup === 'function') {
    await ops.updateMarkup(objectClass, objectId, objectAttr, converted, 'markup')
    return
  }
  if (typeof ops?.collaborator?.updateMarkup === 'function') {
    await ops.collaborator.updateMarkup({ objectClass, objectId, objectAttr }, converted)
    return
  }
  throw new CliError(
    ExitCode.Server,
    'client.markup.updateMarkup/collaborator.updateMarkup is not available on this PlatformClient',
    'ensure you are connected to a recent Huly platform that exposes MarkupOperations',
  )
}

/**
 * Core audit fields. Since s0.7.445 these are `@ReadOnly()` in the model —
 * the server stamps them on every write, so user-supplied values in generic
 * `--set`/`--unset` paths are dead writes that must be rejected loudly
 * instead of silently tolerated.
 */
export const AUDIT_KEYS = [
  '_id',
  '_class',
  'space',
  'createdOn',
  'createdBy',
  'modifiedOn',
  'modifiedBy',
] as const

export function assertWritableKeys(keys: Iterable<string>): void {
  for (const k of keys) {
    if ((AUDIT_KEYS as readonly string[]).includes(k)) {
      throw new CliError(
        ExitCode.Validation,
        `field "${k}" is a read-only audit field`,
        'audit fields (createdOn/createdBy/modifiedOn/modifiedBy/_id/_class/space) are stamped by the server and cannot be set',
      )
    }
  }
}

type MarkupNodeLike = {
  type: string
  content?: MarkupNodeLike[]
  attrs?: Record<string, unknown>
  marks?: Array<{ type: string; attrs?: Record<string, unknown> }>
  text?: string
  [k: string]: unknown
}

function markupNodeHasCalloutOrGif(node: unknown): boolean {
  if (node === null || typeof node !== 'object') return false
  const n = node as MarkupNodeLike
  if (n.type === 'callout' || n.type === 'gif') return true
  return (n.content ?? []).some(markupNodeHasCalloutOrGif)
}

/**
 * Shim newer prosemirror nodes (`callout`, `gif` — added server-side in
 * s0.7.445) into shapes the pinned 0.7.423 `text-markdown` serializer
 * understands, mirroring upstream's own markdown projections:
 *   - `callout` → `blockquote` headed by a `[!NOTE]` paragraph
 *     (GitHub admonition syntax; kind is always 'info' in this model).
 *   - `gif` → `image` carrying src (falling back to the blob `file-id`),
 *     alt and dimensions.
 */
export function shimMarkupForPinned(node: MarkupNodeLike): MarkupNodeLike {
  const content = node.content?.map(shimMarkupForPinned)
  if (node.type === 'callout') {
    return {
      type: 'blockquote',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: '[!NOTE]' }] }, ...(content ?? [])],
    }
  }
  if (node.type === 'gif') {
    const attrsIn = node.attrs ?? {}
    const attrs: Record<string, unknown> = {}
    const src = attrsIn.src ?? attrsIn['file-id']
    if (src !== undefined) attrs.src = src
    for (const k of ['alt', 'width', 'height', 'title']) {
      if (attrsIn[k] !== undefined) attrs[k] = attrsIn[k]
    }
    return { type: 'image', attrs }
  }
  return content !== undefined ? { ...node, content } : node
}

/**
 * Read markup through `fetchMarkup`, shimming `callout`/`gif` nodes for the
 * pinned markdown serializer when present. Without the shim the pinned
 * serializer drops web-created callout/gif content in `--markdown` output.
 * Content without those nodes takes the normal SDK path (which also
 * resolves reference/image URLs against the server config).
 */
export async function fetchMarkupRead(
  client: PlatformClient,
  objectClass: Ref<Class<Doc>>,
  objectId: Ref<Doc>,
  objectAttr: string,
  ref: unknown,
  format: 'markup' | 'markdown' | 'html',
): Promise<string> {
  if (format !== 'markdown') {
    return await client.fetchMarkup(objectClass, objectId, objectAttr, ref as never, format)
  }
  try {
    const raw = await client.fetchMarkup(objectClass, objectId, objectAttr, ref as never, 'markup')
    const parsed = markupToJSON(String(raw ?? '')) as MarkupNodeLike
    if (!markupNodeHasCalloutOrGif(parsed)) {
      return await client.fetchMarkup(objectClass, objectId, objectAttr, ref as never, 'markdown')
    }
    return markupToMarkdown(shimMarkupForPinned(parsed))
  } catch {
    return await client.fetchMarkup(objectClass, objectId, objectAttr, ref as never, format)
  }
}

/**
 * Concatenate two prosemirror-JSON markup strings (prefix content first).
 * Used to prepend a quote block to a freshly converted message body.
 */
export function prependMarkup(prefixMarkup: string, bodyMarkup: string): string {
  const prefix = markupToJSON(prefixMarkup) as MarkupNodeLike
  const body = markupToJSON(bodyMarkup) as MarkupNodeLike
  return jsonToMarkup({
    type: 'doc',
    content: [...(prefix.content ?? []), ...(body.content ?? [])],
  })
}

const DELETE_GAP_MS = 100

/**
 * Heuristic for detecting that the server returned raw prosemirror-JSON
 * markup instead of converted Markdown. Used to warn the user when the
 * `markupToMarkdown` step fails silently (fix for #19).
 *
 * The prosemirror JSON form always starts with `{"type":"doc"` (the JSON
 * object literal begins with `{`, `"type":"doc"` follows on the same or
 * next line, with arbitrary whitespace between them depending on the
 * pretty-printer). Markdown output never begins with `{` for normal Huly
 * content. Empty strings are not raw markup (treated as "no body").
 */
const RAW_MARKUP_PREFIX = /^\{\s*"type"\s*:\s*"doc"/

export function looksLikeRawMarkup(s: string | null | undefined): boolean {
  if (s === null || s === undefined || s.length === 0) return false
  return RAW_MARKUP_PREFIX.test(s.trimStart())
}

/**
 * Surface a markdown-conversion fallback to the user. Prints a warning to
 * stderr and exits non-zero if `HULY_MARKDOWN_FALLBACK_FAIL=1` is set.
 * Centralized here so the wording stays consistent across every
 * `* get --markdown` path.
 */
export function warnMarkdownFallback(): void {
  console.error('warning: markdown conversion unavailable — server returned raw prosemirror markup')
  console.error('hint: pass --raw-markup to see the stored markup, or retry once the converter is restored')
  if (process.env.HULY_MARKDOWN_FALLBACK_FAIL === '1') process.exit(ExitCode.Server)
}

export interface GlobalRunOpts {
  json?: boolean
  ci?: boolean
  markdown?: boolean
  rawMarkup?: boolean
  dryRun?: boolean
  minimal?: boolean
  yes?: boolean
  workspace?: string
  url?: string
}

export interface ListRunOpts extends GlobalRunOpts {
  limit?: number
  offset?: number
}

export interface ListOpts<T extends Doc> {
  classId: Ref<Class<T>>
  query?: (opts: ListRunOpts) => Record<string, unknown>
  columns: () => Array<TableColumn<Record<string, unknown>>>
  label?: string
}

export function makeList<T extends Doc>(opts: ListOpts<T>) {
  return async function runList(listOpts: ListRunOpts = {}): Promise<void> {
    const client = await connectCli({ url: listOpts.url, workspace: listOpts.workspace })
    try {
      const query = (opts.query ?? (() => ({})))(listOpts)
      const docs = (await withSpinner(
        `Loading ${opts.label ?? 'records'}…`,
        () => client.findAll(opts.classId, query as any),
        listOpts,
      )) as unknown as T[]
      let r = docs
      if (listOpts.offset && listOpts.offset > 0) r = r.slice(listOpts.offset)
      if (listOpts.limit && listOpts.limit > 0) r = r.slice(0, listOpts.limit)
      if (shouldJson({ json: listOpts.json, ci: listOpts.ci })) {
        json(r)
        return
      }
      table(r as unknown as Record<string, unknown>[], opts.columns())
    } finally {
      await client.close()
    }
  }
}

export interface GetOpts<T extends Doc> {
  classId: Ref<Class<T>>
  identifierField?: keyof T
  defaultProjectIdentifier?: string
  markdownAttr?: keyof T
  columns?: () => Array<TableColumn<Record<string, unknown>>>
  label?: string
}

export function makeGet<T extends Doc>(opts: GetOpts<T>) {
  return async function runGet(
    ref: string,
    runOpts: GlobalRunOpts & { defaultProjectIdentifier?: string } = {},
  ): Promise<void> {
    const client = await connectCli({ url: runOpts.url, workspace: runOpts.workspace })
    try {
      const id = await resolveRef(ref, {
        client,
        classId: opts.classId as Ref<Class<Doc>>,
        identifierField: opts.identifierField as string | undefined,
        defaultProjectIdentifier: runOpts.defaultProjectIdentifier,
      })
      const doc = (await client.findOne(opts.classId, { _id: id as Ref<T> })) as T | undefined
      if (!doc) throw new CliError(ExitCode.NotFound, `${opts.label ?? 'record'} ${ref} not found`)

      if ((runOpts.markdown || runOpts.rawMarkup) && opts.markdownAttr) {
        const raw = (doc as Record<string, unknown>)[opts.markdownAttr as string]
        if (raw) {
          try {
            const body = await fetchMarkupRead(
              client,
              opts.classId as Ref<Class<Doc>>,
              doc._id,
              opts.markdownAttr as string,
              raw as any,
              runOpts.rawMarkup ? 'markup' : 'markdown',
            )
            const bodyStr = String(body ?? '')
            if (runOpts.markdown && looksLikeRawMarkup(bodyStr)) {
              warnMarkdownFallback()
            }
            console.log(bodyStr)
            return
          } catch {
            console.log(String(raw))
            return
          }
        }
      }
      if (shouldJson({ json: runOpts.json, ci: runOpts.ci })) {
        json(doc)
        return
      }
      if (opts.columns) {
        table([doc as unknown as Record<string, unknown>], opts.columns())
      } else {
        console.log(`${(doc as Record<string, unknown>)._id}\n${JSON.stringify(doc, null, 2)}`)
      }
    } finally {
      await client.close()
    }
  }
}

export interface CreateOpts<T extends Doc> {
  classId: Ref<Class<T>>
  resolveSpace?: (client: PlatformClient, createOpts: any) => Promise<Ref<Space>>
  defaults?: (client: PlatformClient, createOpts: any) => Promise<Partial<Data<T>>>
  applyBody?: (attrs: Record<string, unknown>, createOpts: any) => Record<string, unknown>
  label?: string
}

export function makeCreate<T extends Doc>(opts: CreateOpts<T>) {
  return async function runCreate(
    createOpts: GlobalRunOpts & Record<string, unknown> & { title?: string },
  ): Promise<Ref<T>> {
    const client = await connectCli({ url: createOpts.url, workspace: createOpts.workspace })
    try {
      const space = await (opts.resolveSpace
        ? opts.resolveSpace(client, createOpts)
        : ((createOpts.space as Ref<Space> | undefined) ??
          Promise.reject(new CliError(ExitCode.Validation, 'missing --space'))))
      const data: Record<string, unknown> = {}
      if (opts.defaults) Object.assign(data, await opts.defaults(client, createOpts))
      for (const [k, v] of Object.entries(createOpts)) {
        if (['json', 'ci', 'markdown', 'dryRun', 'minimal', 'yes', 'workspace', 'url', 'space'].includes(k))
          continue
        if (v === undefined) continue
        data[k] = v
      }
      const finalData = opts.applyBody ? opts.applyBody(data, createOpts) : data
      if (createOpts.dryRun) {
        console.log(`would create ${opts.label ?? 'record'}:`)
        console.log(JSON.stringify({ _class: opts.classId, space, data: finalData }, null, 2))
        return '' as Ref<T>
      }
      const id = await withSpinner(
        `Creating ${opts.label ?? 'record'}…`,
        () => client.createDoc(opts.classId, space as Ref<Space>, finalData as any),
        createOpts,
      )
      if (shouldJson({ json: createOpts.json, ci: createOpts.ci })) {
        json({ _id: id, ...finalData })
      } else {
        success('created', id)
      }
      return id
    } finally {
      await client.close()
    }
  }
}

export interface UpdateOpts<T extends Doc> {
  classId: Ref<Class<T>>
  resolveSpace?: (client: PlatformClient, doc: T, updateOpts: any) => Promise<Ref<Space>>
  identifierField?: keyof T
  defaultProjectIdentifier?: string
  label?: string
}

export function makeUpdate<T extends Doc>(opts: UpdateOpts<T>) {
  return async function runUpdate(
    ref: string,
    updateOpts: GlobalRunOpts & {
      set?: string[]
      unset?: string[]
      defaultProjectIdentifier?: string
      [k: string]: unknown
    },
  ): Promise<void> {
    const client = await connectCli({ url: updateOpts.url, workspace: updateOpts.workspace })
    try {
      const id = await resolveRef(ref, {
        client,
        classId: opts.classId as Ref<Class<Doc>>,
        identifierField: opts.identifierField as string | undefined,
        defaultProjectIdentifier: updateOpts.defaultProjectIdentifier,
      })
      const doc = (await client.findOne(opts.classId, { _id: id as Ref<T> })) as T | undefined
      if (!doc) throw new CliError(ExitCode.NotFound, `${opts.label ?? 'record'} ${ref} not found`)

      const ops: Record<string, unknown> = {}
      for (const item of updateOpts.set ?? []) {
        const eq = item.indexOf('=')
        if (eq < 0)
          throw new CliError(ExitCode.Validation, `invalid --set entry (expected key=value): ${item}`)
        const k = item.slice(0, eq).trim()
        let v: unknown = item.slice(eq + 1).trim()
        if (v === 'true') v = true
        else if (v === 'false') v = false
        else if (/^-?\d+(\.\d+)?$/.test(String(v))) v = Number(v)
        ops[k] = v
      }
      for (const k of updateOpts.unset ?? []) ops[k] = null
      for (const [k, v] of Object.entries(updateOpts)) {
        if (
          [
            'set',
            'unset',
            'json',
            'ci',
            'markdown',
            'rawMarkup',
            'dryRun',
            'minimal',
            'yes',
            'workspace',
            'url',
            'defaultProjectIdentifier',
          ].includes(k)
        )
          continue
        if (v === undefined) continue
        ops[k] = v
      }

      // Audit fields are server-stamped (@ReadOnly() since s0.7.445);
      // reject them in --set/--unset/typed flags instead of writing dead values.
      assertWritableKeys(Object.keys(ops))

      if (Object.keys(ops).length === 0) {
        throw new CliError(
          ExitCode.Validation,
          'no update fields provided',
          'pass --set key=value, --unset key, or a typed flag',
        )
      }

      const space = opts.resolveSpace
        ? await opts.resolveSpace(client, doc, updateOpts)
        : (doc as unknown as { space: Ref<Space> }).space

      if (updateOpts.dryRun) {
        console.log(`would update ${opts.label ?? 'record'} ${id}:`)
        console.log(JSON.stringify({ _class: opts.classId, objectId: id, space, ops }, null, 2))
        return
      }
      await withSpinner(
        'Updating…',
        () => client.updateDoc(opts.classId, space as Ref<Space>, id as Ref<T>, ops as any),
        updateOpts,
      )
      console.log(`updated ${opts.label ?? 'record'}: ${id}`)
    } finally {
      await client.close()
    }
  }
}

export interface DeleteOpts<T extends Doc> {
  classId: Ref<Class<T>>
  identifierField?: keyof T
  defaultProjectIdentifier?: string
  label?: string
}

export function makeDelete<T extends Doc>(opts: DeleteOpts<T>) {
  return async function runDelete(
    refs: string[],
    deleteOpts: GlobalRunOpts & { defaultProjectIdentifier?: string } = {},
  ): Promise<void> {
    const client = await connectCli({ url: deleteOpts.url, workspace: deleteOpts.workspace })
    try {
      const ids = await resolveRefs(refs, {
        client,
        classId: opts.classId as Ref<Class<Doc>>,
        identifierField: opts.identifierField as string | undefined,
        defaultProjectIdentifier: deleteOpts.defaultProjectIdentifier,
      })
      if (!deleteOpts.yes && ids.length > 1) {
        throw new CliError(
          ExitCode.Validation,
          `destructive: deleting ${ids.length} ${opts.label ?? 'records'} requires --yes`,
          're-run with --yes to confirm',
        )
      }
      let deleted = 0
      let skipped = 0
      for (const id of ids) {
        const doc = (await client.findOne(opts.classId, { _id: id as Ref<T> })) as T | undefined
        if (!doc) {
          skipped++
          continue
        }
        const space = (doc as unknown as { space: Ref<Space> }).space
        const r = await deleteDoc(client, opts.classId, space, id as Ref<T>, deleteOpts)
        if (r.skipped) skipped++
        else {
          deleted++
          await new Promise((res) => setTimeout(res, DELETE_GAP_MS))
        }
      }
      bulkRemoved(deleted, skipped)
    } finally {
      await client.close()
    }
  }
}

/**
 * Reads body text from a string or file input.
 *
 * @param opts - Body input options
 * @returns The provided body text, trimmed file contents, or `undefined` when no body is supplied
 * @throws `CliError` when both `body` and `bodyFile` are provided
 */
export async function readBodyText(opts: { body?: string; bodyFile?: string }): Promise<string | undefined> {
  if (opts.body && opts.bodyFile) {
    throw new CliError(ExitCode.Validation, 'ambiguous body input', 'pass only one of --body or --body-file')
  }
  if (opts.bodyFile) {
    const fs = await import('node:fs/promises')
    return (await fs.readFile(opts.bodyFile, 'utf8')).trim()
  }
  return opts.body
}

/**
 * Options forwarded to `connectAccountCli` when looking up account-level
 * identifiers. Lets callers thread through `--url` / `--workspace` so the
 * account client uses the same connection context as the workspace client
 * instead of falling back to env / active-workspace defaults.
 */
export interface ResolveOpts {
  url?: string
  workspace?: string
}

/**
 * Resolve an email-shaped input to a workspace-local doc _id.
 *
 * Strategy:
 *   1. Exact (case-insensitive) email match against the requested workspace
 *      classes — avoids expensive account-level roundtrips for users who
 *      already exist in this workspace's contact collection.
 *   2. Cross-workspace fallback via the account service: normalize the
 *      social key, resolve to the account UUID, then match a workspace doc
 *      by `personUuid`. The class results from step 1 are cached in a Map
 *      so the `personUuid` pass doesn't re-issue queries the first loop
 *      just ran.
 *
 * Returns the matching _id, or `undefined` if neither path matched.
 * Rethrows `CliError` (e.g. workspace-not-found) so callers can surface it;
 * other failures collapse to `undefined` so the caller can fall back.
 */
export async function resolveEmailToLocalId(
  client: PlatformClient,
  email: string,
  classIds: string[] = ['contact:class:Person'],
  resolveOpts: ResolveOpts = {},
): Promise<Ref<Doc> | undefined> {
  if (!email.includes('@')) return undefined
  const lower = email.toLowerCase()

  const candidatesByClass = new Map<string, Array<Doc & { personUuid?: string; email?: string }>>()
  for (const classId of classIds) {
    try {
      const candidates = (await client.findAll(classId as Ref<Class<Doc>>, {}, { limit: 500 })) as Array<
        Doc & { personUuid?: string; email?: string }
      >
      candidatesByClass.set(classId, candidates)
      const hit = candidates.find((p) => (p.email ?? '').toLowerCase() === lower)
      if (hit) return hit._id
    } catch {
      // class not in this workspace's model; try the next one
    }
  }

  try {
    const acc = await connectAccountCli(resolveOpts)
    const socialId = await acc.findSocialIdBySocialKey(normalizeSocialKey(email))
    if (socialId === undefined || socialId === null) return undefined
    const accountUuid = await acc.findPersonBySocialId(socialId, true)
    if (accountUuid === undefined || accountUuid === null) return undefined
    for (const classId of classIds) {
      let candidates = candidatesByClass.get(classId)
      if (candidates === undefined) {
        candidates = (await client
          .findAll(classId as Ref<Class<Doc>>, {}, { limit: 500 })
          .catch(() => [])) as Array<Doc & { personUuid?: string }>
      }
      const match = candidates.find((p) => p.personUuid === accountUuid)
      if (match) return match._id
    }
  } catch (err) {
    if (err instanceof CliError) throw err
    // other failures (network, 401, …) collapse to undefined so the
    // caller can fall back to its own lookup
  }
  return undefined
}

/**
 * Resolves an assignee reference to a workspace Person document ID.
 *
 * Accepts `me`, a ref-like identifier, an email address, or a person name.
 * For email-shaped input, prefers a workspace-local email match and falls
 * back to a cross-workspace account-service lookup. Otherwise scans
 * workspace-local Person docs by exact name/email, then fuzzy name/email.
 * Empty or "me" input resolves to the current user's _id.
 *
 * @param client - Platform client used to look up the current account and workspace contacts
 * @param ref - Assignee reference to resolve
 * @param resolveOpts - Optional `--url` / `--workspace` to thread through to the account-service fallback
 * @returns The resolved `contact:class:Person` document ID
 */
export async function resolveAssignee(
  client: PlatformClient,
  ref: string,
  resolveOpts: ResolveOpts = {},
): Promise<Ref<Doc>> {
  const trimmed = ref.trim()
  if (trimmed === '' || trimmed === 'me') {
    const me = await client.getAccount()
    return me.uuid as Ref<Doc>
  }
  // Already a ref-like id?
  if (/^[a-z0-9]+:[a-z0-9]+:[A-Za-z0-9_-]+$/.test(trimmed)) {
    return trimmed as Ref<Doc>
  }
  if (trimmed.includes('@')) {
    const id = await resolveEmailToLocalId(client, trimmed, undefined, resolveOpts)
    if (id !== undefined) return id
  }
  const lower = trimmed.toLowerCase()
  const persons = (await client.findAll(
    'contact:class:Person' as Ref<Class<Doc>>,
    {},
    { limit: 500 },
  )) as Array<Doc & { name?: string; email?: string }>
  const hit = persons.find(
    (p) => (p.email ?? '').toLowerCase() === lower || (p.name ?? '').toLowerCase() === lower,
  )
  if (hit) return hit._id
  // Loose contains match
  const fuzzy = persons.find(
    (p) => (p.name ?? '').toLowerCase().includes(lower) || (p.email ?? '').toLowerCase().includes(lower),
  )
  if (fuzzy) return fuzzy._id
  throw new CliError(ExitCode.NotFound, `assignee ${ref} not found in workspace`)
}

export { buildIndex, resolveRef, resolveRefs }
