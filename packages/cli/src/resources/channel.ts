import type { Doc, Ref, Space, Class } from '@hcengineering/core'
import type { PlatformClient } from '@hcengineering/api-client'
import { connectCli, connectAccountCli, resolveWorkspace } from '../transport/sdk.js'
import { resolveRef, buildIndex, invalidateIndex } from '../transport/ref-resolver.js'
import { normalizeSocialKey } from '../auth/social.js'
import { shouldJson, json, table, COLUMNS, C, success, updated, bulkRemoved } from '../output/format.js'
import { withSpinner } from '../output/progress.js'
import { CliError, ExitCode } from '../output/errors.js'
import { htmlToMarkup, prependMarkup } from './_helpers.js'
import { createIssue } from './issue.js'
import { readEnv } from '../auth/env.js'
import textCorePkg, { type MarkupNode } from '@hcengineering/text-core'

// Default-import + destructure: see the note in _helpers.ts on why ESM
// named imports fail against the vendored CJS builds at runtime.
const { markupToJSON, jsonToMarkup } = textCorePkg as typeof import('@hcengineering/text-core')

type Channel = Doc & {
  name: string
  description?: string
  topic?: string
  private?: boolean
  archived?: boolean
  members?: Ref<Doc>[]
  owners?: Ref<Doc>[]
  autoJoin?: boolean
  autoJoinForRoles?: string[]
  messages?: number
}

type ChatMessage = Doc & {
  message: string
  attachedTo: Ref<Doc>
  attachedToClass: Ref<Class<Doc>>
  collection: string
  space: Ref<Doc>
  createdBy?: Ref<Doc>
  createdOn?: number
  editedOn?: number
}

type DirectMessage = Doc & {
  name: string
  description?: string
  members?: Ref<Doc>[]
  pinned?: boolean
}

const CHANNEL_CLASS = 'chunter:class:Channel' as Ref<Class<Channel>>
const CHAT_MESSAGE_CLASS = 'chunter:class:ChatMessage' as Ref<Class<ChatMessage>>
const DM_CLASS = 'chunter:class:DirectMessage' as Ref<Class<DirectMessage>>
// Upstream creates Channel/DM docs in core:space:Space (not the
// chunter:space:Chunter singleton); messages inherit channel.space, and
// using the singleton space hides them under space-security filtering.
const CHANNEL_SPACE = 'core:space:Space' as Ref<Space>

async function resolveChannel(client: PlatformClient, ref: string): Promise<Channel> {
  const idx = await buildIndex<Channel>(client, CHANNEL_CLASS)
  const hit = idx.get(ref)
  if (hit) {
    const doc = await client.findOne(CHANNEL_CLASS, { _id: hit as Ref<Channel> })
    if (doc) return doc
  }
  // try by name
  const all = (await client.findAll(CHANNEL_CLASS, {})) as Channel[]
  const byName = all.find((c) => c.name === ref)
  if (byName) return byName
  throw new CliError(ExitCode.NotFound, `channel ${ref} not found`)
}

/**
 * Resolves a person identifier to a workspace person document id.
 *
 * @param emailOrName - The person name, email, social key, or UUID to resolve
 * @param client - The platform client used to search workspace person documents
 * @param opts - Connection options for the account service
 * @returns The resolved person document id
 * @throws {CliError} If no matching person can be found
 */
async function resolvePersonId(
  emailOrName: string,
  client: PlatformClient,
  opts: { url?: string; workspace?: string } = {},
): Promise<Ref<Doc>> {
  // Strategy 1: scan workspace-local Person docs (works for multi-user
  // selfhosts and production workspaces where each user has a
  // contact:class:Person doc). Require exact (case-insensitive) match on
  // email or name — substring matches risk silently misrouting DMs to the
  // wrong person when callers pass a typo or a partial name.
  const lower = emailOrName.toLowerCase()
  try {
    const persons = (await client.findAll(
      'contact:class:Person' as Ref<Class<Doc>>,
      {},
      { limit: 200 },
    )) as Array<Doc & { name?: string; email?: string }>
    const hit = persons.find((p) => {
      const n = String(p.name ?? '').toLowerCase()
      const e = String(p.email ?? '').toLowerCase()
      return n === lower || e === lower
    })
    if (hit) return hit._id
  } catch {
    // model may not know about contact:class:Person — fall through
  }

  // Strategy 2: ask the account service for workspace members. The
  // account client returns person UUIDs for each member regardless of
  // whether a contact:class:Person doc was created in the workspace.
  let otherMemberCount = -1
  try {
    const accountClient = await connectAccountCli(opts)
    const members = await accountClient.getWorkspaceMembers()
    if (members.length > 0) {
      const me = await accountClient.getPerson().catch(() => null)
      const myUuid = me?.uuid
      if (emailOrName.includes('@')) {
        const socialId = await accountClient
          .findSocialIdBySocialKey(normalizeSocialKey(emailOrName))
          .catch(() => undefined)
        if (socialId !== undefined) {
          const person = await accountClient.findPersonBySocialId(socialId, true).catch(() => undefined)
          if (person !== undefined) return person as unknown as Ref<Doc>
        }
      }
      // If the caller passed a raw UUID (36-char hex), use it directly.
      if (/^[0-9a-f-]{36}$/i.test(emailOrName)) {
        return emailOrName as Ref<Doc>
      }
      // If the workspace has zero other members, fail loudly so the caller
      // doesn't silently DM themselves / get a misleading success.
      const otherMembers = members.filter((m: { person: string }) => m.person !== myUuid)
      otherMemberCount = otherMembers.length
      if (otherMemberCount === 0) {
        throw new CliError(
          ExitCode.NotFound,
          `no other person in this workspace — you are the only member`,
          'a DM requires at least one other member; invite someone via `huly user invite <email>`',
        )
      }
    }
  } catch (err) {
    if (err instanceof CliError) throw err
    // account service unreachable or returned Forbidden — fall through
  }

  const memberHint =
    otherMemberCount > 0
      ? ` — workspace has ${otherMemberCount} other member${otherMemberCount === 1 ? '' : 's'}, but none matched exactly; pass a full email or 36-char UUID instead of --person`
      : ''
  throw new CliError(
    ExitCode.NotFound,
    `no person matching ${emailOrName}${memberHint}`,
    'try --members <uuid1> <uuid2> with raw account UUIDs instead of --person',
  )
}

