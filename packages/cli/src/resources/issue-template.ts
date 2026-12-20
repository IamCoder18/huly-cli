import type { Doc, Ref, Space, Class } from '@hcengineering/core'
import { CLASS } from '../transport/identifiers.js'
import { connectCli } from '../transport/sdk.js'
import { resolveRef, resolveRefs, invalidateIndex } from '../transport/ref-resolver.js'
import {
  shouldJson,
  json,
  table,
  kv,
  header,
  COLUMNS,
  C,
  withTimeout,
  success,
  updated,
  relTime,
  isoDate,
  bulkRemoved,
} from '../output/format.js'
import { withSpinner } from '../output/progress.js'
import { deleteDoc } from '../commands/dry-run.js'
import { CliError, ExitCode } from '../output/errors.js'
import { resolveProjectForCommand } from './_project-resolve.js'
import { fetchMarkupRead } from './_helpers.js'

type IssueTemplate = Doc & {
  title: string
  description?: string
  space: Ref<Doc>
  children?: Array<Record<string, unknown>>
  kind?: string
  priority?: string
  assignee?: string
}

export async function listIssueTemplates(
  opts: {
    project?: string
    limit?: number
    offset?: number
    json?: boolean
    ci?: boolean
    workspace?: string
    url?: string
  } = {},
): Promise<void> {
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const project = await resolveProjectForCommand(client, opts.project)
    const docs = (await withSpinner(
      `Loading templates for ${project.identifier}…`,
      () =>
        client.findAll(CLASS.IssueTemplate as Ref<Class<IssueTemplate>>, {
          space: project._id as unknown as Ref<Space>,
        }),
      opts,
    )) as IssueTemplate[]
    let r = docs
    if (opts.offset && opts.offset > 0) r = r.slice(opts.offset)
    if (opts.limit && opts.limit > 0) r = r.slice(0, opts.limit)
    if (shouldJson({ json: opts.json, ci: opts.ci })) {
      json(r)
      return
    }
    table(r as unknown as Record<string, unknown>[], COLUMNS.issueTemplate(), {
      count: true,
      title: 'templates',
    })
  } finally {
    await client.close()
  }
}

export async function getIssueTemplate(
  ref: string,
  opts: { json?: boolean; ci?: boolean; markdown?: boolean; workspace?: string; url?: string } = {},
): Promise<void> {
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const id = await resolveRef(ref, {
      client,
      classId: CLASS.IssueTemplate as Ref<Class<Doc>>,
    })
    const doc = await client.findOne(CLASS.IssueTemplate as Ref<Class<IssueTemplate>>, {
      _id: id as Ref<IssueTemplate>,
    })
    if (!doc) throw new CliError(ExitCode.NotFound, `issue-template ${ref} not found`)
    if (opts.markdown && doc.description) {
      try {
        const body = await withTimeout(
          fetchMarkupRead(
            client,
            CLASS.IssueTemplate as Ref<Class<Doc>>,
            doc._id,
            'description',
            doc.description as any,
            'markdown',
          ),
          5000,
          '(body fetch timed out)',
        )
        console.log(body)
        return
      } catch {
        console.log(String(doc.description))
        return
      }
    }
    if (shouldJson({ json: opts.json, ci: opts.ci })) {
      json(doc)
      return
    }

    header(`Issue template — ${doc.title ?? '(untitled)'}`, {
      subtitle: `created ${relTime(doc.createdOn as number | null)}`,
    })
    kv([
      ['ID', C.emphasis(String(doc._id))],
      ['Title', String(doc.title ?? '—')],
      ['Kind', String(doc.kind ?? '—')],
      ['Priority', String(doc.priority ?? '—')],
      ['Assignee', String(doc.assignee ?? C.muted('none'))],
      ['Project', String(doc.space ?? '—')],
      [
        'Created',
        doc.createdOn != null
          ? `${isoDate(doc.createdOn)} (${relTime(doc.createdOn as number | null)})`
          : C.muted('—'),
      ],
      [
        'Modified',
        doc.modifiedOn != null
          ? `${isoDate(doc.modifiedOn)} (${relTime(doc.modifiedOn as number | null)})`
          : C.muted('—'),
      ],
      ['_class', C.id(String(doc._class))],
    ])
    if (doc.description && doc.description !== '' && !opts.markdown) {
      console.log()
      console.log(C.emphasis('Description'))
      console.log(C.muted('─'.repeat(20)))
      const desc = String(doc.description)
      console.log(desc.length > 500 ? desc.slice(0, 500) + '…' : desc)
    }
  } finally {
    await client.close()
  }
}

