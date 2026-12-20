import type { Doc, Ref, Class, Space } from '@hcengineering/core'
import { CLASS } from '../transport/identifiers.js'
import { connectCli } from '../transport/sdk.js'
import { resolveRef, resolveRefs, invalidateIndex } from '../transport/ref-resolver.js'
import { shouldJson, json, table, COLUMNS, success, bulkRemoved } from '../output/format.js'
import { withSpinner } from '../output/progress.js'
import { CliError, ExitCode } from '../output/errors.js'
import { readEnv } from '../auth/env.js'
import { generateId } from './_helpers.js'

type TimeSpendReport = Doc & {
  attachedTo: Ref<Doc>
  attachedToClass: Ref<Class<Doc>>
  value: number
  description: string
  date: number | null
  employee: Ref<Doc> | null
  collection: string
}

export async function listTimeEntries(
  opts: {
    issue?: string
    start?: string
    end?: string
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
    const query: Record<string, unknown> = {
      attachedToClass: CLASS.Issue,
      collection: 'reports',
    }
    if (opts.issue) {
      const issueId = await resolveRef(opts.issue, {
        client,
        classId: CLASS.Issue as Ref<Class<Doc>>,
        defaultProjectIdentifier: readEnv().project,
      })
      query.attachedTo = issueId
    }
    if (opts.start || opts.end) {
      const range: Record<string, number> = {}
      if (opts.start) {
        const t = new Date(opts.start).getTime()
        if (Number.isNaN(t))
          throw new CliError(ExitCode.Validation, `invalid --start: ${opts.start} (expected ISO date)`)
        range.$gte = t
      }
      if (opts.end) {
        const t = new Date(opts.end).getTime()
        if (Number.isNaN(t))
          throw new CliError(ExitCode.Validation, `invalid --end: ${opts.end} (expected ISO date)`)
        range.$lte = t
      }
      query.date = range
    }
    const docs = (await withSpinner(
      'Loading time entries…',
      () => client.findAll(CLASS.TimeSpendReport as Ref<Class<TimeSpendReport>>, query as any),
      opts,
    )) as TimeSpendReport[]
    let r = docs
    if (opts.offset && opts.offset > 0) r = r.slice(opts.offset)
    if (opts.limit && opts.limit > 0) r = r.slice(0, opts.limit)
    if (shouldJson({ json: opts.json, ci: opts.ci })) {
      json(r)
      return
    }
    const totalMinutes = docs.reduce((s, t) => s + Number(t.value ?? 0) * 60, 0)
    const totalHours = totalMinutes / 60
    const footer =
      totalMinutes > 0 ? `total: ${totalHours.toFixed(2)}h (${Math.round(totalMinutes)}min)` : undefined
    table(r as unknown as Record<string, unknown>[], COLUMNS.timeReport(), {
      count: true,
      title: 'time-entries',
      footer,
    })
  } finally {
    await client.close()
  }
}