// ---- list / get / create / update / delete ----

export async function listChannels(
  opts: {
    archived?: boolean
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
    const query: Record<string, unknown> = {}
    if (opts.archived !== undefined) query.archived = opts.archived
    const docs = (await withSpinner(
      'Loading channels…',
      () => client.findAll(CHANNEL_CLASS, query as any),
      opts,
    )) as Channel[]
    let r = docs
    if (opts.offset && opts.offset > 0) r = r.slice(opts.offset)
    if (opts.limit && opts.limit > 0) r = r.slice(0, opts.limit)
    if (shouldJson({ json: opts.json, ci: opts.ci })) {
      json(r)
      return
    }
    table(r as unknown as Record<string, unknown>[], COLUMNS.channel(), { count: true, title: 'channels' })
  } finally {
    await client.close()
  }
}

export async function getChannel(
  ref: string,
  opts: { json?: boolean; ci?: boolean; workspace?: string; url?: string },
): Promise<void> {
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const channel = await resolveChannel(client, ref)
    if (shouldJson({ json: opts.json, ci: opts.ci })) {
      json(channel)
      return
    }
    table([channel as unknown as Record<string, unknown>], COLUMNS.channel())
  } finally {
    await client.close()
  }
}

export async function createChannel(opts: {
  name?: string
  description?: string
  topic?: string
  private?: boolean
  autoJoin?: boolean
  members?: string[]
  json?: boolean
  ci?: boolean
  dryRun?: boolean
  workspace?: string
  url?: string
}): Promise<void> {
  if (!opts.name) throw new CliError(ExitCode.Validation, 'missing --name')
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const account = await client.getAccount()
    const memberIds: Ref<Doc>[] = []
    if (opts.members && opts.members.length > 0) {
      for (const m of opts.members) memberIds.push(await resolvePersonId(m, client))
    }
    memberIds.unshift(account.uuid as unknown as Ref<Doc>)
    const data: Record<string, unknown> = {
      name: opts.name,
      description: opts.description ?? '',
      topic: opts.topic ?? '',
      private: opts.private ?? false,
      archived: false,
      members: memberIds,
      owners: [account.uuid],
      autoJoin: opts.autoJoin ?? false,
      autoJoinForRoles: [],
    }
    if (opts.dryRun) {
      console.log('would create channel:')
      console.log(JSON.stringify({ _class: CHANNEL_CLASS, space: CHANNEL_SPACE, data }, null, 2))
      return
    }
    const id = await withSpinner(
      'Creating channel…',
      () => client.createDoc(CHANNEL_CLASS, CHANNEL_SPACE, data as any),
      opts,
    )
    invalidateIndex(client, CHANNEL_CLASS)
    if (shouldJson({ json: opts.json, ci: opts.ci })) {
      json({ _id: id, ...data })
      return
    }
    success(`created channel`, id)
  } finally {
    await client.close()
  }
}

export async function updateChannel(
  ref: string,
  opts: {
    name?: string
    description?: string
    topic?: string
    private?: boolean
    autoJoin?: boolean
    json?: boolean
    ci?: boolean
    dryRun?: boolean
    workspace?: string
    url?: string
  },
): Promise<void> {
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const channel = await resolveChannel(client, ref)
    const ops: Record<string, unknown> = {}
    if (opts.name) ops.name = opts.name
    if (opts.description !== undefined) ops.description = opts.description
    if (opts.topic !== undefined) ops.topic = opts.topic
    if (opts.private !== undefined) ops.private = opts.private
    if (opts.autoJoin !== undefined) ops.autoJoin = opts.autoJoin
    if (Object.keys(ops).length === 0)
      throw new CliError(
        ExitCode.Validation,
        'nothing to update',
        'pass --name/--description/--topic/--private/--auto-join',
      )
    if (opts.dryRun) {
      console.log(`would update channel ${channel._id}:`)
      console.log(JSON.stringify({ _class: CHANNEL_CLASS, objectId: channel._id, ops }, null, 2))
      return
    }
    await withSpinner(
      'Updating…',
      () => client.updateDoc(CHANNEL_CLASS, channel.space, channel._id, ops as any),
      opts,
    )
    updated(`updated channel`, channel._id)
  } finally {
    await client.close()
  }
}

export async function deleteChannels(
  refs: string[],
  opts: { workspace?: string; url?: string; yes?: boolean } = {},
): Promise<void> {
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const channels: Channel[] = []
    for (const r of refs) {
      try {
        channels.push(await resolveChannel(client, r))
      } catch (e) {
        if (e instanceof CliError) throw e
        throw new CliError(ExitCode.NotFound, `channel ${r} not found`)
      }
    }
    if (!opts.yes && channels.length > 1) {
      throw new CliError(
        ExitCode.Validation,
        `destructive: deleting ${channels.length} channels requires --yes`,
        're-run with --yes to confirm',
      )
    }
    let deleted = 0,
      skipped = 0
    for (const ch of channels) {
      try {
        await client.removeDoc(CHANNEL_CLASS, ch.space, ch._id as Ref<Channel>)
        deleted++
      } catch (e) {
        console.error(`failed to delete ${ch._id}: ${(e as Error).message}`)
        skipped++
      }
    }
    bulkRemoved(deleted, skipped)
  } finally {
    await client.close()
  }
}

