/** Pure replay fold and strict decoder for durable goal changes. */

import type { MessageSource } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { GoalId } from './types.ts'
import { GOAL_CHANGE_VERSION, GOAL_NIGHT_VERSION } from './runtime.ts'
import type {
  GoalBlockReason,
  GoalNightHandoff,
  GoalNightPolicy,
  GoalNightState,
  GoalNightStopReason,
  GoalPhase,
  GoalRef,
  GoalSnapshot,
  NightRunId,
} from './types.ts'
import type {
  FoldedGoal,
  GoalChangeMeta,
  GoalClearChangeMeta,
  GoalMessageSource,
  GoalNightChangeMeta,
  GoalOperation,
  GoalSnapshotChangeMeta,
} from './domain.ts'

const SNAPSHOT_OPERATIONS: ReadonlySet<Exclude<GoalOperation, 'clear'>> = new Set([
  'create',
  'edit',
  'pause',
  'resume',
  'complete',
  'block',
])
const PHASES: ReadonlySet<GoalPhase> = new Set(['active', 'paused', 'blocked', 'complete'])
const NIGHT_SKIP_KINDS: ReadonlySet<string> = new Set(['decision', 'high-risk'])
const NIGHT_STOP_REASONS: ReadonlySet<string> = new Set(['deadline', 'round-limit', 'token-limit', 'handoff'])

/** Mutable accumulator kept private to the pure fold. */
export interface GoalFoldState {
  goal: GoalSnapshot | undefined
  roundsStarted: number
  createdAt: number | undefined
  updatedAt: number | undefined
  lastRef: GoalRef | undefined
  seenGoalIds: Set<GoalSnapshot['id']>
  night: GoalNightState | undefined
}

/**
 * Build an empty replay accumulator.
 * @returns mutable state with no current goal or prior ref.
 */
export function emptyGoalFoldState(): GoalFoldState {
  return {
    goal: undefined,
    roundsStarted: 0,
    createdAt: undefined,
    updatedAt: undefined,
    lastRef: undefined,
    seenGoalIds: new Set(),
    night: undefined,
  }
}

/** Whether a value is a JSON record rather than an array. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Require one positive safe integer. */
function positiveInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`goal change ${field} must be a positive safe integer`)
  }
  return value
}

/** Require one non-negative safe integer. */
function nonNegativeInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`goal change ${field} must be a non-negative safe integer`)
  }
  return value
}

/** Decode one canonical blocker explanation. */
function decodeBlockReason(value: unknown): GoalBlockReason {
  if (!isRecord(value) || Object.keys(value).sort().join(',') !== 'code,message') {
    throw new Error('goal change goal.blockedReason must have exactly code and message fields')
  }
  if (typeof value['code'] !== 'string' || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value['code'])) {
    throw new Error('goal change goal.blockedReason.code must be lower-kebab-case')
  }
  if (typeof value['message'] !== 'string' || value['message'].trim().length === 0
    || value['message'] !== value['message'].trim()) {
    throw new Error('goal change goal.blockedReason.message must be non-empty and normalized')
  }
  return { code: value['code'], message: value['message'] }
}

/** Decode and validate one snapshot. */
function decodeSnapshot(value: unknown): GoalSnapshot {
  if (!isRecord(value)) throw new Error('goal change goal must be a record')
  if (typeof value['id'] !== 'string' || value['id'].length === 0) {
    throw new Error('goal change goal.id must be a non-empty string')
  }
  if (typeof value['objective'] !== 'string' || value['objective'].trim().length === 0
    || value['objective'] !== value['objective'].trim()) {
    throw new Error('goal change goal.objective must be non-empty and normalized')
  }
  if (typeof value['phase'] !== 'string' || !PHASES.has(value['phase'] as GoalPhase)) {
    throw new Error('goal change goal.phase is invalid')
  }
  const phase = value['phase'] as GoalPhase
  const expectedKeys = phase === 'blocked'
    ? 'blockedReason,id,maxGoalRounds,objective,phase,revision'
    : 'id,maxGoalRounds,objective,phase,revision'
  if (Object.keys(value).sort().join(',') !== expectedKeys) {
    throw new Error(`goal change goal for phase ${phase} must have exactly ${expectedKeys} fields`)
  }
  return {
    id: brandString<GoalId>(value['id']),
    revision: positiveInteger(value['revision'], 'goal.revision'),
    objective: value['objective'],
    phase,
    maxGoalRounds: positiveInteger(value['maxGoalRounds'], 'goal.maxGoalRounds'),
    ...phase === 'blocked' ? { blockedReason: decodeBlockReason(value['blockedReason']) } : {},
  }
}