export async function createIssueTemplate(opts: {
  project?: string
  title?: string
  description?: string
  body?: string
  bodyFile?: string
  json?: boolean
  ci?: boolean
  dryRun?: boolean
  workspace?: string
  url?: string
}): Promise<void> {
  if (!opts.title) throw new CliError(ExitCode.Validation, 'missing --title')
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const project = await resolveProjectForCommand(client, opts.project)
    let description = opts.description ?? ''
    if (opts.body && opts.bodyFile)
      throw new CliError(
        ExitCode.Validation,
        'ambiguous body input',
        'pass only one of --body or --body-file',
      )
    if (opts.bodyFile) {
      const fs = await import('node:fs/promises')
      description = (await fs.readFile(opts.bodyFile, 'utf8')).trim()
    } else if (opts.body) {
      description = opts.body
    }
    const data: Record<string, unknown> = {
      title: opts.title,
      description: description ? description : '',
      space: project._id,
      children: [],
    }
    if (opts.dryRun) {
      console.log('would create issue-template:')
      console.log(JSON.stringify({ _class: CLASS.IssueTemplate, space: project._id, data }, null, 2))
      return
    }
    const id = await withSpinner(
      'Creating template…',
      () =>
        client.createDoc(
          CLASS.IssueTemplate as Ref<Class<IssueTemplate>>,
          project._id as unknown as Ref<Space>,
          data as any,
        ),
      opts,
    )
    invalidateIndex(client, CLASS.IssueTemplate)
    if (shouldJson({ json: opts.json, ci: opts.ci })) {
      json({ _id: id, ...data })
    } else success(`created template`, opts.title, id)
  } finally {
    await client.close()
  }
}

export async function updateIssueTemplate(
  ref: string,
  opts: {
    title?: string
    description?: string
    body?: string
    bodyFile?: string
    json?: boolean
    ci?: boolean
    dryRun?: boolean
    workspace?: string
    url?: string
  },
): Promise<void> {
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const id = await resolveRef(ref, {
      client,
      classId: CLASS.IssueTemplate as Ref<Class<Doc>>,
    })
    const doc = await client.findOne(CLASS.IssueTemplate as Ref<Class<IssueTemplate>>, {
      _id: id as Ref<IssueTemplate>,
    })
    if (!doc) throw new CliError(ExitCode.NotFound, `issue-template ${ref} not found`)
    const ops: Record<string, unknown> = {}
    if (opts.title) ops.title = opts.title
    // HULY-8: --body-file mirrors the file-read path used by createIssueTemplate
    // (lines 165-167). --body still wins if both are passed (matches create).
    // Test `!== undefined` rather than truthiness so an explicit `--body ""`
    // is honored as "clear the description" instead of silently falling
    // through to opts.description.
    if (opts.bodyFile) {
      const fs = await import('node:fs/promises')
      ops.description = (await fs.readFile(opts.bodyFile, 'utf8')).trim()
    } else if (opts.body !== undefined) ops.description = opts.body
    else if (opts.description !== undefined) ops.description = opts.description ? opts.description : ''
    if (Object.keys(ops).length === 0)
      throw new CliError(
        ExitCode.Validation,
        'nothing to update',
        'pass --title, --description, --body, or --body-file',
      )
    if (opts.dryRun) {
      console.log(`would update issue-template ${id}:`)
      console.log(
        JSON.stringify({ _class: CLASS.IssueTemplate, objectId: id, space: doc.space, ops }, null, 2),
      )
      return
    }
    await withSpinner(
      'Updating…',
      () =>
        client.updateDoc(
          CLASS.IssueTemplate as Ref<Class<IssueTemplate>>,
          doc.space as unknown as Ref<Space>,
          id as Ref<IssueTemplate>,
          ops as any,
        ),
      opts,
    )
    updated(`updated issue-template`, id)
  } finally {
    await client.close()
  }
}