// ---- archive / unarchive ----

export async function archiveChannel(
  ref: string,
  opts: { value?: boolean; dryRun?: boolean; workspace?: string; url?: string } = {},
): Promise<void> {
  const archive = opts.value ?? true
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const channel = await resolveChannel(client, ref)
    if (opts.dryRun) {
      console.log(`would set archived=${archive} on ${channel._id}`)
      return
    }
    await withSpinner('Archiving…', () =>
      client.updateDoc(CHANNEL_CLASS, channel.space, channel._id, { archived: archive } as any),
    )
    console.log(C.info(`archived channel`) + C.muted('  ') + C.emphasis(`${channel._id} archived=${archive}`))
  } finally {
    await client.close()
  }
}

// ---- members ----

export async function listChannelMembers(
  ref: string,
  opts: { json?: boolean; ci?: boolean; workspace?: string; url?: string },
): Promise<void> {
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const channel = await resolveChannel(client, ref)
    const members = channel.members ?? []
    if (shouldJson({ json: opts.json, ci: opts.ci })) {
      json(members)
      return
    }
    table(
      members.map((m) => ({ uuid: m })) as unknown as Record<string, unknown>[],
      [{ key: 'uuid', header: 'UUID' }],
      { count: true, title: 'members' },
    )
  } finally {
    await client.close()
  }
}

export async function joinChannel(
  ref: string,
  opts: { member?: string; dryRun?: boolean; workspace?: string; url?: string } = {},
): Promise<void> {
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const account = await client.getAccount()
    const channel = await resolveChannel(client, ref)
    const memberId = opts.member
      ? await resolvePersonId(opts.member, client)
      : (account.uuid as unknown as Ref<Doc>)
    if (channel.members?.includes(memberId)) {
      console.log('(already a member)')
      return
    }
    if (opts.dryRun) {
      console.log(`would join ${memberId} to channel ${channel._id}`)
      return
    }
    await withSpinner('Joining…', () =>
      client.updateDoc(CHANNEL_CLASS, channel.space, channel._id, {
        $push: { members: { $each: [memberId], $position: 0 } },
      } as any),
    )
    success(`joined member`, `${memberId} → ${channel._id}`)
  } finally {
    await client.close()
  }
}

export async function leaveChannel(
  ref: string,
  opts: { member?: string; dryRun?: boolean; workspace?: string; url?: string } = {},
): Promise<void> {
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const account = await client.getAccount()
    const channel = await resolveChannel(client, ref)
    const memberId = opts.member
      ? await resolvePersonId(opts.member, client)
      : (account.uuid as unknown as Ref<Doc>)
    if (!channel.members?.includes(memberId)) {
      console.log('(not a member)')
      return
    }
    if (opts.dryRun) {
      console.log(`would remove ${memberId} from channel ${channel._id}`)
      return
    }
    await withSpinner('Leaving…', () =>
      client.updateDoc(CHANNEL_CLASS, channel.space, channel._id, {
        $pull: { members: { $in: [memberId] } },
      } as any),
    )
    success(`removed member`, `${memberId} from ${channel._id}`)
  } finally {
    await client.close()
  }
}

export async function addChannelMembers(
  ref: string,
  members: string[],
  opts: { dryRun?: boolean; workspace?: string; url?: string } = {},
): Promise<void> {
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const channel = await resolveChannel(client, ref)
    const ids: Ref<Doc>[] = []
    for (const m of members) ids.push(await resolvePersonId(m, client))
    if (opts.dryRun) {
      console.log(`would add ${ids.length} members to channel ${channel._id}`)
      return
    }
    await withSpinner('Adding members…', () =>
      client.updateDoc(CHANNEL_CLASS, channel.space, channel._id, {
        $push: { members: { $each: ids, $position: 0 } },
      } as any),
    )
    console.log(C.ok(`added ${ids.length} members`) + C.muted('  ') + C.emphasis(`to ${channel._id}`))
  } finally {
    await client.close()
  }
}

export async function removeChannelMembers(
  ref: string,
  members: string[],
  opts: { dryRun?: boolean; workspace?: string; url?: string } = {},
): Promise<void> {
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const channel = await resolveChannel(client, ref)
    const ids: Ref<Doc>[] = []
    for (const m of members) ids.push(await resolvePersonId(m, client))
    if (opts.dryRun) {
      console.log(`would remove ${ids.length} members from channel ${channel._id}`)
      return
    }
    await withSpinner('Removing members…', () =>
      client.updateDoc(CHANNEL_CLASS, channel.space, channel._id, {
        $pull: { members: { $in: ids } },
      } as any),
    )
    success(`removed ${ids.length} members`, `from ${channel._id}`)
  } finally {
    await client.close()
  }
}

// ---- messages ----

export async function listChannelMessages(
  ref: string,
  opts: {
    limit?: number
    offset?: number
    json?: boolean
    ci?: boolean
    workspace?: string
    url?: string
  },
): Promise<void> {
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const channel = await resolveChannel(client, ref)
    const messages = (await withSpinner(
      'Loading messages…',
      () =>
        client.findAll(CHAT_MESSAGE_CLASS, {
          attachedTo: channel._id,
          attachedToClass: CHANNEL_CLASS,
          collection: 'messages',
        }),
      opts,
    )) as ChatMessage[]
    let r = messages
    if (opts.offset && opts.offset > 0) r = r.slice(opts.offset)
    if (opts.limit && opts.limit > 0) r = r.slice(0, opts.limit)
    if (shouldJson({ json: opts.json, ci: opts.ci })) {
      json(r)
      return
    }
    table(r as unknown as Record<string, unknown>[], COLUMNS.channelMessage(), {
      count: true,
      title: 'messages',
    })
  } finally {
    await client.close()
  }
}

