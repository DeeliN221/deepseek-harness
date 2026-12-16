/** Serve change summaries and comparisons, and open declared or changed workspace files verified by the viewed Session's filesystem. */
import { createHash } from 'node:crypto'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type {} from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-workspace-files'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-session-query'
import type { WorkspaceFileDiff } from '@deepseek-ai/dsh-workspace-changes'
import type { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import {
  CHANGES_DIFF_PATH, CHANGES_OPEN_PATH, CHANGED_FILES_PATH, PENDING_ACCEPT_PATH, PENDING_ACKNOWLEDGE_PATH, PENDING_CHANGES_PATH,
  PENDING_DIFF_PATH, PENDING_RESTORE_PATH, PENDING_UNDO_PATH,
  isChangesEvent, recordedAdditions, type ChangesDiff, type ChangesSummary,
} from './changes.ts'
import { isPresentedData, isPresentedFile, PRESENT_OPEN_PATH, PRESENT_HOST_PATH, type PresentedHost } from './presented.ts'

/**
 * Register the deliverables routes inside Connection's authentication fence:
 * desktop metadata, change summaries and comparisons, declared-file actions,
 * and changed-file opening.
 * @param ctx - Session lookup, change summaries, native opener, and route lifetime.
 */
export function registerPresentOpen(ctx: Context): void {
  ctx.connection.fetch.register({
    path: PRESENT_HOST_PATH, methods: ['GET'], requestBody: 'buffered',
    fetch: () => Promise.resolve(Response.json(ctx.desktopFiles.hostDesktop() satisfies PresentedHost,
      { headers: { 'cache-control': 'no-store' } })),
  })
  ctx.connection.fetch.register({
    path: PENDING_CHANGES_PATH, methods: ['GET'], requestBody: 'buffered',
    fetch: request => Promise.resolve(handlePendingChanges(ctx, request)),
  })
  ctx.connection.fetch.register({
    path: PENDING_ACKNOWLEDGE_PATH, methods: ['POST'], requestBody: 'buffered',
    fetch: request => Promise.resolve(handlePendingAcknowledge(ctx, request)),
  })
  ctx.connection.fetch.register({
    path: PENDING_ACCEPT_PATH, methods: ['POST'], requestBody: 'buffered',
    fetch: request => Promise.resolve(handlePendingAccept(ctx, request)),
  })
  const lifetime = new AbortController()
  const pending = new Set<Promise<Response>>()
  ctx.effect(() => async () => {
    lifetime.abort()
    await Promise.allSettled(pending)
  })
  const routes = [
    [CHANGED_FILES_PATH, ['GET'], handleChangesSummary],
    [PRESENT_OPEN_PATH, ['GET', 'POST'], handlePresentOpen], [CHANGES_OPEN_PATH, ['GET', 'POST'], handleChangesOpen], [CHANGES_DIFF_PATH, ['GET'], handleChangesDiff],
    [PENDING_DIFF_PATH, ['GET'], handlePendingDiff], [PENDING_RESTORE_PATH, ['POST'], handlePendingRestore],
    [PENDING_UNDO_PATH, ['POST'], handlePendingUndo],
  ] as const
  for (const [path, methods, handler] of routes) {
    ctx.connection.fetch.register({
      path,
      methods: [...methods],
      requestBody: 'buffered',
      fetch: (request) => {
        const task = handler(ctx, new Request(request, {
          signal: AbortSignal.any([request.signal, lifetime.signal]),
        }))
        pending.add(task)
        void task.then(() => { pending.delete(task) }, () => { pending.delete(task) })
        return task
      },
    })
  }
}

const NUMERIC = /^\d+$/

function coordinate(value: string | null): number | undefined {
  return value !== null && NUMERIC.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : undefined
}

/** Translate lookup and filesystem failures into the not-found or failure status the browser retries from. */
function failureStatus(error: unknown): number {
  const remote = remoteErrorOf(error)
  const missing = remote?.code === 'session/not-found' || remote?.code === 'workspace-file/not-found'
    || remote?.code === 'workspace-file/not-regular-file' || error instanceof Error && 'code' in error
    && (error.code === 'SESSION_QUERY_SESSION_NOT_FOUND' || error.code === 'SESSION_QUERY_EVENT_NOT_FOUND'
      || error.code === 'ENOENT' || error.code === 'ENOTDIR')
  return missing ? 404 : 500
}

/**
 * Read the addressed event once the Host desktop is known to be available.
 * @returns the event with its Session header, or the refusal to answer with.
 */
async function readTarget(ctx: Context, request: Request, id: string, seq: number): Promise<Awaited<ReturnType<Context['sessionQuery']['readEvent']>> | Response> {
  request.signal.throwIfAborted()
  if (!ctx.desktopFiles.hostDesktop().available) return new Response('Host desktop unavailable.', { status: 409 })
  return ctx.sessionQuery.readEvent({ sessionId: id as SessionId, seq: seq as SessionSeq, before: 0, after: 0 }, request.signal)
}

/**
 * Open one verified Host path. A file is verified through the Session
 * filesystem; a directory is verified by the Host filesystem mapping alone.
 * @returns the HTTP status to answer with.
 */
async function openVerified(ctx: Context, request: Request, path: string, action: 'open' | 'reveal', allowed?: () => boolean): Promise<Response> {
  const { fs } = ctx
  const mapped = fs.processPathFromHostPath(path)
  if (mapped === undefined || fs.processPath(await fs.resolve(mapped, { signal: request.signal })) !== path) {
    return new Response('Path has no verified Host path.', { status: 422 })
  }
  request.signal.throwIfAborted()
  if (request.method === 'GET') {
    return Response.json(await ctx.desktopFiles.applications({ path }, request.signal),
      { headers: { 'cache-control': 'no-store' } })
  }
  if (allowed !== undefined && !allowed()) return new Response('Review is read-only.', { status: 409 })
  const application = new URL(request.url).searchParams.get('application')
  await ctx.desktopFiles.open({ path, ...(action === 'reveal' ? { action }
    : application === null ? {} : { application }) }, request.signal)
  return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } })
}

