import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { fakePlatformClient, type FakePlatformClient } from '../__tests__/fakePlatformClient.js'
import {
  listTimeEntries,
  logTime,
  deleteTimeEntries,
  timeReport,
  startTimer,
  stopTimer,
  discardTimer,
  getTimerReportHours,
} from './time.js'
import { ExitCode } from '../output/errors.js'

const mockClient = vi.hoisted(() => ({ current: null as FakePlatformClient | null }))

vi.mock('../transport/sdk.js', () => ({
  connectCli: vi.fn(async () => mockClient.current),
  connectAccountCli: vi.fn(async () => ({})),
}))
vi.mock('../auth/env.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../auth/env.js')>()
  return { ...actual, readEnv: () => ({}) }
})

beforeEach(() => {
  mockClient.current = fakePlatformClient()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

describe('listTimeEntries', () => {
  it('lists entries attached to issue with collection filter', async () => {
    mockClient.current!.state.docs.push({ _id: 'i-1', space: 'p-1' } as never)
    mockClient.current!.state.docs.push({
      _id: 'ts-1',
      attachedTo: 'i-1',
      attachedToClass: 'tracker:class:Issue',
      collection: 'reports',
      value: 1.5,
      description: 'work',
      date: Date.now(),
      space: 'p-1',
    } as never)
    await listTimeEntries({ issue: 'i-1', json: true })
    const out = (console.log as unknown as { mock: { calls: unknown[][] } }).mock.calls.at(-1)?.[0]
    expect(JSON.parse(String(out)).length).toBe(1)
  })
  it('throws Validation on invalid --start', async () => {
    await expect(listTimeEntries({ start: 'bad' })).rejects.toMatchObject({ code: ExitCode.Validation })
  })
  it('throws Validation on invalid --end', async () => {
    await expect(listTimeEntries({ end: 'bad' })).rejects.toMatchObject({ code: ExitCode.Validation })
  })
})

describe('logTime', () => {
  it('throws Validation when --issue missing', async () => {
    await expect(logTime({ minutes: 30 })).rejects.toMatchObject({ code: ExitCode.Validation })
  })
  it('throws Validation when both --minutes and --hours supplied', async () => {
    await expect(logTime({ issue: 'i-1', minutes: 30, hours: 0.5 })).rejects.toMatchObject({
      code: ExitCode.Validation,
    })
  })
  it('throws Validation when neither duration supplied', async () => {
    await expect(logTime({ issue: 'i-1' })).rejects.toMatchObject({ code: ExitCode.Validation })
  })
  it('throws Validation when minutes is negative', async () => {
    await expect(logTime({ issue: 'i-1', minutes: -5 })).rejects.toMatchObject({ code: ExitCode.Validation })
  })
  it('logs --hours by converting to minutes', async () => {
    mockClient.current!.state.docs.push({ _id: 'i-1', space: 'p-1' } as never)
    await logTime({ issue: 'i-1', hours: 0.5 })
    const c = mockClient.current!
    expect(c.state.collectionAdds.length).toBe(1)
    expect(c.state.collectionAdds[0]!.attrs.value).toBeCloseTo(0.5, 2)
  })
  it('throws Validation on invalid --date', async () => {
    mockClient.current!.state.docs.push({ _id: 'i-1', space: 'p-1' } as never)
    await expect(logTime({ issue: 'i-1', minutes: 30, date: 'bad' })).rejects.toMatchObject({
      code: ExitCode.Validation,
    })
  })
  it('dry-run prints without SDK call', async () => {
    await logTime({ issue: 'i-1', minutes: 30, dryRun: true })
    expect(mockClient.current!.state.collectionAdds.length).toBe(0)
  })
})

describe('deleteTimeEntries', () => {
  it('requires --yes for multi-delete', async () => {
    mockClient.current!.state.docs.push(
      { _id: 'ts-1', space: 'p-1', attachedTo: 'i-1', collection: 'reports' } as never,
      { _id: 'ts-2', space: 'p-1', attachedTo: 'i-1', collection: 'reports' } as never,
    )
    await expect(deleteTimeEntries(['ts-1', 'ts-2'], {})).rejects.toMatchObject({ code: ExitCode.Validation })
  })
  it('removes an entry', async () => {
    mockClient.current!.state.docs.push({
      _id: 'ts-1',
      space: 'p-1',
      attachedTo: 'i-1',
      attachedToClass: 'tracker:class:Issue',
      collection: 'reports',
    } as never)
    await deleteTimeEntries(['ts-1'], { yes: true })
    expect(mockClient.current!.state.collectionRemoves.length).toBe(1)
  })
})

describe('issue timers', () => {
  const seedIssueAndSpace = () => {
    mockClient.current!.state.docs.push({ _id: 'i-1', space: 'p-1', identifier: 'TSK-1' } as never)
    mockClient.current!.state.docs.push({
      _id: 'ps-1',
      _class: 'contact:class:PersonSpace',
      space: 'ps-1',
      members: ['acc-1'],
    } as never)
  }
  const seedTimer = (over: Record<string, unknown> = {}) => {
    mockClient.current!.state.docs.push({
      _id: 'acc-1',
      _class: 'tracker:class:IssueTimer',
      space: 'ps-1',
      issueId: 'i-1',
      identifier: 'TSK-1',
      reportId: 'rep-1',
      startedAt: Date.now() - 3600_000,
      ...over,
    } as never)
  }

  it('rounds report hours like upstream (nearest minute, 1min minimum)', () => {
    expect(getTimerReportHours(0, 0)).toBe(0)
    expect(getTimerReportHours(0, 30_000)).toBe(0.017)
    expect(getTimerReportHours(0, 3600_000)).toBe(1)
    expect(getTimerReportHours(1000, 0)).toBe(0)
  })

  it('startTimer creates the timer in the PersonSpace keyed by account uuid', async () => {
    seedIssueAndSpace()
    await startTimer({ issue: 'i-1', json: true })
    const c = mockClient.current!
    expect(c.state.createCalls.length).toBe(1)
    expect(c.state.createCalls[0]!._class).toBe('tracker:class:IssueTimer')
    expect(c.state.createCalls[0]!.space).toBe('ps-1')
    expect(c.state.createCalls[0]!.objectId).toBe('acc-1')
    expect(c.state.createCalls[0]!.attrs.identifier).toBe('TSK-1')
    expect(c.state.createCalls[0]!.attrs.reportId).toBeTruthy()
  })

  it('startTimer conflicts when a timer is already running', async () => {
    seedIssueAndSpace()
    seedTimer()
    await expect(startTimer({ issue: 'i-1' })).rejects.toMatchObject({ code: ExitCode.Conflict })
  })

  it('stopTimer logs a report under the pre-allocated reportId and removes the timer', async () => {
    seedIssueAndSpace()
    seedTimer()
    await stopTimer({ description: 'worked', json: true })
    const c = mockClient.current!
    expect(c.state.collectionAdds.length).toBe(1)
    expect(c.state.collectionAdds[0]!.id).toBe('rep-1')
    expect(c.state.collectionAdds[0]!.collection).toBe('reports')
    expect(c.state.collectionAdds[0]!.attrs.value).toBeCloseTo(1, 2)
    expect(c.state.collectionAdds[0]!.attrs.description).toBe('worked')
    expect(c.state.removeCalls.some((r) => String(r.id) === 'acc-1')).toBe(true)
  })

  it('stopTimer discards instead of logging when elapsed rounds to zero', async () => {
    seedIssueAndSpace()
    seedTimer({ startedAt: Date.now() + 60_000 })
    await stopTimer({ json: true })
    const c = mockClient.current!
    expect(c.state.collectionAdds.length).toBe(0)
    expect(c.state.removeCalls.some((r) => String(r.id) === 'acc-1')).toBe(true)
  })

  it('stopTimer throws NotFound when no timer exists', async () => {
    await expect(stopTimer({})).rejects.toMatchObject({ code: ExitCode.NotFound })
  })

  it('discardTimer removes the timer', async () => {
    seedIssueAndSpace()
    seedTimer()
    await discardTimer({ json: true })
    expect(mockClient.current!.state.removeCalls.length).toBe(1)
  })
})

describe('timeReport', () => {
  it('is an alias for listTimeEntries with --issue', async () => {
    mockClient.current!.state.docs.push({ _id: 'i-1', space: 'p-1' } as never)
    await expect(timeReport('i-1', { json: true })).resolves.toBeUndefined()
  })
})