export async function sendChannelMessage(
  ref: string,
  opts: {
    message?: string
    body?: string
    bodyFile?: string
    quote?: string
    json?: boolean
    ci?: boolean
    dryRun?: boolean
    workspace?: string
    url?: string
  },
): Promise<void> {
  const body = await readMessageBody(opts)
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const channel = await resolveChannel(client, ref)
    // HULY-20: ChatMessage.message is TypeMarkup (inline prosemirror JSON
    // string), rendered via MessageViewer with no collaborator lookup. Store
    // the converted prosemirror-JSON string inline — NOT a MarkupBlobRef.
    let messageMarkup = htmlToMarkup(body)
    if (opts.quote) {
      messageMarkup = prependMarkup(await buildQuoteMarkupForRef(client, opts.quote, opts), messageMarkup)
    }
    const data: Record<string, unknown> = {
      message: messageMarkup,
    }
    if (opts.dryRun) {
      console.log('would send channel message:')
      console.log(
        JSON.stringify(
          {
            _class: CHAT_MESSAGE_CLASS,
            space: channel.space,
            attachedTo: channel._id,
            attachedToClass: CHANNEL_CLASS,
            collection: 'messages',
            data,
          },
          null,
          2,
        ),
      )
      return
    }
    const id = await withSpinner('Sending…', () =>
      client.addCollection(
        CHAT_MESSAGE_CLASS,
        channel.space,
        channel._id,
        CHANNEL_CLASS,
        'messages',
        data as any,
      ),
    )
    if (shouldJson({ json: opts.json, ci: opts.ci })) {
      json({ _id: id, ...data })
      return
    }
    console.log(`sent: ${id}`)
  } finally {
    await client.close()
  }
}

export async function updateChannelMessage(
  ref: string,
  messageId: string,
  opts: {
    message?: string
    body?: string
    bodyFile?: string
    json?: boolean
    ci?: boolean
    dryRun?: boolean
    workspace?: string
    url?: string
  },
): Promise<void> {
  const body = await readMessageBody(opts)
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const channel = await resolveChannel(client, ref)
    const msg = await client.findOne(CHAT_MESSAGE_CLASS, { _id: messageId as Ref<ChatMessage> })
    if (!msg) throw new CliError(ExitCode.NotFound, `message ${messageId} not found`)
    if (msg.attachedTo !== channel._id) {
      throw new CliError(ExitCode.NotFound, 'message does not belong to this channel')
    }
    // HULY-20: inline prosemirror, same as sendChannelMessage.
    const messageMarkup = htmlToMarkup(body)
    const data: Record<string, unknown> = {
      message: messageMarkup,
      editedOn: Date.now(),
    }
    if (opts.dryRun) {
      console.log(`would update message ${messageId}:`)
      console.log(JSON.stringify({ _class: CHAT_MESSAGE_CLASS, space: msg.space, ops: data }, null, 2))
      return
    }
    await withSpinner('Updating…', () =>
      client.updateCollection(
        CHAT_MESSAGE_CLASS,
        msg.space as unknown as Ref<Space>,
        messageId as Ref<ChatMessage>,
        channel._id,
        CHANNEL_CLASS,
        'messages',
        data as any,
      ),
    )
    updated(`updated message`, messageId)
  } finally {
    await client.close()
  }
}

export async function deleteChannelMessages(
  ref: string,
  messageIds: string[],
  opts: { workspace?: string; url?: string; yes?: boolean } = {},
): Promise<void> {
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const channel = await resolveChannel(client, ref)
    if (!opts.yes && messageIds.length > 1) {
      throw new CliError(
        ExitCode.Validation,
        `destructive: deleting ${messageIds.length} messages requires --yes`,
        're-run with --yes to confirm',
      )
    }
    let deleted = 0,
      skipped = 0
    for (const id of messageIds) {
      const msg = await client.findOne(CHAT_MESSAGE_CLASS, { _id: id as Ref<ChatMessage> })
      if (!msg) {
        skipped++
        continue
      }
      if (msg.attachedTo !== channel._id) {
        console.error(`skipped: ${id} (message does not belong to this channel)`)
        skipped++
        continue
      }
      try {
        await client.removeCollection(
          CHAT_MESSAGE_CLASS,
          msg.space as unknown as Ref<Space>,
          id as Ref<ChatMessage>,
          channel._id,
          CHANNEL_CLASS,
          'messages',
        )
        deleted++
      } catch (e) {
        console.error(`failed: ${id}: ${(e as Error).message}`)
        skipped++
      }
    }
    bulkRemoved(deleted, skipped)
  } finally {
    await client.close()
  }
}

// ---- threads ----

export async function listThreadReplies(
  targetId: string,
  opts: {
    limit?: number
    offset?: number
    json?: boolean
    ci?: boolean
    workspace?: string
    url?: string
  },
): Promise<void> {
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const replies = (await client.findAll('chunter:class:ThreadMessage' as Ref<Class<ChatMessage>>, {
      attachedTo: targetId as Ref<Doc>,
    })) as ChatMessage[]
    let r = replies
    if (opts.offset && opts.offset > 0) r = r.slice(opts.offset)
    if (opts.limit && opts.limit > 0) r = r.slice(0, opts.limit)
    if (shouldJson({ json: opts.json, ci: opts.ci })) {
      json(r)
      return
    }
    table(r as unknown as Record<string, unknown>[], COLUMNS.channelMessage(), {
      count: true,
      title: 'messages',
    })
  } finally {
    await client.close()
  }
}