/** Decode and validate one ref. */
function decodeRef(value: unknown, label = 'goal clear tombstone'): GoalRef {
  if (!isRecord(value) || Object.keys(value).sort().join(',') !== 'id,revision') {
    throw new Error(`${label} must have exactly id and revision fields`)
  }
  if (typeof value['id'] !== 'string' || value['id'].length === 0) {
    throw new Error(`${label} id must be a non-empty string`)
  }
  return { id: brandString<GoalId>(value['id']), revision: positiveInteger(value['revision'], 'cleared.revision') }
}

/** Require one non-empty string already normalized by its writer. */
function normalizedText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value !== value.trim()) {
    throw new Error(`goal night ${field} must be a non-empty normalized string`)
  }
  return value
}

/** Decode one list of non-empty normalized strings, allowing an empty list. */
function normalizedTextList(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) throw new Error(`goal night ${field} must be an array of strings`)
  return value.map((item: unknown, index) => normalizedText(item, `${field}[${index}]`))
}

/** Decode one night policy with exactly its declared keys. */
function decodeNightPolicy(value: unknown): GoalNightPolicy {
  if (!isRecord(value)) throw new Error('goal night policy must be a record')
  const keys = Object.keys(value).sort().join(',')
  if (keys !== 'deadlineAt,wrapUpReserveMs' && keys !== 'deadlineAt,maxTokens,wrapUpReserveMs') {
    throw new Error('goal night policy must have exactly deadlineAt, wrapUpReserveMs, and optional maxTokens')
  }
  return {
    deadlineAt: positiveInteger(value['deadlineAt'], 'night.policy.deadlineAt'),
    wrapUpReserveMs: positiveInteger(value['wrapUpReserveMs'], 'night.policy.wrapUpReserveMs'),
    ...value['maxTokens'] === undefined
      ? {}
      : { maxTokens: positiveInteger(value['maxTokens'], 'night.policy.maxTokens') },
  }
}

/** Decode one skip payload. */
function decodeNightSkip(value: unknown): { kind: 'decision' | 'high-risk'; subject: string; reason: string } {
  if (!isRecord(value) || Object.keys(value).sort().join(',') !== 'kind,reason,subject') {
    throw new Error('goal night skip must have exactly kind, subject, and reason fields')
  }
  if (typeof value['kind'] !== 'string' || !NIGHT_SKIP_KINDS.has(value['kind'])) {
    throw new Error('goal night skip kind is invalid')
  }
  return {
    kind: value['kind'] as 'decision' | 'high-risk',
    subject: normalizedText(value['subject'], 'skip.subject'),
    reason: normalizedText(value['reason'], 'skip.reason'),
  }
}

/** Decode one complete handoff record including its resume position. */
function decodeNightHandoff(value: unknown): GoalNightHandoff {
  if (!isRecord(value)
    || Object.keys(value).sort().join(',') !== 'completed,resumePosition,risks,unfinished') {
    throw new Error('goal night handoff must have exactly completed, unfinished, risks, and resumePosition fields')
  }
  return {
    completed: normalizedTextList(value['completed'], 'handoff.completed'),
    unfinished: normalizedTextList(value['unfinished'], 'handoff.unfinished'),
    risks: normalizedTextList(value['risks'], 'handoff.risks'),
    resumePosition: normalizedText(value['resumePosition'], 'handoff.resumePosition'),
  }
}

/**
 * Decode a value that declares itself as a night-mode record. Unrelated values
 * return `undefined`; malformed records fail replay loudly.
 * @param value - candidate source change.
 * @returns validated night record or `undefined` for another value kind.
 */
