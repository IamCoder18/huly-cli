import type { Doc, Ref, Space, Class, DocumentQuery, FindResult } from '@hcengineering/core'
import type { PlatformClient } from '@hcengineering/api-client'
import { CLASS } from '../transport/identifiers.js'
import { connectCli } from '../transport/sdk.js'
import { resolveRef, resolveRefs, buildIndex, invalidateIndex } from '../transport/ref-resolver.js'
import {
  shouldJson,
  json,
  table,
  kv,
  header,
  withTimeout,
  COLUMNS,
  C,
  colorizeStatus,
  statusGlyph,
  priorityGlyph,
  relTime,
  isoDate,
  isoDay,
  success,
  updated,
  bulkRemoved,
} from '../output/format.js'
import {
  resolveAssignee,
  generateId,
  uploadMarkup,
  updateMarkup,
  looksLikeRawMarkup,
  warnMarkdownFallback,
  assertWritableKeys,
  fetchMarkupRead,
} from './_helpers.js'
import { withSpinner } from '../output/progress.js'
import { deleteDoc } from '../commands/dry-run.js'
import { CliError, ExitCode } from '../output/errors.js'
import { readEnv, isOpinionated } from '../auth/env.js'
import { pickProject } from '../auth/prompts.js'

type Issue = Doc & {
  identifier: string
  title: string
  description?: string
  status: Ref<Doc>
  priority: Ref<Doc>
  assignee?: Ref<Doc> | null
  labels?: string[]
  dueDate?: number | null
  parent?: Ref<Doc>
  project: Ref<Project>
  kind: Ref<Doc>
}

type Project = Doc & { name: string; identifier: string }

type RelatedDoc = { _id: string; _class?: string; [k: string]: unknown }

interface IssueCreateOpts {
  project?: string
  title?: string
  description?: string
  /** Already-converted prosemirror-JSON markup; takes precedence over body/description. */
  descriptionMarkup?: string
  body?: string
  bodyFile?: string
  status?: string
  statusCategory?: string
  priority?: string
  assignee?: string
  label?: string[]
  due?: string
  parent?: string
  taskType?: string
  kind?: string
  minimal?: boolean
  dryRun?: boolean
  json?: boolean
  ci?: boolean
  workspace?: string
  url?: string
}

function parseDate(value: string, field: string): number {
  const t = new Date(value).getTime()
  if (Number.isNaN(t))
    throw new CliError(ExitCode.Validation, `invalid ${field}: ${value} (expected ISO date)`)
  return t
}

function stripStatusCategoryPrefix(cat: string): string {
  return cat.replace(/^task:statusCategory:/, '')
}

async function readBody(opts: { body?: string; bodyFile?: string }): Promise<string | undefined> {
  if (opts.body !== undefined && opts.bodyFile !== undefined) {
    throw new CliError(ExitCode.Validation, 'ambiguous body input', 'pass only one of --body or --body-file')
  }
  if (opts.bodyFile !== undefined) {
    const fs = await import('node:fs/promises')
    return (await fs.readFile(opts.bodyFile, 'utf8')).trim()
  }
  // HULY-8 (post-review): test `!== undefined` rather than truthiness so an
  // explicit `--body ""` is preserved as a clear intent on issue update
  // instead of silently falling through to opts.description / being treated
  // as "no body provided". Matches the symmetric check added to
  // issue-template.ts updateIssueTemplate.
  if (opts.body !== undefined) return opts.body
  return undefined
}

async function resolveProject(client: PlatformClient, identifier?: string): Promise<Project> {
  const env = readEnv()
  const candidate = identifier ?? env.project
  const idx = await buildIndex<Project>(client, CLASS.Project as Ref<Class<Project>>)
  if (candidate) {
    const hit = idx.get(candidate)
    if (hit) {
      const doc = await client.findOne(CLASS.Project as Ref<Class<Project>>, { _id: hit as Ref<Project> })
      if (doc) return doc
    }
    throw new CliError(ExitCode.NotFound, `project ${candidate} not found`)
  }
  const all = (await client.findAll(CLASS.Project as Ref<Class<Project>>, {})) as unknown as Project[]
  if (all.length === 0) throw new CliError(ExitCode.NotFound, 'no projects in workspace')
  return await pickProject(all, 'Project:')
}

/**
 * Order IssueStatus docs by `rank`.
 *
 * `rank` is NOT a number on the wire — the platform stores it as a
 * fraction-index string like `'0|aaaaa:'` (see `ensureDefaultStatuses`
 * below). The previous comparator did numeric subtraction
 * (`(a.rank ?? 0) - (b.rank ?? 0)`), which evaluates to NaN for these
 * strings. `toSorted` treats a NaN comparator result as 0, so the sort
 * was a stable no-op and `firstStatus` returned whatever order
 * `findAll` happened to produce — making the "lowest-rank status"
 * default arbitrary and workspace-order-dependent.
 *
 * Fraction-index strings sort correctly under `localeCompare`, which is
 * also what `resolveStatusByCategory` below already uses. Keep the two
 * in sync.
 */
export function compareStatusRank(a: Doc, b: Doc): number {
  return String((a as { rank?: unknown }).rank ?? '').localeCompare(
    String((b as { rank?: unknown }).rank ?? ''),
  )
}

async function firstStatus(client: PlatformClient, project: Project, dryRun?: boolean): Promise<Ref<Doc>> {
  const ofAttribute = 'tracker:attribute:IssueStatus' as Ref<Doc>
  const statuses = (await client.findAll(CLASS.IssueStatus as Ref<Class<Doc>>, { ofAttribute })) as Doc[]
  if (statuses.length === 0) {
    // Seeding writes IssueStatus docs. `--dry-run` must not mutate, so it
    // skips the seed and reports the same "nothing to pick from" error a
    // real create would hit.
    if (!dryRun) {
      await ensureDefaultStatuses(client, project)
      const rechecked = (await client.findAll(CLASS.IssueStatus as Ref<Class<Doc>>, {
        ofAttribute,
      })) as Doc[]
      if (rechecked.length === 0) {
        throw new CliError(
          ExitCode.NotFound,
          `no IssueStatus in workspace; tried to auto-seed but the workspace model may be missing tracker attributes`,
          'try running: huly issue create with --status in another workspace, then come back',
        )
      }
      return rechecked.toSorted(compareStatusRank)[0]._id
    }
    throw new CliError(
      ExitCode.NotFound,
      'no IssueStatus in workspace (dry run — default statuses were not seeded)',
      'run `huly issue create` without --dry-run to seed the default statuses',
    )
  }
  return statuses.toSorted(compareStatusRank)[0]._id
}

/**
 * Auto-seed a default set of IssueStatus records into a project that has none.
 * Models after the model-tracker migration's classicStatuses:
 *   Backlog / To do / In progress / Done / Canceled
 * The space is the model space (core:space:Model) per the platform
 * pattern — IssueStatus is a model entity, not a per-project entity.
 */
async function ensureDefaultStatuses(client: PlatformClient, project: Project): Promise<void> {
  const ofAttribute = 'tracker:attribute:IssueStatus' as Ref<Doc>
  const defaults = [
    { name: 'Backlog', color: 0, rank: '0|aaaaa:' },
    { name: 'To do', color: 0, rank: '1|aaaaa:' },
    { name: 'In progress', color: 0, rank: '2|aaaaa:' },
    { name: 'Done', color: 0, rank: '3|aaaaa:' },
    { name: 'Canceled', color: 0, rank: '4|aaaaa:' },
  ]
  // The CLI's local model believes IssueStatus inherits AttachedDoc (false).
  // createDoc refuses to create AttachedDoc instances, so seeding fails.
  // The workspace pod's model-upgrade txes may have already created these
  // statuses — firstStatus will detect that on the second try.
  for (const s of defaults) {
    try {
      await client.createDoc(
        CLASS.IssueStatus as Ref<Class<Doc>>,
        'core:space:Model' as Ref<Space>,
        {
          ofAttribute,
          name: s.name,
          color: s.color,
          rank: s.rank,
          space: project._id,
        } as any,
      )
    } catch {
      // ignore — local model routing failure or already-exists
    }
  }
}

async function resolveStatus(
  client: PlatformClient,
  project: Project,
  name?: string,
  dryRun?: boolean,
): Promise<Ref<Doc>> {
  if (!name) return await firstStatus(client, project, dryRun)
  const ofAttribute = 'tracker:attribute:IssueStatus' as Ref<Doc>
  const all = (await client.findAll(CLASS.IssueStatus as Ref<Class<Doc>>, { ofAttribute })) as Array<
    Doc & { label?: string; name?: string }
  >
  const hit = all.find(
    (s) => s.label?.toLowerCase() === name.toLowerCase() || s.name?.toLowerCase() === name.toLowerCase(),
  )
  // Issue #14: explicit --status with no matching status must throw rather
  // than silently fall back to the default. Show what's available.
  if (!hit) {
    const available = all.map((s) => s.label ?? s.name ?? '').filter(Boolean)
    throw new CliError(
      ExitCode.NotFound,
      `status "${name}" not found in this workspace`,
      `available statuses: ${available.length > 0 ? available.join(', ') : '(none — workspace may not have tracker migration applied)'}`,
    )
  }
  return hit._id
}