export async function logTime(opts: {
  issue?: string
  minutes?: number
  hours?: number
  description?: string
  date?: string
  json?: boolean
  ci?: boolean
  dryRun?: boolean
  workspace?: string
  url?: string
}): Promise<void> {
  if (!opts.issue) throw new CliError(ExitCode.Validation, 'missing --issue')
  if (opts.minutes !== undefined && opts.hours !== undefined) {
    throw new CliError(ExitCode.Validation, 'pass only one of --minutes or --hours')
  }
  if ((opts.minutes ?? 0) < 0 || (opts.hours ?? 0) < 0) {
    throw new CliError(ExitCode.Validation, '--minutes and --hours must be positive')
  }
  const totalMinutes = opts.minutes ?? (opts.hours !== undefined ? Math.round(opts.hours * 60) : 0)
  if (totalMinutes <= 0)
    throw new CliError(
      ExitCode.Validation,
      'missing --minutes (or --hours)',
      'pass one of --minutes or --hours',
    )
  const description = opts.description ?? ''
  if (opts.dryRun) {
    console.log(`would log ${totalMinutes}min on ${opts.issue} (description: "${description}")`)
    return
  }
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const issueId = await resolveRef(opts.issue, {
      client,
      classId: CLASS.Issue as Ref<Class<Doc>>,
      defaultProjectIdentifier: readEnv().project,
    })
    const issue = await client.findOne(CLASS.Issue as Ref<Class<Doc>>, { _id: issueId })
    if (!issue) throw new CliError(ExitCode.NotFound, `issue ${opts.issue} not found`)
    const account = await client.getAccount()
    const dateMs = opts.date
      ? (() => {
          const t = new Date(opts.date).getTime()
          if (Number.isNaN(t))
            throw new CliError(ExitCode.Validation, `invalid --date: ${opts.date} (expected ISO date)`)
          return t
        })()
      : Date.now()
    const data: Record<string, unknown> = {
      value: totalMinutes / 60, // TimeSpendReport stores man hours
      description,
      date: dateMs,
      employee: account.uuid,
      space: (issue as Doc).space,
    }
    const id = await withSpinner(
      `Logging ${totalMinutes}min on ${opts.issue}…`,
      () =>
        client.addCollection(
          CLASS.TimeSpendReport as Ref<Class<TimeSpendReport>>,
          (issue as Doc).space as Ref<Space>,
          issueId,
          CLASS.Issue as never,
          'reports',
          data as any,
        ),
      opts,
    )
    invalidateIndex(client, CLASS.TimeSpendReport)
    if (shouldJson({ json: opts.json, ci: opts.ci })) {
      json({ _id: id, attachedTo: issueId, ...data })
    } else {
      success('logged time', `${totalMinutes}min on ${opts.issue}`, id)
    }
  } finally {
    await client.close()
  }
}

export async function deleteTimeEntries(
  refs: string[],
  opts: { workspace?: string; url?: string; yes?: boolean } = {},
): Promise<void> {
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const ids = await resolveRefs(refs, {
      client,
      classId: CLASS.TimeSpendReport as Ref<Class<Doc>>,
    })
    if (!opts.yes && ids.length > 1) {
      throw new CliError(
        ExitCode.Validation,
        `destructive: deleting ${ids.length} time entries requires --yes`,
        're-run with --yes to confirm',
      )
    }
    let deleted = 0,
      skipped = 0
    for (const id of ids) {
      const entry = await client.findOne(CLASS.TimeSpendReport as Ref<Class<TimeSpendReport>>, {
        _id: id as Ref<TimeSpendReport>,
      })
      if (!entry) {
        skipped++
        continue
      }
      try {
        await client.removeCollection(
          CLASS.TimeSpendReport as Ref<Class<Doc>>,
          (entry as Doc).space as unknown as Ref<Space>,
          id as never,
          (entry as TimeSpendReport).attachedTo as Ref<Doc>,
          CLASS.Issue as never,
          (entry as TimeSpendReport).collection ?? 'reports',
        )
        deleted++
      } catch (e) {
        console.error(`failed to delete ${id}: ${(e as Error).message}`)
        skipped++
      }
    }
    bulkRemoved(deleted, skipped)
  } finally {
    await client.close()
  }
}

export async function timeReport(
  issueRef: string,
  opts: { json?: boolean; ci?: boolean; workspace?: string; url?: string },
): Promise<void> {
  return listTimeEntries({ ...opts, issue: issueRef })
}

// ---- issue timers (tracker:class:IssueTimer, s0.7.445+) ----
// One timer per user: the doc _id is the account UUID, stored in the user's
// PersonSpace. Stopping freezes `stoppedAt` and saves a TimeSpendReport
// under the pre-allocated `reportId` (idempotent), then discards the timer.

type IssueTimer = Doc & {
  issueId: Ref<Doc>
  identifier: string
  reportId: Ref<Doc>
  startedAt: number
  stoppedAt?: number | null
}

const PERSON_SPACE_CLASS = 'contact:class:PersonSpace' as Ref<Class<Doc>>