export function decodeGoalNightChange(value: unknown): GoalNightChangeMeta | undefined {
  if (!isRecord(value) || value['kind'] !== 'goal/night') return undefined
  if (value['version'] !== GOAL_NIGHT_VERSION) {
    throw new Error(`unsupported goal night change version ${String(value['version'])}`)
  }
  const nightId = value['nightId']
  if (typeof nightId !== 'string' || nightId.length === 0) {
    throw new Error('goal night nightId must be a non-empty string')
  }
  const goal = decodeRef(value['goal'], 'goal night goal')
  switch (value['operation']) {
    case 'declare': {
      const allowed = ['declaredAt', 'goal', 'kind', 'nightId', 'operation', 'policy', 'version']
      if (Object.keys(value).sort().join(',') !== allowed.sort().join(',')) {
        throw new Error(`goal night declare must have exactly ${allowed.sort().join(',')} fields`)
      }
      return {
        kind: 'goal/night',
        version: GOAL_NIGHT_VERSION,
        operation: 'declare',
        nightId: brandString<NightRunId>(nightId),
        goal,
        policy: decodeNightPolicy(value['policy']),
        declaredAt: nonNegativeInteger(value['declaredAt'], 'declaredAt'),
      } satisfies GoalNightChangeMeta
    }
    case 'skip': {
      const allowed = ['at', 'goal', 'kind', 'nightId', 'operation', 'skip', 'version']
      if (Object.keys(value).sort().join(',') !== allowed.sort().join(',')) {
        throw new Error(`goal night skip must have exactly ${allowed.sort().join(',')} fields`)
      }
      return {
        kind: 'goal/night',
        version: GOAL_NIGHT_VERSION,
        operation: 'skip',
        nightId: brandString<NightRunId>(nightId),
        goal,
        skip: decodeNightSkip(value['skip']),
        at: nonNegativeInteger(value['at'], 'at'),
      } satisfies GoalNightChangeMeta
    }
    case 'handoff': {
      const allowed = ['at', 'goal', 'handoff', 'kind', 'nightId', 'operation', 'reason', 'roundsStarted', 'tokensUsed', 'version']
      if (Object.keys(value).sort().join(',') !== allowed.sort().join(',')) {
        throw new Error(`goal night handoff must have exactly ${allowed.sort().join(',')} fields`)
      }
      if (typeof value['reason'] !== 'string' || !NIGHT_STOP_REASONS.has(value['reason'])) {
        throw new Error('goal night handoff reason is invalid')
      }
      return {
        kind: 'goal/night',
        version: GOAL_NIGHT_VERSION,
        operation: 'handoff',
        nightId: brandString<NightRunId>(nightId),
        goal,
        reason: value['reason'] as GoalNightStopReason,
        handoff: decodeNightHandoff(value['handoff']),
        roundsStarted: nonNegativeInteger(value['roundsStarted'], 'roundsStarted'),
        tokensUsed: nonNegativeInteger(value['tokensUsed'], 'tokensUsed'),
        at: nonNegativeInteger(value['at'], 'at'),
      } satisfies GoalNightChangeMeta
    }
    default:
      throw new Error('goal night operation is invalid')
  }
}

/**
 * Decode a value that declares itself as a goal change. Unrelated values
 * return `undefined`; malformed goal changes fail replay loudly.
 * @param value - candidate source change.
 * @returns validated goal change or `undefined` for another value kind.
 */
export function decodeGoalChange(value: unknown): GoalChangeMeta | undefined {
  if (!isRecord(value) || value['kind'] !== 'goal/change') return undefined
  if (value['version'] !== GOAL_CHANGE_VERSION) {
    throw new Error(`unsupported goal change version ${String(value['version'])}`)
  }
  if (value['operation'] === 'clear') {
    const allowed = ['cleared', 'clearedAt', 'kind', 'operation', 'version']
    if (Object.keys(value).sort().join(',') !== allowed.sort().join(',')) {
      throw new Error(`goal clear change must have exactly ${allowed.sort().join(',')} fields`)
    }
    return {
      kind: 'goal/change',
      version: GOAL_CHANGE_VERSION,
      operation: 'clear',
      cleared: decodeRef(value['cleared']),
      clearedAt: nonNegativeInteger(value['clearedAt'], 'clearedAt'),
    } satisfies GoalClearChangeMeta
  }
  if (typeof value['operation'] !== 'string'
    || !SNAPSHOT_OPERATIONS.has(value['operation'] as Exclude<GoalOperation, 'clear'>)) {
    throw new Error('goal change operation is invalid')
  }
  const allowed = ['createdAt', 'goal', 'kind', 'operation', 'roundsStarted', 'updatedAt', 'version']
  if (Object.keys(value).sort().join(',') !== allowed.sort().join(',')) {
    throw new Error(`goal snapshot change must have exactly ${allowed.sort().join(',')} fields`)
  }
  const createdAt = nonNegativeInteger(value['createdAt'], 'createdAt')
  const updatedAt = nonNegativeInteger(value['updatedAt'], 'updatedAt')
  if (updatedAt < createdAt) throw new Error('goal change updatedAt cannot precede createdAt')
  return {
    kind: 'goal/change',
    version: GOAL_CHANGE_VERSION,
    operation: value['operation'] as Exclude<GoalOperation, 'clear'>,
    goal: decodeSnapshot(value['goal']),
    roundsStarted: nonNegativeInteger(value['roundsStarted'], 'roundsStarted'),
    createdAt,
    updatedAt,
  } satisfies GoalSnapshotChangeMeta
}