/**
 * Resolve a status category (UnStarted | ToDo | Active | Won | Lost) to a
 * status ref by picking the lowest-ranked status in that category for the
 * given project. Used by `issue create --status-category` (issue #17).
 */
async function resolveStatusByCategory(
  client: PlatformClient,
  project: Project,
  category: string,
): Promise<Ref<Doc>> {
  const valid = ['UnStarted', 'ToDo', 'Active', 'Won', 'Lost']
  // Case-insensitive lookup: accept 'active', 'Active', 'ACTIVE', etc.
  const lower = category.toLowerCase()
  const canonical = valid.find((c) => c.toLowerCase() === lower)
  if (canonical === undefined) {
    throw new CliError(
      ExitCode.Validation,
      `unknown status category: ${category}`,
      `valid categories: ${valid.join(', ')}`,
    )
  }
  // IssueStatus records live in `core:space:Model` and are identified by
  // `ofAttribute` — they are NOT scoped to the project's space. This query
  // used to filter `{ space: project._id }`, which matched nothing on a
  // real workspace: `huly issue create --status-category ToDo` failed with
  // "available categories in this project: (none)", and because
  // createIssue's opinionated path swallows that NotFound and falls back to
  // resolveStatus(undefined), every new issue silently landed in Backlog
  // instead of ToDo — which is precisely the category that makes the
  // server-side ProjectToDo cascade fire for an assignee. Filter the same
  // way firstStatus/resolveStatus/listIssues do.
  const ofAttribute = 'tracker:attribute:IssueStatus' as Ref<Doc>
  const statuses = (await client.findAll(CLASS.IssueStatus as Ref<Class<Doc>>, {
    ofAttribute,
  })) as Array<Doc & { category?: string; rank?: string }>
  const matching = statuses
    .filter((s) => stripStatusCategoryPrefix(String(s.category ?? '')).toLowerCase() === lower)
    .toSorted(compareStatusRank)
  if (matching.length === 0) {
    throw new CliError(
      ExitCode.NotFound,
      `no statuses in category "${category}" for project ${project.identifier}`,
      `available categories in this workspace: ${[...new Set(statuses.map((s) => stripStatusCategoryPrefix(String(s.category ?? ''))))].filter(Boolean).join(', ') || '(none — the workspace may not have the tracker migration applied)'}`,
    )
  }
  return matching[0]._id
}

// Platform-canonical IssuePriority labels (matches tracker-resources
// `defaultPriorities`). The CLI's --priority help used to advertise
// `Normal | None` (CLI-only aliases) — these still resolve via the
// PRIORITY_ALIASES map below for backward compatibility.
// Each entry also carries a deterministic `_id` so re-seeding is a no-op
// (the platform rejects duplicate _id, and any in-flight race between
// two concurrent CLI invocations resolves to the same single record).
const PRIORITY_DEFAULTS: Array<{ _id: string; label: string; rank: string }> = [
  { _id: 'tracker:priority:Urgent', label: 'Urgent', rank: '0|a0000:' },
  { _id: 'tracker:priority:High', label: 'High', rank: '1|a0000:' },
  { _id: 'tracker:priority:Medium', label: 'Medium', rank: '2|a0000:' },
  { _id: 'tracker:priority:Low', label: 'Low', rank: '3|a0000:' },
  { _id: 'tracker:priority:NoPriority', label: 'NoPriority', rank: '4|a0000:' },
]

// Aliases accepted on the CLI surface but normalized to platform labels
// before lookup/seeding. Keeps `--priority Normal` working in scripts that
// predate the rename to Medium.
const PRIORITY_ALIASES: Record<string, string> = {
  normal: 'Medium',
  none: 'NoPriority',
}

export function normalizePriorityInput(raw: string): string {
  const lower = raw.toLowerCase()
  return PRIORITY_ALIASES[lower] ?? raw
}

export const findPriorityHit = (
  all: Array<Doc & { label?: string; name?: string }>,
  target: string,
): (Doc & { _id: Ref<Doc> }) | undefined =>
  all.find(
    (p) => p.label?.toLowerCase() === target.toLowerCase() || p.name?.toLowerCase() === target.toLowerCase(),
  )

/**
 * Seed the 5 classic IssuePriority records into DOMAIN_MODEL. Idempotent
 * because every record carries a deterministic `_id` — if the platform
 * already has a record with that id the createDoc call fails with a
 * duplicate-id error which we swallow. Concurrent CLI invocations on the
 * same empty-enum workspace both submit the same 5 ids; the second is
 * rejected and ends up no-op. Any other failure (local model routing,
 * attached-doc misconception, transport) is also swallowed so the
 * self-heal path never breaks a real write.
 *
 * HULY-7: workspaces created with `INIT_REPO_DIR=/no-init-scripts` skip the
 * default-content init scripts, leaving TypeIssuePriority empty. Seeding
 * here is the self-healing path. Gated by `--minimal` /
 * `HULY_OPINIONATED=0` like every other opinionated default in this CLI,
 * and skipped entirely during `--dry-run`.
 */
export async function seedDefaultPriorities(client: PlatformClient): Promise<void> {
  for (const p of PRIORITY_DEFAULTS) {
    try {
      await client.createDoc(
        CLASS.TypeIssuePriority as Ref<Class<Doc>>,
        'core:space:Model' as Ref<Space>,
        { name: p.label, label: p.label, rank: p.rank } as any,
        p._id as Ref<Doc>,
      )
    } catch {
      // ignore — duplicate id (idempotent re-seed), local model routing
      // failure, attached-doc misconception, or transport error. The
      // outer caller will re-query and either find the seeded record
      // (created by a concurrent caller or a model-upgrade tx) or fall
      // through to its own CLI-13 error path.
    }
  }
}

export async function resolvePriority(
  client: PlatformClient,
  name?: string,
  opts?: { minimal?: boolean; dryRun?: boolean },
): Promise<Ref<Doc> | undefined> {
  // TypeIssuePriority lives in DOMAIN_MODEL. The CLI's local model is incomplete
  // so both client.findAll (local model) and conn.findAll (server may not have
  // tracker migration applied) can return 0.
  const conn = (
    client as unknown as {
      connection?: {
        findAll: <T extends Doc>(_class: Ref<Class<T>>, query: DocumentQuery<T>) => Promise<FindResult<T>>
      }
    }
  ).connection
  const queryAll = async (): Promise<Array<Doc & { label?: string; name?: string }>> => {
    if (conn !== undefined) {
      const r = await conn.findAll(CLASS.TypeIssuePriority as Ref<Class<Doc>>, {})
      return r as unknown as Array<Doc & { label?: string; name?: string }>
    }
    const r = await client.findAll(CLASS.TypeIssuePriority as Ref<Class<Doc>>, {})
    return r as unknown as Array<Doc & { label?: string; name?: string }>
  }
  const canSeed = !opts?.minimal && !opts?.dryRun && isOpinionated()
  // CLI-13: explicit --priority always needs a match. When the enum is
  // empty AND the user is in opinionated mode, auto-seed before throwing.
  if (name) {
    const normalized = normalizePriorityInput(name)
    let all = await queryAll()
    let hit = findPriorityHit(all, normalized)
    if (!hit && all.length === 0 && canSeed) {
      await seedDefaultPriorities(client)
      all = await queryAll()
      hit = findPriorityHit(all, normalized)
    }
    if (hit) return hit._id
    const available = all.map((p) => p.label ?? p.name ?? '').filter(Boolean)
    throw new CliError(
      ExitCode.Validation,
      `priority "${name}" not found in this workspace`,
      `available priorities: ${available.length > 0 ? available.join(', ') : '(none — workspace may not have tracker migration applied)'}`,
    )
  }

  // Implicit (no --priority). Prefer Medium (the platform default), falling
  // back to first available. If the enum is empty and opinionated mode is
  // on (and not dry-run), seed and try again; otherwise omit the field
  // entirely.
  let all = await queryAll()
  let medium = findPriorityHit(all, 'Medium') ?? findPriorityHit(all, 'Normal')
  if (medium) return medium._id
  if (all.length > 0) return all[0]._id
  if (canSeed) {
    await seedDefaultPriorities(client)
    all = await queryAll()
    medium = findPriorityHit(all, 'Medium') ?? findPriorityHit(all, 'Normal')
    if (medium) return medium._id
    if (all.length > 0) return all[0]._id
  }
  // No priorities and no migration (or opinionated defaults disabled or
  // dry-run). Skip priority — the issue will be created without a priority
  // field (workspaces without migration have no priorities but can still
  // create issues via direct tx).
  return undefined
}