export function getTimerElapsedMs(startedAt: number, endedAt: number): number {
  return Number.isFinite(startedAt) && Number.isFinite(endedAt) ? Math.max(0, endedAt - startedAt) : 0
}

/** Round elapsed ms to report hours: nearest minute, 1-minute minimum, 3-decimal hours. */
export function getTimerReportHours(startedAt: number, stoppedAt: number): number {
  const elapsed = getTimerElapsedMs(startedAt, stoppedAt)
  if (elapsed <= 0) return 0
  return Math.round((Math.max(1, Math.round(elapsed / 60000)) / 60) * 1000) / 1000
}

async function findCurrentTimer(
  client: Awaited<ReturnType<typeof connectCli>>,
): Promise<IssueTimer | undefined> {
  const account = await client.getAccount()
  return (await client.findOne(CLASS.IssueTimer as Ref<Class<IssueTimer>>, {
    _id: account.uuid as unknown as Ref<IssueTimer>,
  })) as IssueTimer | undefined
}

export interface StartTimerOpts {
  issue?: string
  json?: boolean
  ci?: boolean
  dryRun?: boolean
  workspace?: string
  url?: string
}

export async function startTimer(opts: StartTimerOpts = {}): Promise<void> {
  if (!opts.issue) throw new CliError(ExitCode.Validation, 'missing --issue')
  if (opts.dryRun) {
    console.log(`would start timer on ${opts.issue}`)
    return
  }
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const issueId = await resolveRef(opts.issue, {
      client,
      classId: CLASS.Issue as Ref<Class<Doc>>,
      defaultProjectIdentifier: readEnv().project,
    })
    const issue = await client.findOne(CLASS.Issue as Ref<Class<Doc>>, { _id: issueId })
    if (!issue) throw new CliError(ExitCode.NotFound, `issue ${opts.issue} not found`)
    const account = await client.getAccount()
    const existing = await findCurrentTimer(client)
    if (existing) {
      throw new CliError(
        ExitCode.Conflict,
        existing.stoppedAt != null
          ? `a stopped timer on ${existing.identifier} is waiting to be saved or discarded`
          : `timer already running on ${existing.identifier}`,
        'run `huly time stop` or `huly time discard` first',
      )
    }
    const personalSpace = await client.findOne(PERSON_SPACE_CLASS, { members: account.uuid })
    if (!personalSpace) {
      throw new CliError(
        ExitCode.NotFound,
        'no PersonSpace found for current account',
        'open the workspace once in the browser so your personal space is provisioned',
      )
    }
    const identifier = String((issue as Doc & { identifier?: string }).identifier ?? issueId)
    const data: Record<string, unknown> = {
      issueId,
      identifier,
      reportId: generateId(),
      startedAt: Date.now(),
    }
    const id = await withSpinner(
      `Starting timer on ${identifier}…`,
      () =>
        client.createDoc(
          CLASS.IssueTimer as Ref<Class<IssueTimer>>,
          (personalSpace as Doc)._id as Ref<Space>,
          data as never,
          account.uuid as unknown as Ref<IssueTimer>,
        ),
      opts,
    )
    invalidateIndex(client, CLASS.IssueTimer)
    if (shouldJson({ json: opts.json, ci: opts.ci })) {
      json({ _id: id, ...data })
    } else {
      success('timer started', identifier, id)
    }
  } finally {
    await client.close()
  }
}

export interface StopTimerOpts {
  description?: string
  json?: boolean
  ci?: boolean
  dryRun?: boolean
  workspace?: string
  url?: string
}