/** Narrow model attribution to a valid goal source. */
function goalSource(source: MessageSource): GoalMessageSource | undefined {
  if (source.kind !== 'goal') return undefined
  if (typeof source.goalId !== 'string' || source.goalId.length === 0
    || !Number.isSafeInteger(source.revision) || source.revision < 1
    || !Number.isSafeInteger(source.round) || source.round < 1) {
    throw new Error('goal message source is invalid')
  }
  return source
}

/** Require two snapshots to retain fields that only `edit` may replace. */
function requireSameDefinition(current: GoalSnapshot, next: GoalSnapshot, operation: GoalOperation): void {
  if (next.objective !== current.objective || next.maxGoalRounds !== current.maxGoalRounds) {
    throw new Error(`goal ${operation} cannot change objective or maxGoalRounds`)
  }
}

/** Require one exact next revision of the current goal. */
function requireNextRevision(current: GoalSnapshot, next: GoalRef, operation: GoalOperation): void {
  if (next.id !== current.id || next.revision !== current.revision + 1) {
    throw new Error(`goal ${operation} must advance the current goal by one revision`)
  }
}

/** Validate one non-create snapshot operation against the preceding projection. */
function validateSnapshotTransition(
  state: GoalFoldState,
  change: GoalSnapshotChangeMeta,
  current: GoalSnapshot,
): void {
  const next = change.goal
  requireNextRevision(current, next, change.operation)
  /* v8 ignore next -- a current goal established by this fold always has an updatedAt */
  if (state.updatedAt === undefined) throw new Error('current goal fold lacks updatedAt')
  if (change.createdAt !== state.createdAt
    || change.updatedAt < state.updatedAt
    || change.roundsStarted !== state.roundsStarted) {
    throw new Error(`goal ${change.operation} does not preserve the current counters and timestamps`)
  }
  switch (change.operation) {
    case 'edit':
      if (next.phase !== current.phase
        || JSON.stringify(next.blockedReason) !== JSON.stringify(current.blockedReason)) {
        throw new Error('goal edit cannot change phase or blocked reason')
      }
      break
    case 'pause':
      requireSameDefinition(current, next, change.operation)
      if (current.phase !== 'active' || next.phase !== 'paused') throw new Error('goal pause has an invalid phase transition')
      break
    case 'resume': {
      requireSameDefinition(current, next, change.operation)
      const resumable: ReadonlySet<GoalPhase> = new Set([
        'active',
        'paused',
        'blocked',
      ])
      if (!resumable.has(current.phase) || next.phase !== 'active' || state.roundsStarted >= next.maxGoalRounds) {
        throw new Error('goal resume has an invalid phase transition or exhausted round budget')
      }
      break
    }
    case 'complete':
      requireSameDefinition(current, next, change.operation)
      if (current.phase === 'complete' || next.phase !== 'complete') throw new Error('goal complete has an invalid phase transition')
      break
    case 'block':
      requireSameDefinition(current, next, change.operation)
      if (current.phase !== 'active' || next.phase !== 'blocked') throw new Error('goal block has an invalid phase transition')
      break
    /* v8 ignore start -- the caller excludes create and GoalOperation is closed; these arms retain fail-loud exhaustiveness */
    case 'create':
      throw new Error('goal create cannot be validated as a current-goal transition')
    default:
      change.operation satisfies never
      throw new Error('unknown goal snapshot operation')
    /* v8 ignore stop */
  }
}