async function resolveTaskType(client: PlatformClient, name: string): Promise<Ref<Doc>> {
  // TaskTypes live in `core:space:Model` (workspace-global for tracker). The
  // space filter previously rejected all tracker TaskTypes because the
  // tracker plugin doesn't create per-project copies — issues #7/#18.
  const taskTypes = (await client.findAll(CLASS.TaskType as Ref<Class<Doc>>, {})) as Array<
    Doc & { label?: string; name?: string }
  >
  const hit = taskTypes.find(
    (t) =>
      t.label?.toLowerCase() === name.toLowerCase() ||
      t.name?.toLowerCase() === name.toLowerCase() ||
      String(t._id) === name,
  )
  if (!hit) {
    throw new CliError(
      ExitCode.NotFound,
      `task type ${name} not found in workspace`,
      `available: ${taskTypes.map((t) => t.label ?? t.name ?? t._id).join(', ') || '(none)'}`,
    )
  }
  return hit._id
}

/**
 * Resolve a `--kind <ref>` argument (issue #18) by validating the
 * provided _id exists in the project's TaskType list. If the user passed
 * a non-ref string, treat it as a name (delegates to resolveTaskType).
 */
async function resolveKindByRef(client: PlatformClient, ref: string): Promise<Ref<Doc>> {
  if (/^[a-zA-Z0-9_-]+:[a-zA-Z0-9_-]+:[A-Za-z0-9_-]+$/.test(ref)) {
    const exists = await client.findOne(CLASS.TaskType as Ref<Class<Doc>>, { _id: ref as Ref<Doc> })
    if (exists !== null && exists !== undefined) return ref as Ref<Doc>
  }
  return await resolveTaskType(client, ref)
}

export async function listIssues(opts: {
  project?: string
  status?: string
  statusCategory?: string
  descriptionSearch?: string
  parent?: string
  assignee?: string
  label?: string[]
  limit?: number
  offset?: number
  json?: boolean
  ci?: boolean
  workspace?: string
  url?: string
}): Promise<void> {
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const project = opts.project ? await resolveProject(client, opts.project) : null
    const query: Record<string, unknown> = {}
    if (project) query.space = project._id
    if (opts.assignee)
      query.assignee = await resolveAssignee(client, opts.assignee, {
        url: opts.url,
        workspace: opts.workspace,
      })
    if (opts.label && opts.label.length > 0) query.labels = { $in: opts.label }

    // Status filter — either direct name or by category
    if (opts.status) {
      let proj = project
      if (!proj) {
        // Try workspace env var first, then pick the first project
        const env = readEnv()
        if (env.project) proj = await resolveProject(client, env.project)
        else {
          const all = (await client.findAll(CLASS.Project as Ref<Class<Project>>, {})) as Project[]
          proj = all[0] ?? null
        }
      }
      if (!proj) throw new CliError(ExitCode.Validation, '--status requires a project (use --project)')
      query.status = await resolveStatus(client, proj, opts.status)
    } else if (opts.statusCategory) {
      const wanted = String(opts.statusCategory)
      const valid = ['UnStarted', 'ToDo', 'Active', 'Won', 'Lost']
      // Match resolveStatusByCategory, which accepts any casing
      // ('active', 'ACTIVE', 'Active'). This list-side check used to be
      // case-sensitive, so `--status-category active` worked on create and
      // update but was rejected on list.
      if (!valid.some((c) => c.toLowerCase() === wanted.toLowerCase())) {
        throw new CliError(
          ExitCode.Validation,
          `invalid --status-category: ${wanted}`,
          `expected one of ${valid.join(' | ')}`,
        )
      }
      // IssueStatus records live in `core:space:Model`, not in the project's
      // space. Filter by `ofAttribute` like the rest of the status lookups
      // do — see firstStatus/resolveStatus above.
      const ofAttribute = 'tracker:attribute:IssueStatus' as Ref<Doc>
      const statuses = (await client.findAll(
        CLASS.IssueStatus as Ref<Class<Doc>>,
        { ofAttribute } as any,
      )) as Array<Doc & { category?: string; label?: string; name?: string }>
      const matchingIds = statuses
        .filter(
          (s) => stripStatusCategoryPrefix(String(s.category ?? '')).toLowerCase() === wanted.toLowerCase(),
        )
        .map((s) => s._id)
      if (matchingIds.length === 0) {
        throw new CliError(
          ExitCode.NotFound,
          `no statuses in category "${wanted}" in this workspace`,
          `available categories: ${[...new Set(statuses.map((s) => stripStatusCategoryPrefix(String(s.category ?? ''))))].filter(Boolean).join(', ') || '(none)'}`,
        )
      }
      query.status = { $in: matchingIds }
    }

    // Description search — best-effort full-text via the REST API. The
    // PlatformClient (websocket) doesn't expose searchFulltext, so we use
    // a regex match on the description field (which is a markup blob) when
    // possible. If the server doesn't support that pattern, results will be
    // an empty set, which is no worse than not searching.
    if (opts.descriptionSearch) {
      query.description = {
        $regex: opts.descriptionSearch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
        $options: 'i',
      }
    }

    // Parent filter
    if (opts.parent !== undefined) {
      const parentRef =
        opts.parent === 'null' || opts.parent === '-'
          ? null
          : await resolveRef(opts.parent, {
              client,
              classId: CLASS.Issue as Ref<Class<Doc>>,
              defaultProjectIdentifier: readEnv().project,
            })
      query.parent = parentRef
    }

    const result = (await withSpinner(
      'Loading issues…',
      () => client.findAll(CLASS.Issue as Ref<Class<Issue>>, query as any),
      opts,
    )) as unknown as Issue[]

    let docs = result
    if (opts.offset && opts.offset > 0) docs = docs.slice(opts.offset)
    if (opts.limit && opts.limit > 0) docs = docs.slice(0, opts.limit)

    if (shouldJson({ json: opts.json, ci: opts.ci })) {
      json(docs)
      return
    }
    table(docs as unknown as Record<string, unknown>[], COLUMNS.issue(), { count: true, title: 'issues' })
  } finally {
    await client.close()
  }
}