export async function addThreadReply(
  targetId: string,
  opts: {
    message?: string
    body?: string
    bodyFile?: string
    quote?: string
    json?: boolean
    ci?: boolean
    dryRun?: boolean
    workspace?: string
    url?: string
  },
): Promise<void> {
  const body = await readMessageBody(opts)
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const parent = await client.findOne(CHAT_MESSAGE_CLASS, { _id: targetId as Ref<ChatMessage> })
    if (!parent) throw new CliError(ExitCode.NotFound, `target message ${targetId} not found`)
    // HULY-20: ThreadMessage.message is TypeMarkup (inline prosemirror
    // JSON string). Inline storage, same as channel/dm messages.
    let messageMarkup = htmlToMarkup(body)
    if (opts.quote) {
      messageMarkup = prependMarkup(await buildQuoteMarkupForRef(client, opts.quote, opts), messageMarkup)
    }
    const data: Record<string, unknown> = {
      message: messageMarkup,
    }
    if (opts.dryRun) {
      console.log('would add thread reply:')
      console.log(
        JSON.stringify(
          { _class: 'chunter:class:ThreadMessage', space: parent.space, attachedTo: targetId, data },
          null,
          2,
        ),
      )
      return
    }
    const id = await withSpinner('Adding reply…', () =>
      client.addCollection(
        'chunter:class:ThreadMessage' as Ref<Class<ChatMessage>>,
        parent.space as unknown as Ref<Space>,
        targetId as Ref<Doc>,
        CHAT_MESSAGE_CLASS,
        'replies',
        data as any,
      ),
    )
    if (shouldJson({ json: opts.json, ci: opts.ci })) {
      json({ _id: id, ...data })
      return
    }
    success(`added reply`, id)
  } finally {
    await client.close()
  }
}

export async function updateThreadReply(
  replyId: string,
  opts: {
    message?: string
    body?: string
    bodyFile?: string
    json?: boolean
    ci?: boolean
    dryRun?: boolean
    workspace?: string
    url?: string
  },
): Promise<void> {
  const body = await readMessageBody(opts)
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const reply = await client.findOne('chunter:class:ThreadMessage' as Ref<Class<ChatMessage>>, {
      _id: replyId as Ref<ChatMessage>,
    })
    if (!reply) throw new CliError(ExitCode.NotFound, `thread reply ${replyId} not found`)
    // HULY-20: inline prosemirror, same as addThreadReply.
    const messageMarkup = htmlToMarkup(body)
    const data: Record<string, unknown> = { message: messageMarkup, editedOn: Date.now() }
    if (opts.dryRun) {
      console.log(`would update thread reply ${replyId}:`)
      console.log(
        JSON.stringify({ _class: 'chunter:class:ThreadMessage', space: reply.space, ops: data }, null, 2),
      )
      return
    }
    await withSpinner('Updating…', () =>
      client.updateCollection(
        'chunter:class:ThreadMessage' as Ref<Class<ChatMessage>>,
        reply.space as unknown as Ref<Space>,
        replyId as Ref<ChatMessage>,
        (reply as ChatMessage).attachedTo,
        CHAT_MESSAGE_CLASS,
        'replies',
        data as any,
      ),
    )
    updated(`updated reply`, replyId)
  } finally {
    await client.close()
  }
}

export async function deleteThreadReplies(
  replyIds: string[],
  opts: { workspace?: string; url?: string; yes?: boolean } = {},
): Promise<void> {
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    if (!opts.yes && replyIds.length > 1) {
      throw new CliError(
        ExitCode.Validation,
        `destructive: deleting ${replyIds.length} replies requires --yes`,
        're-run with --yes to confirm',
      )
    }
    let deleted = 0,
      skipped = 0
    for (const id of replyIds) {
      const reply = await client.findOne('chunter:class:ThreadMessage' as Ref<Class<ChatMessage>>, {
        _id: id as Ref<ChatMessage>,
      })
      if (!reply) {
        skipped++
        continue
      }
      try {
        await client.removeCollection(
          'chunter:class:ThreadMessage' as Ref<Class<ChatMessage>>,
          reply.space as unknown as Ref<Space>,
          id as Ref<ChatMessage>,
          (reply as ChatMessage).attachedTo,
          CHAT_MESSAGE_CLASS,
          'replies',
        )
        deleted++
      } catch (e) {
        console.error(`failed: ${id}: ${(e as Error).message}`)
        skipped++
      }
    }
    bulkRemoved(deleted, skipped)
  } finally {
    await client.close()
  }
}

// ---- DMs ----

export async function listDms(
  opts: {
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
    const dms = (await withSpinner(
      'Loading DMs…',
      () => client.findAll(DM_CLASS, {}),
      opts,
    )) as DirectMessage[]
    let r = dms
    if (opts.offset && opts.offset > 0) r = r.slice(opts.offset)
    if (opts.limit && opts.limit > 0) r = r.slice(0, opts.limit)
    if (shouldJson({ json: opts.json, ci: opts.ci })) {
      json(r)
      return
    }
    table(r as unknown as Record<string, unknown>[], [
      { key: 'name', header: 'NAME' },
      { key: 'description', header: 'DESCRIPTION' },
      { key: '_id', header: '_ID', format: (r) => String((r as unknown as DirectMessage)._id).slice(-12) },
    ])
  } finally {
    await client.close()
  }
}