/** Require the declared night run for the exact current goal revision. */
function requireNight(state: GoalFoldState, nightId: NightRunId, current: GoalSnapshot): GoalNightState {
  const night = state.night
  if (night === undefined || night.goalId !== current.id) {
    throw new Error('goal night record requires a declared night run for the current goal')
  }
  if (night.nightId !== nightId) {
    throw new Error('goal night record nightId does not match the current night run')
  }
  return night
}

/** Validate and apply one decoded night-mode record to the current goal. */
function applyGoalNightChange(state: GoalFoldState, change: GoalNightChangeMeta): void {
  const current = state.goal
  if (current === undefined) throw new Error(`goal night ${change.operation} requires a current goal`)
  if (change.goal.id !== current.id || change.goal.revision !== current.revision) {
    throw new Error(`goal night ${change.operation} must reference the current goal revision`)
  }
  switch (change.operation) {
    case 'declare': {
      if (current.phase !== 'active') throw new Error('goal night declare requires an active goal')
      /* v8 ignore next -- a current goal established by this fold always has an updatedAt */
      if (state.updatedAt === undefined) throw new Error('current goal fold lacks updatedAt')
      if (change.declaredAt < state.updatedAt) {
        throw new Error('goal night declare cannot precede the current goal update')
      }
      state.night = {
        nightId: change.nightId,
        goalId: current.id,
        policy: change.policy,
        declaredAt: change.declaredAt,
        skips: [],
        tokensUsed: 0,
        lastAt: change.declaredAt,
      }
      return
    }
    case 'skip': {
      const night = requireNight(state, change.nightId, current)
      if (current.phase !== 'active') throw new Error('goal night skip requires an active goal')
      if (night.handoff !== undefined) throw new Error('goal night skip cannot follow the run handoff')
      if (change.at < night.lastAt) throw new Error('goal night skip timestamp cannot precede the previous night record')
      state.night = {
        ...night,
        skips: [...night.skips, { at: change.at, kind: change.skip.kind, subject: change.skip.subject, reason: change.skip.reason }],
        lastAt: change.at,
      }
      return
    }
    case 'handoff': {
      const night = requireNight(state, change.nightId, current)
      if (current.phase !== 'active') throw new Error('goal night handoff requires an active goal')
      if (night.handoff !== undefined) throw new Error('goal night handoff already exists for this run')
      if (change.at < night.lastAt) throw new Error('goal night handoff timestamp cannot precede the previous night record')
      if (change.roundsStarted !== state.roundsStarted) {
        throw new Error('goal night handoff roundsStarted must match the current goal rounds')
      }
      if (change.tokensUsed !== night.tokensUsed) {
        throw new Error('goal night handoff tokensUsed must match the current night usage')
      }
      state.night = {
        ...night,
        handoff: {
          completed: [...change.handoff.completed],
          unfinished: [...change.handoff.unfinished],
          risks: [...change.handoff.risks],
          resumePosition: change.handoff.resumePosition,
          reason: change.reason,
          roundsStarted: change.roundsStarted,
          tokensUsed: change.tokensUsed,
          at: change.at,
          goalRevision: current.revision,
        },
        lastAt: change.at,
      }
      return
    }
    /* v8 ignore start -- GoalNightOperation is closed and every member is handled above */
    default:
      change satisfies never
      throw new Error('unknown goal night operation')
    /* v8 ignore stop */
  }
}

/** Sum disjoint provider-reported usage buckets. */
function usageTokens(usage: NonNullable<SessionEvent<'assistant/message'>['data']['usage']>): number {
  return usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) + usage.outputTokens
}

/**
 * Return the revision identity carried by a snapshot or tombstone.
 * @param change - decoded goal mutation.
 * @returns stable identity used to reconcile a deferred change with its log event.
 */
export function goalChangeRef(change: GoalChangeMeta): GoalRef {
  return change.operation === 'clear'
    ? change.cleared
    : { id: change.goal.id, revision: change.goal.revision }
}