export async function getIssue(
  ref: string,
  opts: {
    json?: boolean
    ci?: boolean
    markdown?: boolean
    rawMarkup?: boolean
    workspace?: string
    url?: string
  } = {},
): Promise<void> {
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const id = await resolveRef(ref, {
      client,
      classId: CLASS.Issue as Ref<Class<Doc>>,
      defaultProjectIdentifier: readEnv().project,
    })
    const issue = await client.findOne(CLASS.Issue as Ref<Class<Issue>>, { _id: id as Ref<Issue> })
    if (!issue) throw new CliError(ExitCode.NotFound, `issue ${ref} not found`)

    if ((opts.markdown || opts.rawMarkup) && issue.description) {
      try {
        const body = await withTimeout(
          fetchMarkupRead(
            client,
            CLASS.Issue as Ref<Class<Doc>>,
            issue._id,
            'description',
            issue.description as any,
            opts.rawMarkup ? 'markup' : 'markdown',
          ),
          5000,
          '(body fetch timed out)',
        )
        const bodyStr = String(body ?? '')
        if (opts.markdown && looksLikeRawMarkup(bodyStr)) {
          warnMarkdownFallback()
        }
        console.log(bodyStr)
        return
      } catch {
        console.log(String(issue.description))
        return
      }
    }
    if (shouldJson({ json: opts.json, ci: opts.ci })) {
      json(issue)
      return
    }

    const status = String(issue.status ?? '')
    const priority = String(issue.priority ?? '')
    const identifier = String(issue.identifier ?? '') || '—'
    const title = String(issue.title ?? '(untitled)')

    // Resolve project and parent to friendly names
    let projectName: string | null = null
    if (issue.space) {
      const p = await client.findOne(CLASS.Project as Ref<Class<Project>>, {
        _id: issue.space as unknown as Ref<Project>,
      })
      projectName = p ? String((p as Project).identifier ?? (p as Project).name ?? '') : null
    }
    let parentRef: string | null = null
    if (issue.parent) {
      const p = await client.findOne(CLASS.Issue as Ref<Class<Issue>>, { _id: issue.parent as Ref<Issue> })
      parentRef = p ? String((p as Issue).identifier ?? (p as Issue).title ?? (p as Issue)._id) : null
    }
    // Resolve assignee to a display label.
    //
    // `issue.assignee` holds a `contact:class:Person` _id (the Person's
    // `personUuid` is the account uuid), NOT an `core:class:Account` _id.
    // This used to call `findOne(CLASS.Account, …)`, which failed two ways:
    //   1. `core:class:Account` is not domain-mapped in the client model, so
    //      findOne threw `domain not found: core:class:Account` and aborted
    //      the entire `issue get` — a cosmetic field broke a core command.
    //   2. Even if the query had succeeded, an Account _id would not match
    //      the Person _id that is actually stored in the field.
    // Verified against a live v0.7.426 workspace: assignee resolved to the
    // contact:class:Person doc for the account.
    //
    // Person first, then Employee (some workspaces model the assignee as an
    // Employee). Any failure collapses to null — this is a display label,
    // so it must never break the command.
    let assigneeLabel: string | null = null
    if (issue.assignee) {
      for (const classId of [CLASS.Person, 'contact:class:Employee']) {
        try {
          const a = await client.findOne(classId as Ref<Class<Doc>>, { _id: issue.assignee as Ref<Doc> })
          if (a) {
            const a2 = a as { email?: string; name?: string }
            assigneeLabel = a2.email ?? a2.name ?? null
            break
          }
        } catch {
          // class not modelled in this workspace — try the next one
        }
      }
    }

    const headerTitle = identifier !== '—' ? `Issue ${identifier} — ${title}` : `Issue · ${title}`
    header(headerTitle, {
      subtitle: `created ${relTime(issue.createdOn as number | null)} · updated ${relTime(issue.modifiedOn as number | null)}`,
    })

    kv([
      ['ID', identifier !== '—' ? C.emphasis(identifier) : C.muted('—')],
      ['Status', `${statusGlyph(status)} ${colorizeStatus(status)}`],
      ['Priority', priorityGlyph(priority)],
      ['Kind', String(issue.kind ?? '—').replace(/^tracker:issue:/, '')],
      ['Project', projectName != null ? C.emphasis(projectName) : C.muted('—')],
      ['Parent', parentRef != null ? C.emphasis(parentRef) : C.muted('—')],
      ['Due', issue.dueDate != null ? isoDay(issue.dueDate) : C.muted('none')],
      [
        'Labels',
        Array.isArray(issue.labels) && (issue.labels as unknown[]).length > 0
          ? (issue.labels as string[]).join(', ')
          : C.muted('none'),
      ],
      ['Assignee', assigneeLabel != null ? assigneeLabel : C.muted('unassigned')],
      [
        'Created',
        issue.createdOn != null
          ? `${isoDate(issue.createdOn)} (${relTime(issue.createdOn as number | null)})`
          : C.muted('—'),
      ],
      [
        'Modified',
        issue.modifiedOn != null
          ? `${isoDate(issue.modifiedOn)} (${relTime(issue.modifiedOn as number | null)})`
          : C.muted('—'),
      ],
      ['_id', C.id(String(issue._id))],
    ])

    if (issue.description !== '' && issue.description !== undefined && !opts.markdown) {
      console.log()
      console.log(C.emphasis('Description'))
      console.log(C.muted('─'.repeat(20)))
      const desc = String(issue.description)
      console.log(
        desc.length > 500
          ? desc.slice(0, 500) + '…\n' + C.muted('(truncated — use --markdown for full)')
          : desc,
      )
    }
  } finally {
    await client.close()
  }
}