async function handlePresentOpen(ctx: Context, request: Request): Promise<Response> {
  const query = new URL(request.url).searchParams
  const action = query.get('action') ?? 'open'
  if (action !== 'open' && action !== 'reveal') return new Response('Invalid file action.', { status: 400 })
  const id = query.get('sessionId')
  const seq = coordinate(query.get('seq'))
  const index = coordinate(query.get('index'))
  if (!id || seq === undefined || index === undefined) return new Response('Invalid Presented file coordinates.', { status: 400 })
  try {
    const read = await readTarget(ctx, request, id, seq)
    if (read instanceof Response) return read
    const { target } = read
    const file = target.type === 'deliverables/presented' && isPresentedData(target.data) ? target.data.files[index] : undefined
    if (!isPresentedFile(file)) return new Response('Presented file not found in this Session result.', { status: 404 })
    request.signal.throwIfAborted()
    const scope = await ctx.workspaceFiles.scopeOf(id as SessionId, request.signal)
    if (scope === undefined) return new Response('Presented file Session not found.', { status: 404 })
    const { absolutePath: path } = await ctx.workspaceFiles.stat(scope, file.path, request.signal)
    return await openVerified(ctx, request, path, action)
  } catch (error: unknown) {
    request.signal.throwIfAborted()
    return new Response('Presented file unavailable.', { status: failureStatus(error) })
  }
}

/** Read exactly one owned event from the loaded Session. Inherited events cannot authorize workspace access. */
async function recordedChanges(ctx: Context, id: SessionId, seq: number, signal: AbortSignal) {
  const session = ctx.get('agents')?.get(id)?.session
  if (!session || session.id !== id || seq < session.inheritedEventCount || seq >= session.seq) return
  signal.throwIfAborted()
  const [event] = await session.readEvents(seq as typeof session.seq, (seq + 1) as typeof session.seq)
  signal.throwIfAborted()
  if (ctx.get('agents')?.get(id)?.session !== session || event?.seq !== seq || event.type !== 'workspace/changes') return
  if (!isChangesEvent(event.data) || event.data.summary?.turn !== event.data.turn) return
  const { summary, additions } = event.data
  const checks = summary.files.map(() => new Map<number, string>())
  if (Array.isArray(additions) && additions.length <= 768) {
    for (const entry of additions) {
      if (!Array.isArray(entry) || entry.length !== 3) continue
      const index: unknown = entry[0]
      const line: unknown = entry[1]
      const hash: unknown = entry[2]
      if (typeof index !== 'number' || !Number.isSafeInteger(index) || typeof line !== 'number' || !Number.isSafeInteger(line) || line < 1
        || typeof hash !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(hash)) continue
      const file = summary.files[index]
      if (file && !file.binary && !file.oversized && file.added > 0) checks[index]?.set(line, hash)
    }
  }
  return { summary, checks, event }
}