export async function createDm(opts: {
  person?: string
  members?: string[]
  json?: boolean
  ci?: boolean
  dryRun?: boolean
  workspace?: string
  url?: string
}): Promise<Ref<Doc> | undefined> {
  if (!opts.person && (!opts.members || opts.members.length === 0)) {
    throw new CliError(ExitCode.Validation, 'missing --person or --members')
  }
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const account = await client.getAccount()
    const memberIds: Ref<Doc>[] = []
    if (opts.person)
      memberIds.push(await resolvePersonId(opts.person, client, { url: opts.url, workspace: opts.workspace }))
    if (opts.members) {
      for (const m of opts.members)
        memberIds.push(await resolvePersonId(m, client, { url: opts.url, workspace: opts.workspace }))
    }
    memberIds.unshift(account.uuid as unknown as Ref<Doc>)
    const data: Record<string, unknown> = {
      name: '',
      description: '',
      members: memberIds,
      pinned: false,
    }
    if (opts.dryRun) {
      console.log('would create DM:')
      console.log(JSON.stringify({ _class: DM_CLASS, space: CHANNEL_SPACE, data }, null, 2))
      return undefined
    }
    const id = await withSpinner(
      'Creating DM…',
      () => client.createDoc(DM_CLASS, CHANNEL_SPACE, data as any),
      opts,
    )
    if (shouldJson({ json: opts.json, ci: opts.ci })) {
      json({ _id: id, ...data })
      return undefined
    }
    success('created DM', id)
    return id as Ref<Doc>
  } finally {
    await client.close()
  }
}

export async function listDmMessages(
  dmRef: string,
  opts: {
    limit?: number
    offset?: number
    json?: boolean
    ci?: boolean
    workspace?: string
    url?: string
  },
): Promise<void> {
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const dmId = await resolveRef(dmRef, {
      client,
      classId: DM_CLASS as Ref<Class<Doc>>,
    })
    const messages = (await withSpinner(
      'Loading DM messages…',
      () =>
        client.findAll(CHAT_MESSAGE_CLASS, {
          attachedTo: dmId as Ref<Doc>,
          attachedToClass: DM_CLASS,
          collection: 'messages',
        }),
      opts,
    )) as ChatMessage[]
    let r = messages
    if (opts.offset && opts.offset > 0) r = r.slice(opts.offset)
    if (opts.limit && opts.limit > 0) r = r.slice(0, opts.limit)
    if (shouldJson({ json: opts.json, ci: opts.ci })) {
      json(r)
      return
    }
    table(r as unknown as Record<string, unknown>[], COLUMNS.channelMessage(), {
      count: true,
      title: 'messages',
    })
  } finally {
    await client.close()
  }
}

export async function sendDmMessage(
  dmRef: string,
  opts: {
    message?: string
    body?: string
    bodyFile?: string
    person?: string
    quote?: string
    json?: boolean
    ci?: boolean
    dryRun?: boolean
    workspace?: string
    url?: string
  },
): Promise<void> {
  const body = await readMessageBody(opts)
  // HULY-20: ChatMessage.message is TypeMarkup (inline prosemirror JSON).
  // Compute the converted markup up-front so both dry-run previews (the
  // --person one below and the resolved-DM one in the try-block) reflect
  // the value that would actually be stored, not the raw HTML input.
  const messageMarkup = htmlToMarkup(body)
  // --person <email>: resolve or auto-create DM, then send.
  if (opts.person !== undefined && opts.person !== '') {
    // CLI-04: forward --dry-run so createDm doesn't actually mutate state
    // and emit a preview instead.
    const dmId = await createDm({
      person: opts.person,
      dryRun: opts.dryRun,
      workspace: opts.workspace,
      url: opts.url,
    })
    if (opts.dryRun) {
      console.log('would send DM:')
      console.log(
        JSON.stringify(
          {
            wouldCreateDm: { person: opts.person },
            wouldSendTo: dmRef,
            message: messageMarkup,
          },
          null,
          2,
        ),
      )
      return
    }
    if (dmId !== undefined) dmRef = String(dmId)
  }
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  try {
    const dmId = await resolveRef(dmRef, {
      client,
      classId: DM_CLASS as Ref<Class<Doc>>,
    })
    const dm = await client.findOne(DM_CLASS, { _id: dmId as Ref<DirectMessage> })
    if (!dm) throw new CliError(ExitCode.NotFound, `DM ${dmRef} not found`)
    // HULY-20: messageMarkup was computed above (before the --person branch)
    // so both dry-run previews show the same value that would be stored.
    let finalMarkup = messageMarkup
    if (opts.quote) {
      finalMarkup = prependMarkup(await buildQuoteMarkupForRef(client, opts.quote, opts), finalMarkup)
    }
    const data: Record<string, unknown> = { message: finalMarkup }
    if (opts.dryRun) {
      console.log('would send DM:')
      console.log(
        JSON.stringify(
          {
            _class: CHAT_MESSAGE_CLASS,
            space: dm.space,
            attachedTo: dmId,
            attachedToClass: DM_CLASS,
            collection: 'messages',
            data,
          },
          null,
          2,
        ),
      )
      return
    }
    const id = await withSpinner('Sending…', () =>
      client.addCollection(
        CHAT_MESSAGE_CLASS,
        dm.space as unknown as Ref<Space>,
        dmId as Ref<Doc>,
        DM_CLASS,
        'messages',
        data as any,
      ),
    )
    if (shouldJson({ json: opts.json, ci: opts.ci })) {
      json({ _id: id, ...data })
      return
    }
    console.log(`sent: ${id}`)
  } finally {
    await client.close()
  }
}

// ---- quote + create-issue-from-message (s0.7.445+) ----

type MarkupNodeLike = {
  type: string
  content?: MarkupNodeLike[]
  attrs?: Record<string, unknown>
  marks?: Array<{ type: string; attrs?: Record<string, unknown> }>
  text?: string
  [k: string]: unknown
}

const THREAD_MESSAGE_CLASS = 'chunter:class:ThreadMessage' as Ref<Class<ChatMessage>>