export async function createIssue(opts: IssueCreateOpts): Promise<void> {
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const project = await resolveProject(client, opts.project)
    const title = opts.title
    if (!title) throw new CliError(ExitCode.Validation, 'missing --title')

    // Master switch: --minimal OR HULY_OPINIONATED=0 both disable.
    const opinionated = !opts.minimal && isOpinionated()

    // Opinionated default: assign the issue to the current user by email.
    // The CLI prefers email (NOT `me`) so the resulting Issue doc has the
    // same `assignee` shape as issues created from the web UI, and so the
    // server-side ProjectToDo cascade fires (auto-creates a todo on the
    // issue if status category is `ToDo` or `Active`).
    //
    // We resolve the current user's email BEFORE constructing `data` so
    // the caller can still pass --assignee to override.
    let effectiveAssignee: string | undefined = opts.assignee
    if (effectiveAssignee === undefined && opinionated) {
      try {
        // Account shape (see hcengineering/api-client Account type):
        //   { uuid, role, primarySocialId, socialIds, fullSocialIds }
        // `fullSocialIds` is the array of SocialIdentity records; the one
        // with type "email" carries the user's email address. Older SDK
        // builds expose `account.email` directly, so check both. Use
        // optional chaining because `getAccount()` can legitimately
        // return null/undefined in some auth-failure paths; we want a
        // graceful "unassigned" fallback rather than a TypeError here.
        const account = (await client.getAccount()) as unknown as
          | {
              email?: string
              fullSocialIds?: Array<{ type?: string; value?: string }>
            }
          | null
          | undefined
        const directEmail = account?.email
        const socialEmail = account?.fullSocialIds?.find((s) => s.type === 'email')?.value
        // Pick the first non-empty value: `??` preserves `''` so an empty
        // account.email would short-circuit the SocialIdentity fallback.
        const candidates = [directEmail, socialEmail]
        const resolvedEmail = candidates.find((v): v is string => typeof v === 'string' && v !== '')
        if (resolvedEmail !== undefined) {
          effectiveAssignee = resolvedEmail
        }
      } catch {
        // No account available — fall through; the issue will be unassigned.
      }
    }

    // Server-side triggers don't assign `number`/`identifier` on issue create
    // (see `OnIssueUpdate` in server-plugins/tracker-resources). The reference
    // front-end does it in CreateIssue.svelte: $inc the project's sequence,
    // read the new value, build `${project.identifier}-${number}`. The CLI must
    // do the same or every issue ends up with `identifier: '?'` and no number.
    //
    // The SDK returns `{ object: Doc }` when retrieve: true (memdb impl:
    // `memdb.ts:505`), so we read the new sequence from there. We rely on
    // `retrieve: true` to avoid a second round-trip; on SDKs that return
    // only `{ objectId }`, `findOne` is the fallback.
    //
    // `--dry-run` must not mutate the server, so it does NOT `$inc`; it reads
    // the current sequence and predicts the next number instead. The real
    // create still `$inc`s, so a concurrent creator can push the actual
    // number higher — that race is inherent to the front-end approach this
    // mirrors, and the dry-run preview is explicitly a prediction.
    let number: number
    if (opts.dryRun) {
      const current = (await client.findOne(CLASS.Project as Ref<Class<Doc>>, {
        _id: project._id as Ref<Doc>,
      })) as unknown as { sequence?: number } | undefined
      number = (current?.sequence ?? 0) + 1
    } else {
      try {
        const incResult = (await withSpinner('Reserving issue number…', () =>
          client.updateDoc(
            CLASS.Project as Ref<Class<Doc>>,
            'core:space:Space' as Ref<Space>,
            project._id as unknown as Ref<Space>,
            { $inc: { sequence: 1 } } as never,
            true,
          ),
        )) as unknown as { object?: { sequence?: number } } | { sequence?: number } | undefined
        const seq = (incResult as any)?.object?.sequence ?? (incResult as any)?.sequence
        if (typeof seq === 'number') {
          number = seq
        } else {
          const reloaded = (await client.findOne(CLASS.Project as Ref<Class<Doc>>, {
            _id: project._id as Ref<Doc>,
          })) as unknown as { sequence?: number } | undefined
          number = reloaded?.sequence ?? 0
        }
      } catch (err) {
        throw new CliError(ExitCode.Server, `failed to reserve issue number: ${(err as Error).message}`)
      }
    }
    const identifier = `${project.identifier}-${number}`

    // Opinionated default: when the user does not pin a status explicitly,
    // land the new issue in the lowest-rank status of category `ToDo`
    // (typically `To do`). Without this, the default is the workspace's
    // lowest-rank status overall — usually `Backlog` — which means most
    // issues sit invisible until someone drags them. Pinning to `ToDo`
    // also fires the server-side ProjectToDo cascade when an assignee is
    // set, since `ToDo` is one of the two categories that triggers it.
    const status =
      opts.statusCategory !== undefined
        ? await resolveStatusByCategory(client, project, opts.statusCategory)
        : opts.status !== undefined
          ? await resolveStatus(client, project, opts.status, opts.dryRun)
          : opinionated
            ? await (async (): Promise<Ref<Doc>> => {
                try {
                  return await resolveStatusByCategory(client, project, 'ToDo')
                } catch (err) {
                  // Narrow the fallback to the documented "no statuses in
                  // category `ToDo`" case. Anything else (transport /
                  // auth / server errors) is a real failure that the
                  // caller needs to see — silently masking it would hide
                  // connectivity issues from the user and make the cascade
                  // appear to work when the category lookup never ran.
                  if (err instanceof CliError && err.code === ExitCode.NotFound) {
                    return await resolveStatus(client, project, undefined, opts.dryRun)
                  }
                  throw err
                }
              })()
            : await resolveStatus(client, project, opts.status, opts.dryRun)
    const priority = await resolvePriority(client, opts.priority, {
      minimal: opts.minimal,
      dryRun: opts.dryRun,
    })
    const body = await readBody(opts)
    const dueDate = opts.due ? parseDate(opts.due, '--due') : null

    // Generate an id up front so we can upload the description markup with
    // that id, producing a blob ref that matches the issue we'll create.
    // The Issue `description` field requires a MarkupBlobRef (not raw markup
    // text) so subsequent `fetchMarkup` calls can resolve the blob.
    const newIssueId = generateId()
    const descriptionSource = opts.descriptionMarkup ?? body ?? opts.description
    // Issue #9: skip the blob upload when there's no description.
    // `--dry-run` also skips it — uploading the markup writes a blob to
    // MinIO, which is a server mutation. The preview carries the raw
    // markup instead of a blob ref so the user still sees their body.
    let descriptionRef: string
    if (opts.dryRun) {
      descriptionRef = descriptionSource ?? ''
    } else {
      descriptionRef =
        descriptionSource !== undefined && descriptionSource.length > 0
          ? await uploadMarkup(
              client,
              CLASS.Issue as Ref<Class<Doc>>,
              newIssueId,
              'description',
              descriptionSource,
              opts.descriptionMarkup !== undefined ? 'raw' : 'markup',
            )
          : ''
    }

    const data: Record<string, unknown> = {
      title,
      description: descriptionRef,
      status,
      labels: opts.label ?? [],
      dueDate,
      space: project._id,
      number,
      identifier,
      // Issue #11: initialize all schema-required collection fields to empty
      // values so any consumer that reads them gets a defined shape rather
      // than `undefined`. Numeric collection sizes default to 0; the
      // server's own create handler also defaults these, but the front-end
      // reads them eagerly and a missing field can break the UI's computed
      // counts on the first render after create.
      parents: [],
      childInfo: [],
      blockedBy: [],
      relations: [],
      estimation: 0,
      remainingTime: 0,
      reportedTime: 0,
      reports: 0,
      subIssues: 0,
      comments: 0,
      attachments: 0,
      todos: 0,
    }
    if (priority !== undefined) data.priority = priority

    if (opts.taskType) {
      data.kind = await resolveTaskType(client, opts.taskType)
    } else if (opts.kind) {
      // Issue #18: --kind <ref> lets power users select any TaskType. Same
      // validation as --taskType but skips the by-name lookup.
      data.kind = await resolveKindByRef(client, opts.kind)
    } else {
      // Default to the project's first available TaskType. If none exist,
      // fall back to the canonical `tracker:taskTypes:Issue` (the default
      // TaskType installed by the tracker plugin). The previous fallback
      // `tracker:issue:default` is not a real TaskType and breaks the UI
      // issues view (the UI filters out issues whose `kind` doesn't match
      // any defined TaskType in the project).
      const taskTypes = (await client.findAll(CLASS.TaskType as Ref<Class<Doc>>, {
        space: project._id as unknown as Ref<Space>,
      })) as Array<Doc & { _id: Ref<Doc> }>
      let defaultKind: Ref<Doc> | undefined = taskTypes[0]?._id
      if (defaultKind === undefined) {
        defaultKind = 'tracker:taskTypes:Issue' as Ref<Doc>
      }
      // Issue #7: validate the resolved kind actually exists. If not,
      // surface a clear error so the user knows to pass --kind explicitly.
      const exists = await client.findOne(CLASS.TaskType as Ref<Class<Doc>>, { _id: defaultKind as Ref<Doc> })
      if (exists === null || exists === undefined) {
        throw new CliError(
          ExitCode.Validation,
          `default TaskType "${defaultKind}" not found in this workspace`,
          'pass --kind <ref> or --task-type <name> to specify a valid TaskType for this project',
        )
      }
      data.kind = defaultKind
    }

    if (opts.parent) {
      const parentId = (await resolveRef(opts.parent, {
        client,
        classId: CLASS.Issue as Ref<Class<Doc>>,
        defaultProjectIdentifier: readEnv().project,
      })) as Ref<Doc>
      data.parent = parentId
      // Issue #10/#15: set attachedTo to the parent issue so queries
      // filtering by attachedTo work correctly.
      data.attachedTo = parentId
      // Mirror the front-end's `parents` walk (CreateIssue.svelte:492-503):
      // the new issue's `parents` is the immediate parent plus all of the
      // parent's own ancestors. Without this, child issues have no
      // ancestor chain and `OnIssueUpdate.updateIssueParentEstimations`
      // can't compute rollups up the hierarchy.
      const parentIssue = (await client.findOne(CLASS.Issue as Ref<Class<Issue>>, {
        _id: parentId as Ref<Issue>,
      })) as
        | (Issue & {
            parents?: Array<{ parentId: string; identifier?: string; parentTitle?: string; space: string }>
          })
        | undefined
      if (parentIssue === undefined || parentIssue === null) {
        throw new CliError(ExitCode.NotFound, `parent issue ${opts.parent} not found`)
      }
      data.parents = [
        {
          parentId: parentIssue._id,
          identifier: parentIssue.identifier,
          parentTitle: parentIssue.title,
          space: parentIssue.space,
        },
        ...((parentIssue.parents ?? []) as Array<{
          parentId: string
          identifier: string
          parentTitle: string
          space: string
        }>),
      ]
    } else if (opinionated) {
      // CLI-12: top-level issues must have parent=null so that
      // `issue list --parent null` matches them. Setting parent=project._id
      // would create a phantom parent and break the CLI's own filter.
      data.parent = null
    }

    // Issue #10/#15: always set attachedTo. For top-level issues this is
    // the NoParent sentinel; for sub-issues it was set above to the parent
    // issue id. Without this, queries that filter by attachedTo (e.g.
    // "find all unattached issues in this project") miss the issue.
    if (data.attachedTo === undefined) {
      data.attachedTo = 'tracker:ids:NoParent' as Ref<Doc>
    }

    if (opinionated) {
      data.project = project._id as unknown as Ref<Project>
    }

    if (effectiveAssignee !== undefined) {
      // Explicit empty string (`--assignee ''`) means "leave unassigned",
      // distinct from "not specified" (which triggers the opinionated
      // default above). resolveAssignee('') would treat it as `me` and
      // silently assign to the current user — that's the bug we're
      // working around here. Set `data.assignee = null` explicitly so
      // the server's ProjectToDo cascade does NOT fire.
      if (effectiveAssignee === '') {
        data.assignee = null
      } else {
        data.assignee = (await resolveAssignee(client, effectiveAssignee, {
          url: opts.url,
          workspace: opts.workspace,
        })) as Ref<Doc>
      }
    }

    if (opts.dryRun) {
      console.log('would create issue:')
      console.log(JSON.stringify({ _class: CLASS.Issue, _id: newIssueId, space: project._id, data }, null, 2))
      return
    }

    // Helper: decrement the project's sequence when create fails (e.g.
    // server validation rejected the doc). Best-effort: errors are logged
    // but suppressed so the original error isn't masked.
    const rollbackSequence = async (): Promise<void> => {
      try {
        await client.updateDoc(
          CLASS.Project as Ref<Class<Doc>>,
          'core:space:Space' as Ref<Space>,
          project._id as unknown as Ref<Space>,
          { $inc: { sequence: -1 } } as never,
        )
      } catch (rollbackErr) {
        console.error(`warning: $inc rollback failed: ${(rollbackErr as Error).message}`)
      }
    }

    let id: Ref<Doc>
    try {
      id = await withSpinner('Creating issue…', () =>
        client.createDoc(
          CLASS.Issue as Ref<Class<Issue>>,
          project._id as unknown as Ref<Space>,
          data as any,
          newIssueId as Ref<Issue>,
        ),
      )
    } catch (err: unknown) {
      // Workaround for C3: SDK's local model has incomplete inheritance info and
      // thinks tracker:class:Issue inherits from AttachedDoc. TxOperations.createDoc
      // refuses to create AttachedDoc instances. Bypass by building the TxCreateDoc
      // manually and applying via the raw connection.tx RPC.
      const msg = err instanceof Error ? err.message : String(err)
      if (/createDoc cannot be used for objects inherited from AttachedDoc/i.test(msg)) {
        const conn = (
          client as unknown as {
            connection?: { tx: (tx: unknown) => Promise<unknown> }
          }
        ).connection
        const txFactory = (
          client as unknown as {
            client?: {
              txFactory?: {
                createTxCreateDoc: (
                  _class: Ref<Class<Doc>>,
                  space: Ref<Space>,
                  attributes: Record<string, unknown>,
                  objectId?: Ref<Doc>,
                ) => { _id: string; objectId: string }
              }
            }
          }
        ).client?.txFactory
        if (conn !== undefined && txFactory !== undefined) {
          try {
            id = (await withSpinner('Creating issue (bypass AttachedDoc check)…', async () => {
              const tx = txFactory.createTxCreateDoc(
                CLASS.Issue as Ref<Class<Doc>>,
                project._id as unknown as Ref<Space>,
                data,
                undefined,
              )
              await conn.tx(tx)
              return tx.objectId as Ref<Doc>
            })) as Ref<Doc>
          } catch (bypassErr) {
            // Create failed after we already $inc'd the project's sequence;
            // decrement so the next issue gets the correct number.
            await rollbackSequence()
            throw bypassErr
          }
          if (id === undefined) throw err
        } else {
          throw err
        }
      } else if (/duplicate|exists|already/i.test(msg)) {
        // Idempotency: if an issue with the same title already exists in this project, return it.
        // NOTE: the sequence is already $inc'd above; we deliberately do NOT
        // decrement it here so the consumed number is reserved for retried
        // titles (which must be considered distinct, future issues).
        const existing = (await client.findAll(CLASS.Issue as Ref<Class<Issue>>, {
          space: project._id as unknown as Ref<Space>,
          title,
        })) as Issue[]
        if (existing.length > 0) {
          const found = existing[0]
          if (shouldJson({ json: opts.json, ci: opts.ci })) {
            json({ _id: found._id, identifier: found.identifier, title, created: false })
          } else {
            console.log(`issue exists: ${found.identifier ?? found._id} (${found.title})`)
          }
          return
        }
        throw err
      } else {
        // Unexpected create error: roll back the $inc so the next issue
        // gets this number instead of skipping it.
        await rollbackSequence()
        throw err
      }
    }

    invalidateIndex(client, CLASS.Issue)

    if (shouldJson({ json: opts.json, ci: opts.ci })) {
      json({ _id: id, identifier, number, title, created: true, ...data })
      return
    }
    // Re-fetch the issue so we display its TSK-N form (if the local server
    // has assigned one) rather than the internal UUID. Falls back to the
    // returned _id if findOne returns null (model-load race).
    let displayId = identifier ?? (id as string)
    try {
      const fresh = (await client.findOne(CLASS.Issue as Ref<Class<Issue>>, { _id: id as Ref<Issue> })) as {
        identifier?: string
        _id?: string
      } | null
      if (fresh?.identifier != null && fresh.identifier !== '') displayId = fresh.identifier
    } catch {
      /* fall through with the local id */
    }
    console.log(
      C.ok('created issue') + C.muted('  ') + C.emphasis(title) + C.muted('  ') + C.id(`(${displayId})`),
    )
  } finally {
    await client.close()
  }
}