/** Only metadata and candidate positions cross the summary route. */
async function handleChangesSummary(ctx: Context, request: Request): Promise<Response> {
  const query = new URL(request.url).searchParams
  const id = query.get('sessionId')
  const seq = coordinate(query.get('seq'))
  if (!id || seq === undefined) return new Response('Invalid change summary coordinates.', { status: 400 })
  try {
    const live = ctx.workspaceChanges.summary(id as SessionId, seq)
    const recorded = live ? undefined : await recordedChanges(ctx, id as SessionId, seq, request.signal)
    const summary = live ?? recorded?.summary
    if (!summary) return new Response('Change summary unavailable.', { status: 404 })
    const { turn, cwd, total, added, deleted } = summary
    const files = summary.files.map(({ path, display, added, deleted, binary, oversized }) =>
      ({ path, display, added, deleted, ...binary && { binary }, ...oversized && { oversized } }))
    const recordedLines = recorded?.checks.map(lines => [...lines.keys()].sort((a, b) => a - b))
    return Response.json({ turn, cwd, files, total, added, deleted, ...recordedLines && { recordedLines } } satisfies ChangesSummary,
      { headers: { 'cache-control': 'no-store' } })
  } catch (error: unknown) {
    request.signal.throwIfAborted()
    return new Response('Change summary unavailable.', { status: failureStatus(error) })
  }
}

/** A changed file's coordinates from a route query, or the 400 to answer with. */
function changedFileCoordinates(request: Request): { id: SessionId; seq: number; index: number } | Response {
  const query = new URL(request.url).searchParams
  const id = query.get('sessionId')
  const seq = coordinate(query.get('seq'))
  const index = coordinate(query.get('index'))
  if (!id || seq === undefined || index === undefined) return new Response('Invalid changed file coordinates.', { status: 400 })
  return { id: id as SessionId, seq, index }
}

function idleInDirectory(ctx: Context, id: SessionId, cwd: string): boolean {
  const agent = ctx.get('agents')?.get(id)
  return agent?.status === 'idle' && agent.ctx.get('workingDirectory')?.get(agent.session) === cwd
}

/** Match only unique additions still at their recorded positions. No working-copy text leaves the Host. */
async function matchingLines(
  ctx: Context, id: SessionId, seq: number, index: number, diff: WorkspaceFileDiff | undefined, signal: AbortSignal,
): Promise<number[]> {
  const recorded = diff ? undefined : await recordedChanges(ctx, id, seq, signal)
  const summary = recorded?.summary ?? ctx.workspaceChanges.summary(id, seq)
  const path = summary?.files[index]?.path
  if (!summary || !path || !isAbsolute(summary.cwd) || (diff && (diff.kind !== 'text' || path !== diff.path))) return []
  const additions = diff ? recordedAdditions(diff) : new Map<number, string>()
  const hashes = recorded?.checks[index]
  if (!additions.size && !hashes?.size) return []
  const allowed = (): boolean => idleInDirectory(ctx, id, summary.cwd)
  if (!allowed()) return []
  const scope = { sessionId: id, workspaceRoot: summary.cwd }
  const child = relative(summary.cwd, resolve(summary.cwd, path))
  if (!child || child === '..' || child.startsWith(`..${sep}`) || isAbsolute(child)) return []
  const root = ctx.fs.processPath(await ctx.fs.resolve(summary.cwd, { signal }))
  const stat = await ctx.workspaceFiles.stat(scope, path, signal)
  if (!allowed() || stat.absolutePath !== resolve(root, child)) return []
  const file = await ctx.workspaceFiles.readBytes(scope, stat.absolutePath, {}, signal)
  if (!allowed() || !file.eof || file.absolutePath !== stat.absolutePath || file.version !== stat.version) return []
  if (file.data.includes(0)) return []
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(file.data)
  if (hashes) {
    const lines = text.split('\n')
    for (const [line, expected] of hashes) {
      const value = lines[line - 1]
      if (value !== undefined && createHash('sha256').update(JSON.stringify([path, line, value])).digest('base64url') === expected) {
        additions.set(line, value)
      }
    }
  }
  const candidates = new Map<string, number>()
  for (const [line, value] of additions) {
    if (value.trim() && !value.includes('\uFFFD')) candidates.set(value, candidates.has(value) ? 0 : line)
  }
  for (const hunk of diff?.hunks ?? []) {
    for (const row of hunk.lines) if (row.startsWith(' ')) candidates.delete(row.slice(1))
  }
  const matches = new Set<number>()
  let line = 0
  for (let start = 0; start < text.length;) {
    const end = text.indexOf('\n', start)
    const value = text.slice(start, end < 0 ? text.length : end)
    const expected = candidates.get(value)
    line++
    if (expected === line) matches.add(line)
    else if (expected !== undefined) {
      matches.delete(expected)
      candidates.delete(value)
    }
    if (end < 0) break
    start = end + 1
  }
  return [...matches]
}