/**
 * Validate and apply one decoded change to a mutable accumulator.
 * @param state - preceding durable goal projection.
 * @param change - decoded full snapshot or clear tombstone.
 */
export function applyGoalChange(state: GoalFoldState, change: GoalChangeMeta): void {
  const ref = goalChangeRef(change)
  if (change.operation === 'clear') {
    const current = state.goal
    if (current === undefined) throw new Error('goal clear requires a current goal')
    requireNextRevision(current, change.cleared, change.operation)
    /* v8 ignore next -- a current goal established by this fold always has an updatedAt */
    if (state.updatedAt === undefined) throw new Error('current goal fold lacks updatedAt')
    if (change.clearedAt < state.updatedAt) {
      throw new Error('goal clear timestamp cannot precede the current goal update')
    }
    state.goal = undefined
    state.roundsStarted = 0
    state.createdAt = undefined
    state.updatedAt = undefined
    state.lastRef = ref
    state.night = undefined
    return
  }
  if (change.operation === 'create') {
    if (change.goal.revision !== 1 || change.goal.phase !== 'active' || change.roundsStarted !== 0
      || (state.goal !== undefined && state.goal.phase !== 'complete')
      || state.seenGoalIds.has(change.goal.id)) {
      throw new Error('goal create requires a fresh active revision-one goal with zero rounds')
    }
    state.seenGoalIds.add(change.goal.id)
    state.night = undefined
  } else {
    const current = state.goal
    if (current === undefined) throw new Error(`goal ${change.operation} requires a current goal`)
    validateSnapshotTransition(state, change, current)
  }
  state.goal = change.goal
  state.roundsStarted = change.roundsStarted
  state.createdAt = change.createdAt
  state.updatedAt = change.updatedAt
  state.lastRef = ref
}

/**
 * Apply one session event to the strict durable goal fold.
 * @param state - mutable fold accumulator.
 * @param event - next event in sequence order.
 */
export function applyGoalEvent(state: GoalFoldState, event: SessionEvent): void {
  if (event.type === 'goal/change') {
    const change = decodeGoalChange(event.data)
    /* v8 ignore next -- the event's declared payload always identifies itself as a goal change. */
    if (change === undefined) throw new Error(`goal change at session event ${event.seq} has an invalid kind`)
    applyGoalChange(state, change)
    return
  }
  if (event.type === 'goal/night') {
    const change = decodeGoalNightChange(event.data)
    /* v8 ignore next -- the event's declared payload always identifies itself as a night record. */
    if (change === undefined) throw new Error(`goal night at session event ${event.seq} has an invalid kind`)
    applyGoalNightChange(state, change)
    return
  }
  if (event.type === 'assistant/message') {
    const night = state.night
    if (night === undefined || night.handoff !== undefined || state.goal?.phase !== 'active') return
    if (event.data.usage === undefined) return
    const tokens = usageTokens(event.data.usage)
    if (tokens <= 0) return
    state.night = { ...night, tokensUsed: night.tokensUsed + tokens }
    return
  }
  if (event.type === 'user/message') {
    const source = goalSource(event.data.source)
    if (source === undefined) return
    const current = state.goal
    if (current === undefined || current.phase !== 'active' || source.goalId !== current.id
      || source.revision !== current.revision || source.round !== state.roundsStarted + 1
      || source.round > current.maxGoalRounds) {
      throw new Error(`goal round at session event ${event.seq} is not the next admitted round of the active goal`)
    }
    state.roundsStarted = source.round
  }
}

/**
 * Fold current goal state from a contiguous session event log.
 * @param events - session events in sequence order.
 * @returns a fresh durable projection; activation is deliberately absent.
 */
export function foldGoal(events: readonly SessionEvent[]): FoldedGoal {
  const state = emptyGoalFoldState()
  for (const event of events) applyGoalEvent(state, event)
  return {
    ...state.goal === undefined ? {} : { goal: { ...state.goal } },
    roundsStarted: state.roundsStarted,
    ...state.createdAt === undefined ? {} : { createdAt: state.createdAt },
    ...state.updatedAt === undefined ? {} : { updatedAt: state.updatedAt },
    ...state.lastRef === undefined ? {} : { lastRef: { ...state.lastRef } },
    ...state.night === undefined ? {} : { night: structuredClone(state.night) },
  }
}