async function resolveChatMessage(client: PlatformClient, ref: string): Promise<ChatMessage> {
  for (const cls of [CHAT_MESSAGE_CLASS, THREAD_MESSAGE_CLASS]) {
    try {
      const id = await resolveRef(ref, { client, classId: cls as Ref<Class<Doc>> })
      const doc = await client.findOne(cls, { _id: id as Ref<ChatMessage> })
      if (doc) return doc
    } catch {
      // try the next class (ThreadMessage refs don't resolve as ChatMessage here)
    }
  }
  // Last resort: raw _id lookup on ChatMessage.
  const raw = await client.findOne(CHAT_MESSAGE_CLASS, { _id: ref as Ref<ChatMessage> })
  if (raw) return raw
  throw new CliError(ExitCode.NotFound, `message ${ref} not found`)
}

/** Web-UI deep link to a message, mirroring upstream `getMessageLink`. */
async function getMessageLink(
  client: PlatformClient,
  message: ChatMessage,
  opts: { url?: string; workspace?: string },
): Promise<string> {
  void client
  const base = (opts.url ?? readEnv().url ?? '').replace(/\/$/, '')
  const workspace = await resolveWorkspace(opts).catch(() => readEnv().workspace ?? '')
  const isThread = String(message._class) === String(THREAD_MESSAGE_CLASS)
  const targetClass = isThread ? message.attachedToClass : message.attachedToClass
  const targetId = message.attachedTo
  const id = encodeURIComponent(`${targetClass}/${targetId}`)
  const threadParent = isThread ? `/${message.attachedTo}` : ''
  return `${base}/workbench/${workspace}/chunter/${id}${threadParent}?message=${message._id}`
}

function quoteReferenceText(node: MarkupNodeLike): string {
  const label = node.attrs?.label
  if (typeof label === 'string' && label.length > 0) return label
  const textOf = (n: MarkupNodeLike): string =>
    (n.type === 'text' ? (n.text ?? '') : '') + (n.content?.map(textOf).join('') ?? '')
  const visible = (node.content ?? []).map(textOf).join('')
  if (visible.length > 0) return visible
  const id = node.attrs?.id
  return typeof id === 'string' ? id : ''
}

function toQuoteNode(node: MarkupNodeLike): MarkupNodeLike | undefined {
  if (node.type === 'blockquote' || node.type === 'image' || node.type === 'gif') return undefined
  if (node.type === 'reference') {
    const text = quoteReferenceText(node)
    if (text.length === 0) return undefined
    return { type: 'text', text: `@${text}`, marks: node.marks }
  }
  const content = node.content?.map(toQuoteNode).filter((n): n is MarkupNodeLike => n !== undefined)
  if (node.content !== undefined && node.content.length > 0 && content?.length === 0) {
    if (node.type !== 'paragraph') return undefined
  }
  return { ...node, ...(content !== undefined ? { content } : {}) }
}

/** Port of upstream `buildQuoteMarkup` (chunter-resources quote.ts). */
export function buildQuoteMarkup(
  messageMarkup: string,
  attribution: string,
  link: string,
  linkLabel?: string,
): string {
  const doc = markupToJSON(messageMarkup) as MarkupNodeLike
  const content = (doc.content ?? []).map(toQuoteNode).filter((n): n is MarkupNodeLike => n !== undefined)
  const quotedContent = content.slice(0, 3)
  if (content.length > 3) {
    quotedContent.push({
      type: 'paragraph',
      content: [{ type: 'text', text: '…' }],
    })
  }
  return jsonToMarkup({
    type: 'doc',
    content: [
      {
        type: 'blockquote',
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: attribution },
              { type: 'text', text: ' ' },
              {
                type: 'text',
                text: linkLabel ?? link,
                marks: [{ type: 'link', attrs: { href: link } }],
              },
            ],
          },
          ...quotedContent,
        ],
      },
      { type: 'paragraph', content: [] },
    ],
  } as never)
}

async function buildQuoteMarkupForRef(
  client: PlatformClient,
  ref: string,
  opts: { url?: string; workspace?: string },
): Promise<string> {
  const message = await resolveChatMessage(client, ref)
  if (String(message._class) === String(THREAD_MESSAGE_CLASS)) {
    throw new CliError(
      ExitCode.Validation,
      'cannot quote a thread reply',
      'quote a top-level channel/DM message instead',
    )
  }
  const link = await getMessageLink(client, message, opts)
  let author = ''
  if (message.createdBy) {
    // createdBy may be the Person _id, the account/person UUID, or a social
    // id — try each in turn, mirroring upstream getPersonByPersonId.
    const queries: Array<Record<string, unknown>> = [
      { _id: message.createdBy },
      { personUuid: message.createdBy },
    ]
    try {
      const acc = await connectAccountCli(opts)
      const personUuid = await acc.findPersonBySocialId(message.createdBy as never, true)
      if (personUuid) queries.push({ _id: personUuid }, { personUuid })
    } catch {
      // account service unreachable — fall through with local queries only
    }
    for (const q of queries) {
      const person = (await client
        .findOne('contact:class:Person' as Ref<Class<Doc>>, q as never)
        .catch(() => undefined)) as (Doc & { name?: string }) | undefined
      if (person?.name) {
        author = person.name
        break
      }
    }
  }
  const attribution = `${author || link} wrote:`
  return buildQuoteMarkup(message.message, attribution, link, 'Show original')
}

function issueMessageText(node: MarkupNodeLike): string {
  if (node.type === 'text') return node.text ?? ''
  if (node.type === 'reference') return String(node.attrs?.label ?? '')
  if (node.type === 'hardBreak' || node.type === 'hard_break') return '\n'
  const text = (node.content ?? []).map(issueMessageText).join('')
  return ['paragraph', 'heading', 'codeBlock', 'code_block'].includes(node.type) ? text + '\n' : text
}

function referencesToText(node: MarkupNodeLike): MarkupNodeLike[] {
  if (node.type === 'reference') {
    const label = String(node.attrs?.label ?? '')
    const text = label !== '' ? label : (node.content ?? []).map(issueMessageText).join('')
    return text === '' ? [] : [{ type: 'text', text }]
  }
  return [{ ...node, content: node.content?.flatMap(referencesToText) }]
}