export async function stopTimer(opts: StopTimerOpts = {}): Promise<void> {
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const timer = await findCurrentTimer(client)
    if (!timer) {
      throw new CliError(
        ExitCode.NotFound,
        'no timer is running',
        'start one with `huly time start --issue <ref>`',
      )
    }
    const stoppedAt = timer.stoppedAt ?? Math.max(timer.startedAt, Date.now())
    const hours = getTimerReportHours(timer.startedAt, stoppedAt)
    if (opts.dryRun) {
      console.log(
        `would stop timer on ${timer.identifier} (${hours}h)${hours === 0 ? ' and discard it (<1min)' : ''}`,
      )
      return
    }
    if (timer.stoppedAt == null) {
      await client.updateDoc(
        CLASS.IssueTimer as Ref<Class<IssueTimer>>,
        (timer as Doc).space as Ref<Space>,
        timer._id as Ref<IssueTimer>,
        { stoppedAt } as never,
      )
    }
    if (hours === 0) {
      await client.removeDoc(
        CLASS.IssueTimer as Ref<Class<IssueTimer>>,
        (timer as Doc).space as Ref<Space>,
        timer._id as Ref<IssueTimer>,
      )
      invalidateIndex(client, CLASS.IssueTimer)
      if (shouldJson({ json: opts.json, ci: opts.ci })) {
        json({ _id: timer._id, identifier: timer.identifier, hours: 0, discarded: true })
      } else {
        success('timer discarded', `${timer.identifier} (<1min)`)
      }
      return
    }
    const issue = await client.findOne(CLASS.Issue as Ref<Class<Doc>>, { _id: timer.issueId })
    if (!issue) {
      // Keep the stopped timer (mirrors the web UI) so it can be discarded
      // or saved later once the issue is reachable again.
      throw new CliError(
        ExitCode.NotFound,
        `timed issue ${timer.identifier} not found — stopped timer kept`,
        'run `huly time discard` to drop it',
      )
    }
    const account = await client.getAccount()
    const existingReport = await client.findOne(CLASS.TimeSpendReport as Ref<Class<TimeSpendReport>>, {
      _id: timer.reportId as Ref<TimeSpendReport>,
    })
    if (!existingReport) {
      const data: Record<string, unknown> = {
        value: hours,
        description: opts.description ?? '',
        date: timer.startedAt,
        employee: account.uuid,
        space: (issue as Doc).space,
      }
      await withSpinner(
        `Logging ${hours}h on ${timer.identifier}…`,
        () =>
          client.addCollection(
            CLASS.TimeSpendReport as Ref<Class<TimeSpendReport>>,
            (issue as Doc).space as Ref<Space>,
            timer.issueId,
            CLASS.Issue as never,
            'reports',
            data as never,
            timer.reportId as Ref<TimeSpendReport>,
          ),
        opts,
      )
      invalidateIndex(client, CLASS.TimeSpendReport)
    }
    await client.removeDoc(
      CLASS.IssueTimer as Ref<Class<IssueTimer>>,
      (timer as Doc).space as Ref<Space>,
      timer._id as Ref<IssueTimer>,
    )
    invalidateIndex(client, CLASS.IssueTimer)
    if (shouldJson({ json: opts.json, ci: opts.ci })) {
      json({ _id: timer.reportId, identifier: timer.identifier, hours, issueId: timer.issueId })
    } else {
      success('logged time', `${hours}h on ${timer.identifier}`, timer.reportId)
    }
  } finally {
    await client.close()
  }
}

export async function discardTimer(
  opts: { json?: boolean; ci?: boolean; dryRun?: boolean; workspace?: string; url?: string } = {},
): Promise<void> {
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const timer = await findCurrentTimer(client)
    if (!timer) throw new CliError(ExitCode.NotFound, 'no timer to discard')
    if (opts.dryRun) {
      console.log(`would discard timer on ${timer.identifier}`)
      return
    }
    await client.removeDoc(
      CLASS.IssueTimer as Ref<Class<IssueTimer>>,
      (timer as Doc).space as Ref<Space>,
      timer._id as Ref<IssueTimer>,
    )
    invalidateIndex(client, CLASS.IssueTimer)
    if (shouldJson({ json: opts.json, ci: opts.ci })) {
      json({ _id: timer._id, identifier: timer.identifier, discarded: true })
    } else {
      success('timer discarded', timer.identifier)
    }
  } finally {
    await client.close()
  }
}