export async function deleteIssueTemplates(
  refs: string[],
  opts: { dryRun?: boolean; workspace?: string; url?: string; yes?: boolean } = {},
): Promise<void> {
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const ids = await resolveRefs(refs, {
      client,
      classId: CLASS.IssueTemplate as Ref<Class<Doc>>,
    })
    if (!opts.yes && ids.length > 1)
      throw new CliError(
        ExitCode.Validation,
        `destructive: deleting ${ids.length} templates requires --yes`,
        're-run with --yes to confirm',
      )
    let deleted = 0,
      skipped = 0
    for (const id of ids) {
      const doc = await client.findOne(CLASS.IssueTemplate as Ref<Class<IssueTemplate>>, {
        _id: id as Ref<IssueTemplate>,
      })
      if (!doc) {
        skipped++
        continue
      }
      const r = await deleteDoc(
        client,
        CLASS.IssueTemplate as Ref<Class<IssueTemplate>>,
        doc.space as unknown as Ref<Space>,
        id as Ref<IssueTemplate>,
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

export async function addTemplateChild(
  templateRef: string,
  childRef: string,
  opts: { json?: boolean; ci?: boolean; dryRun?: boolean; workspace?: string; url?: string },
): Promise<void> {
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const templateId = await resolveRef(templateRef, {
      client,
      classId: CLASS.IssueTemplate as Ref<Class<Doc>>,
    })
    const childId = await resolveRef(childRef, { client, classId: CLASS.IssueTemplate as Ref<Class<Doc>> })
    const doc = await client.findOne(CLASS.IssueTemplate as Ref<Class<IssueTemplate>>, {
      _id: templateId as Ref<IssueTemplate>,
    })
    if (!doc) throw new CliError(ExitCode.NotFound, `template ${templateRef} not found`)
    const children = [...(doc.children ?? []), { id: childId }]
    if (opts.dryRun) {
      console.log(`would add child ${childId} to template ${templateId}`)
      return
    }
    await withSpinner(
      'Adding template child…',
      () =>
        client.updateDoc(
          CLASS.IssueTemplate as Ref<Class<IssueTemplate>>,
          doc.space as unknown as Ref<Space>,
          templateId as Ref<IssueTemplate>,
          { children } as any,
        ),
      opts,
    )
    console.log(`added template child: ${childId}`)
  } finally {
    await client.close()
  }
}

export async function removeTemplateChild(
  templateRef: string,
  childRef: string,
  opts: { json?: boolean; ci?: boolean; dryRun?: boolean; workspace?: string; url?: string },
): Promise<void> {
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const templateId = await resolveRef(templateRef, {
      client,
      classId: CLASS.IssueTemplate as Ref<Class<Doc>>,
    })
    const childId = await resolveRef(childRef, { client, classId: CLASS.IssueTemplate as Ref<Class<Doc>> })
    const doc = await client.findOne(CLASS.IssueTemplate as Ref<Class<IssueTemplate>>, {
      _id: templateId as Ref<IssueTemplate>,
    })
    if (!doc) throw new CliError(ExitCode.NotFound, `template ${templateRef} not found`)
    const children = (doc.children ?? []).filter(
      (c: Record<string, unknown>) => (c as { id?: string }).id !== childId,
    )
    if (opts.dryRun) {
      console.log(`would remove child ${childId} from template ${templateId}`)
      return
    }
    await withSpinner(
      'Removing template child…',
      () =>
        client.updateDoc(
          CLASS.IssueTemplate as Ref<Class<IssueTemplate>>,
          doc.space as unknown as Ref<Space>,
          templateId as Ref<IssueTemplate>,
          { children } as any,
        ),
      opts,
    )
    console.log(`removed template child: ${childId}`)
  } finally {
    await client.close()
  }
}