export async function updateIssue(
  ref: string,
  opts: {
    set?: string[]
    unset?: string[]
    status?: string
    statusCategory?: string
    priority?: string
    assignee?: string
    title?: string
    description?: string
    body?: string
    bodyFile?: string
    taskType?: string
    kind?: string
    due?: string
    label?: string[]
    dryRun?: boolean
    minimal?: boolean
    workspace?: string
    url?: string
  },
): Promise<void> {
  // Validation: --status and --status-category target the same field
  // (`status`). Pick one.
  if (opts.status !== undefined && opts.statusCategory !== undefined) {
    throw new CliError(
      ExitCode.Validation,
      '--status and --status-category are mutually exclusive',
      'pass only one: --status <name> or --status-category <c>',
    )
  }

  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const id = await resolveRef(ref, {
      client,
      classId: CLASS.Issue as Ref<Class<Doc>>,
      defaultProjectIdentifier: readEnv().project,
    })
    const issue = (await client.findOne(CLASS.Issue as Ref<Class<Issue>>, { _id: id as Ref<Issue> })) as
      | (Issue & { identifier?: string })
      | undefined
    if (!issue) throw new CliError(ExitCode.NotFound, `issue ${ref} not found`)

    const project = await client.findOne(CLASS.Project as Ref<Class<Project>>, {
      _id: issue.space as unknown as Ref<Project>,
    })
    if (!project) throw new CliError(ExitCode.NotFound, 'project space not found')

    const ops: Record<string, unknown> = {}
    let markupUpdated = false
    for (const item of opts.set ?? []) {
      const eq = item.indexOf('=')
      if (eq < 0) throw new CliError(ExitCode.Validation, `invalid --set entry (expected key=value): ${item}`)
      const k = item.slice(0, eq).trim()
      let v: unknown = item.slice(eq + 1).trim()
      if (v === 'null') v = null
      else if (v === 'true') v = true
      else if (v === 'false') v = false
      else if (/^-?\d+(\.\d+)?$/.test(String(v))) v = Number(v)
      ops[k] = v
    }
    for (const k of opts.unset ?? []) ops[k] = null
    // Audit fields are @ReadOnly() since s0.7.445 — reject --set/--unset of them.
    assertWritableKeys(Object.keys(ops))

    if (opts.status) ops.status = await resolveStatus(client, project, opts.status)
    else if (opts.statusCategory)
      ops.status = await resolveStatusByCategory(client, project, opts.statusCategory)
    if (opts.priority) {
      const p = await resolvePriority(client, opts.priority, { minimal: opts.minimal, dryRun: opts.dryRun })
      if (p !== undefined) ops.priority = p
    }
    if (opts.assignee)
      ops.assignee = (await resolveAssignee(client, opts.assignee, {
        url: opts.url,
        workspace: opts.workspace,
      })) as Ref<Doc>
    if (opts.title) ops.title = opts.title
    // HULY-8: --body / --body-file take precedence over --description,
    // mirroring createIssue's `descriptionSource = body ?? opts.description`
    // (line 786). Resolve the markup source here but defer the upload until
    // after the dry-run guard below — otherwise `--body ... --dry-run` would
    // persist. The --kind / --due resolve calls are intentionally kept where
    // they are (matches the existing resolveStatus / resolvePriority pattern).
    const body = await readBody(opts)
    const markupBody = body ?? opts.description
    const markupRequested = markupBody !== undefined
    if (opts.taskType) ops.kind = await resolveTaskType(client, opts.taskType)
    else if (opts.kind) {
      // HULY-8: --kind <ref> lets power users select any TaskType. Same
      // validation as --task-type but skips the by-name lookup. Mirrors
      // the --kind branch in createIssue.
      ops.kind = await resolveKindByRef(client, opts.kind)
    }
    if (opts.due !== undefined) {
      // HULY-8: --due <iso> on update, mirroring createIssue (line 779).
      // Empty string clears the due date; ISO string sets it; undefined
      // (flag absent) leaves the existing due date untouched.
      ops.dueDate = opts.due === '' ? null : parseDate(opts.due, '--due')
    }
    // HULY-8: --label replaces the labels array, matching issue create.
    // Use 'issue label add' / 'issue label remove' for additive/subtractive
    // semantics — those go through the TagReference collection, not this
    // direct field set. Filter empty/whitespace entries so `--label ""` and
    // accidental `--label "  "` don't silently create bogus tags on the issue.
    if (opts.label !== undefined) {
      const cleaned = opts.label.map((l) => l.trim()).filter((l) => l.length > 0)
      if (cleaned.length > 0) ops.labels = cleaned
      else if (opts.label.length > 0)
        // All entries were blank — user clearly meant "no labels". Surface
        // that intent rather than silently no-op'ing (which would mislead the
        // "nothing to update" guard below).
        ops.labels = []
    }

    // --minimal means "I know what I'm doing with --set/--unset, don't
    // second-guess me." It only suppresses the empty-ops guard below,
    // so a minimal but explicit --set still sends through. Was previously
    // a dead flag; now actually does something safe.
    if (Object.keys(ops).length === 0 && !markupRequested && !opts.minimal) {
      throw new CliError(
        ExitCode.Validation,
        'nothing to update',
        'pass --set/--unset, --status, --priority, --assignee, --title, --description, --body, --body-file, --task-type, --kind, --due, or --label (with --status-category to pick a workflow stage)',
      )
    }

    if (opts.dryRun) {
      console.log(`would update issue ${issue.identifier} (${issue._id}):`)
      console.log(
        JSON.stringify(
          { _class: CLASS.Issue, objectId: issue._id, space: issue.space, ops, markupRequested },
          null,
          2,
        ),
      )
      return
    }

    if (markupRequested) {
      await updateMarkup(
        client,
        CLASS.Issue as Ref<Class<Doc>>,
        issue._id as Ref<Doc>,
        'description',
        markupBody,
        'markup',
      )
      markupUpdated = true
    }

    const hasOps = Object.keys(ops).length > 0
    if (hasOps) {
      await withSpinner('Updating…', () =>
        client.updateDoc(
          CLASS.Issue as Ref<Class<Issue>>,
          issue.space as unknown as Ref<Space>,
          issue._id,
          ops as any,
        ),
      )
    }
    if (hasOps || markupUpdated) {
      updated(`updated issue`, issue._id)
    } else {
      console.log(`nothing to update for ${issue.identifier} (${issue._id})`)
    }
  } finally {
    await client.close()
  }
}