/** Read history only for an owned change event. Line checks keep their separate working-copy rules. */
async function handleChangesDiff(ctx: Context, request: Request): Promise<Response> {
  const coordinates = changedFileCoordinates(request)
  if (coordinates instanceof Response) return coordinates
  const { id, seq, index } = coordinates
  const { signal } = request
  const headers = { 'cache-control': 'no-store' }
  const unavailable = (reason: Extract<ChangesDiff, { kind: 'unavailable' }>['reason'], status: number) =>
    Response.json({ kind: 'unavailable', reason }, { status, headers })
  try {
    const checkLines = new URL(request.url).searchParams.get('lines') === '1'
    let liveError: Error | undefined
    try {
      const diff = await ctx.workspaceChanges.diff(id, seq, index, signal)
      if (checkLines) return Response.json(await matchingLines(ctx, id, seq, index, diff, signal), { headers })
      if (diff) return Response.json(diff, { headers })
    } catch (error) {
      signal.throwIfAborted()
      if (checkLines) throw error
      liveError = error instanceof Error ? error : new Error('Comparison read failed', { cause: error })
    }
    const recorded = await recordedChanges(ctx, id, seq, signal)
    if (!recorded && liveError) throw liveError
    if (!recorded) return unavailable(ctx.get('agents')?.get(id)?.session ? 'event' : 'session', 404)
    if (!recorded.summary.files[index]) return unavailable('index', 404)
    return Response.json(await ctx.workspaceChanges.history(id, recorded.event, index, signal), { headers })
  } catch (error: unknown) {
    signal.throwIfAborted()
    const code = error instanceof Error && 'code' in error ? error.code : undefined
    if (code === 'EACCES' || code === 'EPERM') return unavailable('denied', 403)
    const status = failureStatus(error)
    return unavailable(status === 404 ? 'event' : 'read-failed', status)
  }
}

/** A Session's accumulated un-acknowledged changes; 404 while nothing is pending. */
function handlePendingChanges(ctx: Context, request: Request): Response {
  const id = new URL(request.url).searchParams.get('sessionId')
  if (!id) return new Response('Invalid pending changes coordinates.', { status: 400 })
  const pending = ctx.workspaceChanges.pending(id as SessionId)
  if (pending === undefined) return new Response('No pending changes.', { status: 404 })
  return Response.json(pending, { headers: { 'cache-control': 'no-store' } })
}

/** One pending file's accumulated comparison; 404 while nothing is pending or the index names no file. */
async function handlePendingDiff(ctx: Context, request: Request): Promise<Response> {
  const query = new URL(request.url).searchParams
  const id = query.get('sessionId')
  const index = coordinate(query.get('index'))
  if (!id || index === undefined) return new Response('Invalid pending comparison coordinates.', { status: 400 })
  try {
    const diff = await ctx.workspaceChanges.pendingDiff(id as SessionId, index, request.signal)
    if (diff === undefined) return new Response('Pending comparison unavailable.', { status: 404 })
    return Response.json(diff, { headers: { 'cache-control': 'no-store' } })
  } catch (error: unknown) {
    request.signal.throwIfAborted()
    return new Response('Pending comparison unavailable.', { status: failureStatus(error) })
  }
}

/** Accept named pending files without touching them; no `path` accepts every pending file. */
function handlePendingAccept(ctx: Context, request: Request): Response {
  const query = new URL(request.url).searchParams
  const id = query.get('sessionId')
  if (!id) return new Response('Invalid pending accept coordinates.', { status: 400 })
  const paths = query.getAll('path')
  const accepted = ctx.workspaceChanges.acceptPending(id as SessionId, paths.length === 0 ? undefined : paths)
  return Response.json({ accepted }, { headers: { 'cache-control': 'no-store' } })
}