function stripOmittedFileNodes(
  node: MarkupNodeLike,
  omittedFiles: ReadonlySet<string>,
): MarkupNodeLike | undefined {
  const fileId = node.attrs?.['file-id']
  if (typeof fileId === 'string' && omittedFiles.has(fileId)) return undefined
  if (node.content) {
    node = {
      ...node,
      content: node.content
        .map((c) => stripOmittedFileNodes(c, omittedFiles))
        .filter((c): c is MarkupNodeLike => c !== undefined),
    }
  }
  return node
}

/**
 * Port of upstream `getMessageIssueData`: title from the first non-empty
 * line (≤100 chars), description = message content (references flattened
 * to text) plus a source-link paragraph. Attachments cannot be copied by
 * the CLI (no blob upload plumbing), so their inline nodes are omitted —
 * mirroring upstream's omission handling — instead of dangling.
 */
export function getMessageIssueData(
  messageMarkup: string,
  sourceUrl: string,
  omittedFileIds: ReadonlySet<string> = new Set(),
): { title: string; description: string } {
  const parsed = markupToJSON(messageMarkup) as MarkupNodeLike
  const doc: MarkupNodeLike = {
    ...parsed,
    content: (parsed.content ?? []).flatMap(referencesToText),
  }
  const cleaned = stripOmittedFileNodes(doc, omittedFileIds) ?? doc
  const firstLine =
    issueMessageText(cleaned)
      .split(/\r?\n/)
      .find((line) => line.trim().length > 0)
      ?.trim() ?? 'New issue'
  const characters = Array.from(firstLine)
  const title = characters.length > 100 ? characters.slice(0, 99).join('') + '…' : firstLine
  return {
    title,
    description: jsonToMarkup({
      ...cleaned,
      content: [
        ...(cleaned.content ?? []),
        {
          type: 'paragraph',
          content: [
            {
              type: 'text',
              text: 'Source message',
              marks: [{ type: 'link', attrs: { href: sourceUrl } }],
            },
          ],
        },
      ],
    } as never),
  }
}

export interface CreateIssueFromMessageOpts {
  fromMessage?: string
  project?: string
  title?: string
  dryRun?: boolean
  json?: boolean
  ci?: boolean
  workspace?: string
  url?: string
}

async function createIssueFromMessageImpl(
  containerId: Ref<Doc>,
  opts: CreateIssueFromMessageOpts,
): Promise<void> {
  if (!opts.fromMessage) throw new CliError(ExitCode.Validation, 'missing --from-message')
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  let title: string
  let description: string
  try {
    const message = await resolveChatMessage(client, opts.fromMessage)
    if (message.attachedTo !== containerId && String(message._class) !== String(THREAD_MESSAGE_CLASS)) {
      throw new CliError(
        ExitCode.Validation,
        `message ${opts.fromMessage} does not belong to this channel/DM`,
      )
    }
    const sourceUrl = await getMessageLink(client, message, opts)
    const attachments = (await client
      .findAll('attachment:class:Attachment' as Ref<Class<Doc>>, {
        attachedTo: message._id,
      })
      .catch(() => [])) as Array<Doc & { file?: string; name?: string }>
    const omittedFileIds = new Set(attachments.map((a) => String(a.file ?? '')).filter((f) => f.length > 0))
    if (attachments.length > 0) {
      console.error(
        `warning: ${attachments.length} attachment(s) not copied to the new issue: ${attachments
          .map((a) => a.name ?? a.file ?? a._id)
          .join(', ')}`,
      )
    }
    const data = getMessageIssueData(message.message, sourceUrl, omittedFileIds)
    title = opts.title ?? data.title
    description = data.description
  } finally {
    await client.close()
  }
  await createIssue({
    project: opts.project,
    title,
    descriptionMarkup: description,
    dryRun: opts.dryRun,
    json: opts.json,
    ci: opts.ci,
    workspace: opts.workspace,
    url: opts.url,
  })
}

export async function createIssueFromChannelMessage(
  ref: string,
  opts: CreateIssueFromMessageOpts = {},
): Promise<void> {
  if (!opts.fromMessage) throw new CliError(ExitCode.Validation, 'missing --from-message')
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  let channel: Channel
  try {
    channel = await resolveChannel(client, ref)
  } finally {
    await client.close()
  }
  await createIssueFromMessageImpl(channel._id, opts)
}

export async function createIssueFromDmMessage(
  ref: string,
  opts: CreateIssueFromMessageOpts = {},
): Promise<void> {
  if (!opts.fromMessage) throw new CliError(ExitCode.Validation, 'missing --from-message')
  const client = await connectCli({ url: opts.url, workspace: opts.workspace })
  let dmId: Ref<Doc>
  try {
    dmId = await resolveRef(ref, { client, classId: DM_CLASS as Ref<Class<Doc>> })
    const dm = await client.findOne(DM_CLASS, { _id: dmId as Ref<DirectMessage> })
    if (!dm) throw new CliError(ExitCode.NotFound, `DM ${ref} not found`)
  } finally {
    await client.close()
  }
  await createIssueFromMessageImpl(dmId, opts)
}

// ---- helpers ----

async function readMessageBody(opts: {
  message?: string
  body?: string
  bodyFile?: string
}): Promise<string> {
  if (opts.body && opts.bodyFile) {
    throw new CliError(ExitCode.Validation, 'ambiguous body input', 'pass only one of --body or --body-file')
  }
  if (opts.bodyFile) {
    const fs = await import('node:fs/promises')
    return (await fs.readFile(opts.bodyFile, 'utf8')).trim()
  }
  if (opts.body) return opts.body
  if (opts.message) return opts.message
  throw new CliError(ExitCode.Validation, 'missing --body or --body-file')
}