export async function deleteIssues(
  refs: string[],
  opts: { dryRun?: boolean; workspace?: string; url?: string; yes?: boolean } = {},
): Promise<void> {
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const ids = await resolveRefs(refs, {
      client,
      classId: CLASS.Issue as Ref<Class<Doc>>,
      defaultProjectIdentifier: readEnv().project,
    })
    if (!opts.yes && ids.length > 1) {
      throw new CliError(
        ExitCode.Validation,
        `destructive: deleting ${ids.length} issues requires --yes`,
        're-run with --yes to confirm',
      )
    }
    let deleted = 0,
      skipped = 0
    for (const id of ids) {
      const issue = await client.findOne(CLASS.Issue as Ref<Class<Issue>>, { _id: id as Ref<Issue> })
      if (!issue) {
        skipped++
        continue
      }
      const r = await deleteDoc(
        client,
        CLASS.Issue as Ref<Class<Issue>>,
        issue.space as unknown as Ref<Space>,
        issue._id,
        opts,
      )
      if (r.skipped) skipped++
      else {
        deleted++
        await new Promise((res) => setTimeout(res, 100))
      }
    }
    bulkRemoved(deleted, skipped)
  } finally {
    await client.close()
  }
}

// ---- Phase 3 additions ----

export async function addIssueLabel(
  ref: string,
  labelName: string,
  opts: { json?: boolean; ci?: boolean; workspace?: string; url?: string },
): Promise<void> {
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const issueId = await resolveRef(ref, {
      client,
      classId: CLASS.Issue as Ref<Class<Doc>>,
      defaultProjectIdentifier: readEnv().project,
    })
    const issue = await client.findOne(CLASS.Issue as Ref<Class<Issue>>, { _id: issueId as Ref<Issue> })
    if (!issue) throw new CliError(ExitCode.NotFound, `issue ${ref} not found`)
    // Find or create the TagElement (label).
    const tagClass = 'tags:class:TagElement' as Ref<Class<Doc>>
    const existingTags = (await client.findAll(tagClass, { title: labelName })) as Array<
      Doc & { targetClass?: Ref<Class<Doc>> }
    >
    let tagId: Ref<Doc>
    const targetClass = CLASS.Issue
    const matchingTag = existingTags.find((t) => t.targetClass === targetClass || t.targetClass === undefined)
    if (matchingTag) {
      tagId = matchingTag._id
    } else {
      // Find a category for tags
      const categories = (await client.findAll('tags:class:TagCategory' as Ref<Class<Doc>>, {})) as Doc[]
      const category = categories[0]?._id as Ref<Doc> | undefined
      tagId = await withSpinner(
        'Creating label…',
        () =>
          client.createDoc(
            tagClass,
            'tags:space:Tag' as Ref<Space>,
            {
              title: labelName,
              targetClass,
              description: '',
              color: 0,
              category,
            } as any,
          ),
        opts,
      )
    }
    // Add as TagReference collection.
    await withSpinner(
      'Adding label…',
      () =>
        client.addCollection(
          'tags:class:TagReference' as Ref<Class<Doc>>,
          issue.space as Ref<Space>,
          issue._id,
          CLASS.Issue as never,
          'labels',
          { tag: tagId, title: labelName, color: 0 } as any,
        ),
      opts,
    )
    invalidateIndex(client, CLASS.Issue)
    success(`added label`, labelName)
  } finally {
    await client.close()
  }
}

export async function removeIssueLabel(
  ref: string,
  labelName: string,
  opts: { json?: boolean; ci?: boolean; workspace?: string; url?: string },
): Promise<void> {
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const issueId = await resolveRef(ref, {
      client,
      classId: CLASS.Issue as Ref<Class<Doc>>,
      defaultProjectIdentifier: readEnv().project,
    })
    const issue = await client.findOne(CLASS.Issue as Ref<Class<Issue>>, { _id: issueId as Ref<Issue> })
    if (!issue) throw new CliError(ExitCode.NotFound, `issue ${ref} not found`)
    const tagRefClass = 'tags:class:TagReference' as Ref<Class<Doc>>
    const refs = (await client.findAll(tagRefClass, {
      attachedTo: issue._id,
      collection: 'labels',
      title: labelName,
    })) as Array<Doc & { _id: Ref<Doc> }>
    if (refs.length === 0) throw new CliError(ExitCode.NotFound, `label ${labelName} not on issue ${ref}`)
    for (const r of refs) {
      await client.removeCollection(
        tagRefClass,
        issue.space as Ref<Space>,
        r._id as never,
        issue._id,
        CLASS.Issue as never,
        'labels',
      )
    }
    invalidateIndex(client, CLASS.Issue)
    success(`removed label`, labelName)
  } finally {
    await client.close()
  }
}

export type RelationType = 'blocks' | 'isBlockedBy' | 'relatesTo'

const RELATION_TYPES: ReadonlyArray<RelationType> = ['blocks', 'isBlockedBy', 'relatesTo']

export function validateRelationType(type: string): RelationType {
  if (!(RELATION_TYPES as ReadonlyArray<string>).includes(type)) {
    throw new CliError(
      ExitCode.Validation,
      `invalid --type: ${type}`,
      `expected one of ${RELATION_TYPES.join(' | ')}`,
    )
  }
  return type as RelationType
}

function relationField(type: RelationType): 'relations' | 'blockedBy' {
  return type === 'isBlockedBy' ? 'blockedBy' : 'relations'
}

export async function addIssueRelation(
  ref: string,
  type: string,
  targetRef: string,
  opts: { json?: boolean; ci?: boolean; workspace?: string; url?: string },
): Promise<void> {
  const rel = validateRelationType(type)
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const sourceId = await resolveRef(ref, {
      client,
      classId: CLASS.Issue as Ref<Class<Doc>>,
      defaultProjectIdentifier: readEnv().project,
    })
    const targetId = await resolveRef(targetRef, {
      client,
      classId: CLASS.Issue as Ref<Class<Doc>>,
      defaultProjectIdentifier: readEnv().project,
    })
    const issue = await client.findOne(CLASS.Issue as Ref<Class<Issue>>, { _id: sourceId as Ref<Issue> })
    if (!issue) throw new CliError(ExitCode.NotFound, `issue ${ref} not found`)
    const field = relationField(rel)
    const existing = (issue as unknown as Record<string, RelatedDoc[] | undefined>)[field] ?? []
    const updated = [...existing, { _id: targetId as string, _class: CLASS.Issue }]
    await withSpinner(
      `Adding ${rel} → ${targetRef}…`,
      () =>
        client.updateDoc(CLASS.Issue as Ref<Class<Issue>>, issue.space as unknown as Ref<Space>, issue._id, {
          [field]: updated,
        } as any),
      opts,
    )
    success(`added ${rel}`, ref + ' → ' + targetRef)
  } finally {
    await client.close()
  }
}

export async function removeIssueRelation(
  ref: string,
  type: string,
  targetRef: string,
  opts: { json?: boolean; ci?: boolean; workspace?: string; url?: string },
): Promise<void> {
  const rel = validateRelationType(type)
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const sourceId = await resolveRef(ref, {
      client,
      classId: CLASS.Issue as Ref<Class<Doc>>,
      defaultProjectIdentifier: readEnv().project,
    })
    const targetId = await resolveRef(targetRef, {
      client,
      classId: CLASS.Issue as Ref<Class<Doc>>,
      defaultProjectIdentifier: readEnv().project,
    })
    const issue = await client.findOne(CLASS.Issue as Ref<Class<Issue>>, { _id: sourceId as Ref<Issue> })
    if (!issue) throw new CliError(ExitCode.NotFound, `issue ${ref} not found`)
    const field = relationField(rel)
    const existing = (issue as unknown as Record<string, RelatedDoc[] | undefined>)[field] ?? []
    const updated = existing.filter((r) => r._id !== targetId)
    await withSpinner(
      `Removing ${rel} → ${targetRef}…`,
      () =>
        client.updateDoc(CLASS.Issue as Ref<Class<Issue>>, issue.space as unknown as Ref<Space>, issue._id, {
          [field]: updated,
        } as any),
      opts,
    )
    success(`removed ${rel}`, ref + ' → ' + targetRef)
  } finally {
    await client.close()
  }
}