/** Write pending files' turn-start content back; no `index` restores every pending file. */
async function handlePendingRestore(ctx: Context, request: Request): Promise<Response> {
  const query = new URL(request.url).searchParams
  const id = query.get('sessionId')
  if (!id) return new Response('Invalid pending restore coordinates.', { status: 400 })
  const raw = query.getAll('index')
  const indexes = raw.map(value => coordinate(value))
  if (indexes.some(index => index === undefined)) return new Response('Invalid pending restore coordinates.', { status: 400 })
  try {
    const outcome = await ctx.workspaceChanges.restorePending(
      id as SessionId, indexes.length === 0 ? undefined : indexes as number[], { force: query.get('force') === '1' }, request.signal,
    )
    if (outcome === undefined) return new Response('No pending changes.', { status: 404 })
    return Response.json(outcome, { headers: { 'cache-control': 'no-store' } })
  } catch (error: unknown) {
    request.signal.throwIfAborted()
    return new Response('Pending restore unavailable.', { status: failureStatus(error) })
  }
}

/** Undo the last restore, writing back the content it replaced; 404 while the Host keeps no undo. */
async function handlePendingUndo(ctx: Context, request: Request): Promise<Response> {
  const id = new URL(request.url).searchParams.get('sessionId')
  if (!id) return new Response('Invalid pending undo coordinates.', { status: 400 })
  try {
    const outcome = await ctx.workspaceChanges.undoRestore(id as SessionId, request.signal)
    if (outcome === undefined) return new Response('Pending undo unavailable.', { status: 404 })
    return Response.json(outcome, { headers: { 'cache-control': 'no-store' } })
  } catch (error: unknown) {
    request.signal.throwIfAborted()
    return new Response('Pending undo unavailable.', { status: failureStatus(error) })
  }
}

/** Mark the Session's pending changes reviewed; the next recorded turn starts the list over. */
function handlePendingAcknowledge(ctx: Context, request: Request): Response {
  const id = new URL(request.url).searchParams.get('sessionId')
  if (!id) return new Response('Invalid pending acknowledge coordinates.', { status: 400 })
  return Response.json({ acknowledged: ctx.workspaceChanges.acknowledge(id as SessionId) }, { headers: { 'cache-control': 'no-store' } })
}

async function handleChangesOpen(ctx: Context, request: Request): Promise<Response> {
  const action = new URL(request.url).searchParams.get('action') ?? 'open'
  if (action !== 'open' && action !== 'reveal' && action !== 'check') return new Response('Invalid file action.', { status: 400 })
  const coordinates = changedFileCoordinates(request)
  if (coordinates instanceof Response) return coordinates
  const { id, seq, index } = coordinates
  try {
    request.signal.throwIfAborted()
    if (action !== 'check' && !ctx.desktopFiles.hostDesktop().available) return new Response('Host desktop unavailable.', { status: 409 })
    const live = ctx.workspaceChanges.summary(id, seq)
    const changes = live ?? (action === 'check' ? (await recordedChanges(ctx, id, seq, request.signal))?.summary : undefined)
    if (changes === undefined) return new Response('Change summary unavailable.', { status: 404 })
    const workspaceRoot = changes.cwd
    const file = changes.files[index]
    if (file === undefined) return new Response('Changed file not found in this summary.', { status: 404 })
    if (!live && (!isAbsolute(workspaceRoot) || !idleInDirectory(ctx, id, workspaceRoot))) {
      return new Response('Review is read-only.', { status: 409 })
    }
    const { absolutePath: path } = await ctx.workspaceFiles.stat({ sessionId: id, workspaceRoot }, file.path, request.signal)
    const root = ctx.fs.processPath(await ctx.fs.resolve(workspaceRoot, { signal: request.signal }))
    const child = relative(root, path)
    const allowed = (): boolean => idleInDirectory(ctx, id, workspaceRoot)
    if (!isAbsolute(workspaceRoot) || !child || child === '..' || child.startsWith(`..${sep}`) || isAbsolute(child) || !allowed()) {
      return new Response('Review is read-only.', { status: 409 })
    }
    if (action === 'check') return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } })
    return await openVerified(ctx, request, path, action, allowed)
  } catch (error: unknown) {
    request.signal.throwIfAborted()
    return new Response('Changed file unavailable.', { status: failureStatus(error) })
  }
}