export async function listIssueRelations(
  ref: string,
  opts: { json?: boolean; ci?: boolean; workspace?: string; url?: string },
): Promise<void> {
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const issueId = await resolveRef(ref, {
      client,
      classId: CLASS.Issue as Ref<Class<Doc>>,
      defaultProjectIdentifier: readEnv().project,
    })
    const issue = await client.findOne(CLASS.Issue as Ref<Class<Issue>>, { _id: issueId as Ref<Issue> })
    if (!issue) throw new CliError(ExitCode.NotFound, `issue ${ref} not found`)
    const relations = (issue as unknown as { relations?: RelatedDoc[] }).relations ?? []
    const blockedBy = (issue as unknown as { blockedBy?: RelatedDoc[] }).blockedBy ?? []
    const rows = [
      ...relations.map((r) => ({ direction: 'relatesTo', _id: r._id })),
      ...blockedBy.map((r) => ({ direction: 'isBlockedBy', _id: r._id })),
    ]
    if (shouldJson({ json: opts.json, ci: opts.ci })) {
      json(rows)
      return
    }
    table(
      rows as unknown as Record<string, unknown>[],
      [
        {
          key: 'direction',
          header: 'DIRECTION',
          format: (r) => {
            const d = String((r as { direction: string }).direction)
            return d === 'isBlockedBy' ? C.yellow('⛔ is blocked by') : C.muted('↔ relates to')
          },
        },
        { key: '_id', header: '_ID', format: (r) => C.id(String((r as { _id: string })._id).slice(-12)) },
      ],
      { count: true, title: 'related-issues' },
    )
  } finally {
    await client.close()
  }
}

export async function linkDocument(
  issueRef: string,
  docRef: string,
  opts: { json?: boolean; ci?: boolean; workspace?: string; url?: string },
): Promise<void> {
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const issueId = await resolveRef(issueRef, {
      client,
      classId: CLASS.Issue as Ref<Class<Doc>>,
      defaultProjectIdentifier: readEnv().project,
    })
    const docId = await resolveRef(docRef, {
      client,
      classId: CLASS.Document as Ref<Class<Doc>>,
    })
    const issue = await client.findOne(CLASS.Issue as Ref<Class<Issue>>, { _id: issueId as Ref<Issue> })
    if (!issue) throw new CliError(ExitCode.NotFound, `issue ${issueRef} not found`)
    const relations = (issue as unknown as { relations?: RelatedDoc[] }).relations ?? []
    if (relations.some((r) => r._id === docId)) {
      console.log(C.warn('⚠ document already linked'))
      return
    }
    const updated = [...relations, { _id: docId as string, _class: CLASS.Document }]
    await withSpinner(
      'Linking document…',
      () =>
        client.updateDoc(CLASS.Issue as Ref<Class<Issue>>, issue.space as unknown as Ref<Space>, issue._id, {
          relations: updated,
        } as any),
      opts,
    )
    console.log(
      C.ok('linked document') + C.muted('  ') + C.emphasis(docRef) + C.muted('  →  ') + C.emphasis(issueRef),
    )
  } finally {
    await client.close()
  }
}

export async function unlinkDocument(
  issueRef: string,
  docRef: string,
  opts: { json?: boolean; ci?: boolean; workspace?: string; url?: string },
): Promise<void> {
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const issueId = await resolveRef(issueRef, {
      client,
      classId: CLASS.Issue as Ref<Class<Doc>>,
      defaultProjectIdentifier: readEnv().project,
    })
    const docId = await resolveRef(docRef, {
      client,
      classId: CLASS.Document as Ref<Class<Doc>>,
    })
    const issue = await client.findOne(CLASS.Issue as Ref<Class<Issue>>, { _id: issueId as Ref<Issue> })
    if (!issue) throw new CliError(ExitCode.NotFound, `issue ${issueRef} not found`)
    const relations = (issue as unknown as { relations?: RelatedDoc[] }).relations ?? []
    const updated = relations.filter((r) => r._id !== docId)
    await withSpinner(
      'Unlinking document…',
      () =>
        client.updateDoc(CLASS.Issue as Ref<Class<Issue>>, issue.space as unknown as Ref<Space>, issue._id, {
          relations: updated,
        } as any),
      opts,
    )
    success(`unlinked document`, docRef)
  } finally {
    await client.close()
  }
}

export async function moveIssue(
  ref: string,
  parentRef: string | null,
  opts: { json?: boolean; ci?: boolean; dryRun?: boolean; workspace?: string; url?: string },
): Promise<void> {
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const issueId = await resolveRef(ref, {
      client,
      classId: CLASS.Issue as Ref<Class<Doc>>,
      defaultProjectIdentifier: readEnv().project,
    })
    const issue = await client.findOne(CLASS.Issue as Ref<Class<Issue>>, { _id: issueId as Ref<Issue> })
    if (!issue) throw new CliError(ExitCode.NotFound, `issue ${ref} not found`)

    let newParent: Ref<Doc> | null = null
    if (parentRef && parentRef !== 'null' && parentRef !== '-') {
      newParent = (await resolveRef(parentRef, {
        client,
        classId: CLASS.Issue as Ref<Class<Doc>>,
        defaultProjectIdentifier: readEnv().project,
      })) as Ref<Doc>
    }
    if (opts.dryRun) {
      console.log(`would move ${ref} → parent=${newParent ?? 'null'}`)
      return
    }
    await withSpinner(
      'Moving…',
      () =>
        client.updateDoc(CLASS.Issue as Ref<Class<Issue>>, issue.space as unknown as Ref<Space>, issue._id, {
          parent: newParent,
        } as any),
      opts,
    )
    console.log(`moved ${ref} → ${parentRef ?? 'null'}`)
  } finally {
    await client.close()
  }
}

export async function previewDelete(
  refs: string[],
  opts: { json?: boolean; ci?: boolean; workspace?: string; url?: string },
): Promise<void> {
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const ids = await resolveRefs(refs, {
      client,
      classId: CLASS.Issue as Ref<Class<Doc>>,
      defaultProjectIdentifier: readEnv().project,
    })
    const preview: Array<{ ref: string; subIssues: number; comments: number; relations: number }> = []
    for (const id of ids) {
      const issue = await client.findOne(CLASS.Issue as Ref<Class<Issue>>, { _id: id as Ref<Issue> })
      if (!issue) continue
      const subIssues = (await client.findAll(CLASS.Issue as Ref<Class<Issue>>, { parent: id as Ref<Doc> }))
        .length
      const relations =
        ((issue as unknown as { relations?: unknown[] }).relations ?? []).length +
        ((issue as unknown as { blockedBy?: unknown[] }).blockedBy ?? []).length
      preview.push({
        ref: id,
        subIssues,
        comments: 0,
        relations,
      })
    }
    if (shouldJson({ json: opts.json, ci: opts.ci })) {
      json(preview)
      return
    }
    table(
      preview as unknown as Record<string, unknown>[],
      [
        { key: 'ref', header: 'REF', format: (r) => C.emphasis(String((r as { ref: string }).ref)) },
        {
          key: 'subIssues',
          header: 'SUB-ISSUES',
          align: 'right',
          format: (r) => {
            const n = (r as { subIssues: number }).subIssues
            return n > 0 ? String(n) : C.muted('0')
          },
        },
        {
          key: 'relations',
          header: 'RELATIONS',
          align: 'right',
          format: (r) => {
            const n = (r as { relations: number }).relations
            return n > 0 ? String(n) : C.muted('0')
          },
        },
      ],
      { count: true, title: 'delete-preview' },
    )
  } finally {
    await client.close()
  }
}

export async function relatedTargets(
  ref: string,
  opts: { project?: string; json?: boolean; ci?: boolean; workspace?: string; url?: string },
): Promise<void> {
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const project = await resolveProject(client, opts.project)
    const targets = (await client.findAll(CLASS.RelatedIssueTarget as Ref<Class<Doc>>, {
      space: project._id as unknown as Ref<Space>,
    })) as Doc[]
    if (shouldJson({ json: opts.json, ci: opts.ci })) {
      json(targets)
      return
    }
    table(
      targets as unknown as Record<string, unknown>[],
      [
        {
          key: 'title',
          header: 'TITLE',
          format: (r) => C.emphasis(String((r as { title: string }).title ?? '')),
        },
        { key: '_id', header: '_ID', format: (r) => C.id(String((r as { _id: string })._id).slice(-12)) },
      ],
      { count: true, title: 'related-targets' },
    )
  } finally {
    await client.close()
  }
}

export async function setRelatedTarget(opts: {
  project?: string
  source?: string
  target?: string
  json?: boolean
  ci?: boolean
  dryRun?: boolean
  workspace?: string
  url?: string
}): Promise<void> {
  if (!opts.source) throw new CliError(ExitCode.Validation, 'missing --source')
  if (!opts.target) throw new CliError(ExitCode.Validation, 'missing --target')
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const project = await resolveProject(client, opts.project)
    const data = { source: opts.source, target: opts.target, space: project._id }
    if (opts.dryRun) {
      console.log('would set related-issue-target:')
      console.log(JSON.stringify({ _class: CLASS.RelatedIssueTarget, space: project._id, data }, null, 2))
      return
    }
    const id = await withSpinner(
      'Creating related-issue-target…',
      () =>
        client.createDoc(
          CLASS.RelatedIssueTarget as Ref<Class<Doc>>,
          project._id as unknown as Ref<Space>,
          data as any,
        ),
      opts,
    )
    console.log(`created related-issue-target: ${id}`)
  } finally {
    await client.close()
  }
}
