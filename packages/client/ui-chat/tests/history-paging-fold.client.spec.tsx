// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { useSyncExternalStore, type ComponentType, type ReactNode } from 'react'
import type { ChatSnapshot } from '@deepseek-ai/dsh-client-ui-chat/client'
import {
  ConversationNodeAssembler, inspectRequestPrompt,
  type ConversationNodeDefinition, type ConversationViewDefinition,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionLiveEventEntry } from '@deepseek-ai/dsh-api-session-controller/client'
import { SessionSeq, type SessionEvent, type SessionEventMap } from '@deepseek-ai/dsh-session/types'
import { MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ContentBlock } from '@deepseek-ai/dsh-llm/types'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { assistantDefinition } from '../src/client/conversation-nodes/assistant.ts'
import { ChatSnapshotBuilder, chatViewDefinition } from '../src/client/conversation-nodes/chat-snapshot-builder.ts'
import { commandDefinition } from '../src/client/conversation-nodes/command.ts'
import { compactionDefinition } from '../src/client/conversation-nodes/compaction.ts'
import { unknownFallbackDefinition } from '../src/client/conversation-nodes/fallback.ts'
import { nextStepInboxDefinition, nextTurnInboxDefinition } from '../src/client/conversation-nodes/inbox.ts'
import { developerMessageDefinition, messageDefinition } from '../src/client/conversation-nodes/message.ts'
import { requestPromptDefinition, systemMessageDefinition } from '../src/client/conversation-nodes/request-prompt.ts'
import { inspectSystemPrompt } from '../../ui-conversation/src/client/contract/system-prompt.ts'
import { retryDefinition } from '../src/client/conversation-nodes/retry.ts'
import { toolDefinition } from '../src/client/conversation-nodes/tool.ts'
import { turnErrorDefinition } from '../src/client/conversation-nodes/turn-error.ts'
import { turnMaxTokensDefinition } from '../src/client/conversation-nodes/turn-max-tokens.ts'
import { turnTailDefinition } from '../src/client/conversation-nodes/turn-tail.ts'
import { processEvidenceDefinition, turnProcessDefinition } from '../src/client/conversation-nodes/turn-process.ts'
import { ChatNodeSeat } from '../src/client/chat/ChatNodeSeat.tsx'
import { turnProcessAlwaysOpen, turnProcessLockedOpen } from '../src/client/contract/turn-process.ts'
import type { ChatNode } from '../src/client/contract/chat-nodes.ts'
import { useFlowHidden } from '../src/client/chat/flow-motion.ts'
import { createChatStore } from '../src/client/stores.ts'
import { presentationPolicyFor } from '../src/client/presentation-policy.ts'

const DEFINITIONS: readonly ConversationNodeDefinition[] = [
  nextStepInboxDefinition,
  nextTurnInboxDefinition,
  messageDefinition,
  developerMessageDefinition,
  systemMessageDefinition(inspectSystemPrompt),
  requestPromptDefinition(inspectRequestPrompt),
  assistantDefinition,
  turnProcessDefinition,
  processEvidenceDefinition,
  toolDefinition,
  commandDefinition,
  compactionDefinition,
  retryDefinition,
  turnErrorDefinition,
  turnMaxTokensDefinition,
  turnTailDefinition,
]

class TestEventDefinitions {
  entries(): readonly ConversationNodeDefinition[] { return DEFINITIONS }
  fallbackEntry(): ConversationNodeDefinition { return unknownFallbackDefinition }
}

class TestViewDefinitions {
  entries(): readonly ConversationViewDefinition[] { return [chatViewDefinition] }
}

function at<Type extends keyof SessionEventMap>(
  seq: number, type: Type, data: SessionEventMap[Type], extra: Record<string, unknown> = {},
): SessionLiveEventEntry {
  return { type: 'event', event: { seq: SessionSeq(seq), time: 1_700_000_000_000 + seq * 100, type, data, ...extra } as SessionEvent }
}

function humanEvent(seq: number, text: string): SessionLiveEventEntry {
  return at(seq, 'user/message', {
    id: MessageId(`u-${seq}`),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }, { surfaceOp: 'append' })
}

/** A non-human (goal / automation driven) input: no human Step-1 message, so it opens no exchange. */
function goalEvent(seq: number, text: string): SessionLiveEventEntry {
  return at(seq, 'user/message', {
    id: MessageId(`g-${seq}`),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'goal' },
  }, { surfaceOp: 'append' })
}

function assistantEvent(seq: number, turn: number, step: number, content: readonly ContentBlock[]): SessionLiveEventEntry {
  return at(seq, 'assistant/message', {
    turn,
    step,
    message: {
      id: MessageId(`a-${seq}`), role: 'assistant', content,
      source: { kind: 'model', provider: 'openai', model: 'gpt-5' },
    },
    stream: [],
  }, { surfaceOp: 'append' })
}

function toolCallEvent(seq: number, turn: number, step: number, callId: string): SessionLiveEventEntry {
  return at(seq, 'tool/call', { turn, step, callId: ToolCallId(callId), name: 'bash', arguments: '{}' })
}

function toolResultEvent(seq: number, turn: number, step: number, callId: string): SessionLiveEventEntry {
  return at(seq, 'tool/result', {
    turn,
    step,
    message: {
      id: MessageId(`tr-${seq}`), role: 'tool', toolCallId: ToolCallId(callId),
      content: [{ type: 'text', text: 'ok' }], source: { kind: 'tool', callId: ToolCallId(callId) },
    },
  }, { surfaceOp: 'append' })
}

/** An injected system prompt inside one Step, as the runtime records it. */
function injectedEvent(seq: number, turn: number, step: number): SessionLiveEventEntry {
  return at(seq, 'system/message', {
    turn,
    step,
    message: {
      id: MessageId(`s-${seq}`),
      role: 'system',
      content: [{ type: 'text', text: `injected context ${step}` }],
      source: { kind: 'system-prompt' },
    },
  })
}

/** An automation Turn that injects context in every Step and ends stopped. */
function stoppedAutomationTurn(turn: number, base: number): SessionLiveEventEntry[] {
  return [
    at(base, 'turn/start', { turn }),
    at(base + 1, 'step/start', { turn, step: 1 }),
    injectedEvent(base + 2, turn, 1),
    assistantEvent(base + 3, turn, 1, [{ type: 'tool-call', id: ToolCallId(`c${turn}`), name: 'bash', arguments: '{}' }]),
    toolCallEvent(base + 4, turn, 1, `c${turn}`),
    toolResultEvent(base + 5, turn, 1, `c${turn}`),
    at(base + 6, 'step/end', { turn, step: 1 }),
    at(base + 7, 'step/start', { turn, step: 2 }),
    injectedEvent(base + 8, turn, 2),
    assistantEvent(base + 9, turn, 2, [{ type: 'text', text: `progress ${turn}` }]),
    at(base + 10, 'step/end', { turn, step: 2 }),
    at(base + 11, 'turn/end', { turn, reason: { kind: 'aborted', reason: { kind: 'user' } } }),
  ]
}

/** The same Turn ending stopped, as a user interrupt or a failed run leaves it. */
function stoppedTurnEvents(turn: number, base: number, human = false): SessionLiveEventEntry[] {
  return [...turnEvents(turn, base, human).slice(0, -1),
    at(base + 10, 'turn/end', { turn, reason: { kind: 'interrupted' } })]
}

/** One completed OpenAI-format Turn: a tool Step followed by a final answer Step. */
function turnEvents(turn: number, base: number, human = false): SessionLiveEventEntry[] {
  return [
    at(base, 'turn/start', { turn }),
    at(base + 1, 'step/start', { turn, step: 1 }),
    human ? humanEvent(base + 2, `question ${turn}`) : goalEvent(base + 2, `goal round ${turn}`),
    assistantEvent(base + 3, turn, 1, [
      { type: 'text', text: `intermediate reply ${turn}` },
      { type: 'tool-call', id: ToolCallId(`c${turn}`), name: 'bash', arguments: '{}' },
    ]),
    toolCallEvent(base + 4, turn, 1, `c${turn}`),
    toolResultEvent(base + 5, turn, 1, `c${turn}`),
    at(base + 6, 'step/end', { turn, step: 1 }),
    at(base + 7, 'step/start', { turn, step: 2 }),
    assistantEvent(base + 8, turn, 2, [{ type: 'text', text: `answer ${turn}` }]),
    at(base + 9, 'step/end', { turn, step: 2 }),
    at(base + 10, 'turn/end', { turn, reason: { kind: 'completed' } }),
  ]
}

function keyed<Value>(read: (key: string) => { getSnapshot: () => Value; subscribe: (l: () => void) => () => void }) {
  return function useKeyed(key: string): Value {
    const source = read(key)
    return useSyncExternalStore(source.subscribe, source.getSnapshot)
  }
}

interface Row {
  readonly key: string
  readonly kind: string
  readonly turn: string
  readonly member: boolean
  readonly hidden: boolean
  readonly domHidden: boolean
}

function mountSeats(
  snapshot: ChatSnapshot,
  options: { readonly deferCollapse?: boolean } = {},
): Row[] {
  const chat = createChatStore().create()
  const policy = createSnapshotStore(presentationPolicyFor('detailed', 'next-input', 'all'))
  const useChatNode = keyed(key => snapshot.nodes.source(key))
  const useChatNodeProcess = keyed(key => snapshot.nodes.processSource(key))
  const useChatNodeBottom = keyed<boolean>(key => ({
    getSnapshot: () => snapshot.nodes.bottomSource(key).getSnapshot(),
    subscribe: listener => snapshot.nodes.bottomSource(key).subscribe(listener),
  }))
  const useGroupAction = (hidden: boolean, reveal: () => void) => useFlowHidden(hidden, reveal, undefined)
  const renderSlot = (_key: string, _owner: unknown, opts?: { fallback?: ReactNode }): ReactNode =>
    opts?.fallback ?? null
  const t = makeTranslate({ ...commonEn })
  const Seat = ChatNodeSeat as unknown as ComponentType<Record<string, unknown>>
  const view = render(
    <div>
      {snapshot.order.map(key => (
        <Seat
          key={key}
          nodeKey={key}
          nodeStore={snapshot.nodes}
          useChatNode={useChatNode}
          useChatNodeProcess={useChatNodeProcess}
          useChatNodeBottom={useChatNodeBottom}
          usePresentation={bindSnapshotSelector(policy)}
          useStore={bindSnapshotSelector(chat)}
          actions={chat.actions}
          renderSlot={renderSlot}
          t={t}
          deferCollapse={options.deferCollapse === true}
          latestTurn={Math.max(...snapshot.order.map((key) => {
            const location = snapshot.nodes.get(key)?.location
            return location?.kind === 'turn' || location?.kind === 'step' ? location.turn.turn : 0
          }))}
          useGroupAction={useGroupAction}
          openFile={() => {}}
          forkAt={() => {}}
          inspectCall={undefined}
          loadImage={() => Promise.reject(new Error('unused'))}
        />
      ))}
    </div>,
  )
  const rows = [...view.container.querySelectorAll<HTMLElement>('[data-chat-node-key]')].map(row => ({
    key: row.dataset.chatNodeKey ?? '',
    kind: row.dataset.chatFlowKind ?? '',
    turn: row.dataset.chatTurn ?? '',
    member: row.dataset.turnProcessMember === 'true',
    hidden: row.dataset.turnProcessHidden === 'true',
    domHidden: row.hasAttribute('hidden') || row.querySelector('[hidden]') !== null,
  }))
  cleanup()
  return rows
}

function buildSnapshot(assembler: ConversationNodeAssembler, builder: ChatSnapshotBuilder): ChatSnapshot {
  const source = assembler.snapshot('chat') as ChatSnapshot | undefined
  if (source === undefined) throw new Error('missing chat snapshot')
  const snapshot = builder.replace({ nodes: source.nodes.values(), timeline: source.timeline })
  builder.publish()
  return snapshot
}

/** The Turn control Node that owns one Turn's process. */
function processControlNode(snapshot: ChatSnapshot, turn: number): ChatNode<'turn-process'> | undefined {
  return snapshot.nodes.values().find(
    (node): node is ChatNode<'turn-process'> =>
      node.kind === 'turn-process' && (node as ChatNode<'turn-process'>).data.turn === turn,
  )
}

function keysOfTurn(snapshot: ChatSnapshot, turn: number): string[] {
  return snapshot.order.filter((key) => {
    const location = snapshot.nodes.get(key)?.location as { turn?: { turn?: number } } | undefined
    return location?.turn?.turn === turn
  })
}

function bottomsOf(snapshot: ChatSnapshot): Map<string, boolean> {
  const bottoms = new Map<string, boolean>()
  for (const key of snapshot.order) {
    const node = snapshot.nodes.get(key)
    if (node === undefined) continue
    bottoms.set(key, snapshot.nodes.bottomSource(key).getSnapshot())
  }
  return bottoms
}

describe('history paging fold', () => {
  it('does not treat an older history page as the latest exchange when no human input opens one', () => {
    const assembler = new ConversationNodeAssembler(new TestEventDefinitions(), new TestViewDefinitions())
    assembler.replaceWindow(turnEvents(2, 20), true)
    assembler.activateTarget('chat')
    const builder = new ChatSnapshotBuilder()
    mountSeats(buildSnapshot(assembler, builder))

    assembler.prepend(turnEvents(1, 1), false)
    assembler.flush()
    const snapshot = buildSnapshot(assembler, builder)
    const bottoms = bottomsOf(snapshot)
    mountSeats(snapshot, { deferCollapse: true })
    const olderPageKeys = keysOfTurn(snapshot, 1)

    // Only the newest exchange may count as the latest one. A loaded window whose
    // opening input is absent must not make every loaded Turn the latest exchange:
    // `bottom` then falls back to a default-open fold instead of the fold decision.
    expect(olderPageKeys.filter(key => bottoms.get(key) === true)).toEqual([])
  })

  it('control: a human Step-1 input keeps the older page folded', () => {
    const assembler = new ConversationNodeAssembler(new TestEventDefinitions(), new TestViewDefinitions())
    assembler.replaceWindow(turnEvents(2, 20, true), true)
    assembler.activateTarget('chat')
    const builder = new ChatSnapshotBuilder()
    mountSeats(buildSnapshot(assembler, builder))

    assembler.prepend(turnEvents(1, 1, true), false)
    assembler.flush()
    const snapshot = buildSnapshot(assembler, builder)
    const bottoms = bottomsOf(snapshot)
    const rows = mountSeats(snapshot, { deferCollapse: true })
    const processRows = rows.filter(row => row.turn === '1' && row.kind === 'tool-call')
    expect(keysOfTurn(snapshot, 1).some(key => bottoms.get(key) === true)).toBe(false)
    expect(processRows.length).toBeGreaterThan(0)
    expect(processRows.every(row => row.hidden && row.domHidden)).toBe(true)
  })

  it('folds a stopped Turn once it is history, leaving its process unfoldable only while current', () => {
    const assembler = new ConversationNodeAssembler(new TestEventDefinitions(), new TestViewDefinitions())
    assembler.replaceWindow(turnEvents(2, 20, true), true)
    assembler.activateTarget('chat')
    const builder = new ChatSnapshotBuilder()
    mountSeats(buildSnapshot(assembler, builder))

    assembler.prepend(stoppedTurnEvents(1, 1, true), false)
    assembler.flush()
    const snapshot = buildSnapshot(assembler, builder)
    const rows = mountSeats(snapshot, { deferCollapse: true })
    const processRows = rows.filter(row => row.turn === '1' && row.kind === 'tool-call')
    const stopped = processControlNode(snapshot, 1)

    // A stopped Turn stays open only while it is the latest exchange. Once it is history it folds
    // like any completed Turn, and its control stays clickable so the reader can open it again.
    expect(processRows.length).toBeGreaterThan(0)
    expect(processRows.every(row => row.member && row.hidden && row.domHidden)).toBe(true)
    expect(turnProcessLockedOpen(stopped)).toBe(false)
    expect(turnProcessAlwaysOpen(stopped)).toBe(true)
  })

  it('folds a stopped automation Turn that injects context in every Step once it is history', () => {
    const assembler = new ConversationNodeAssembler(new TestEventDefinitions(), new TestViewDefinitions())
    assembler.replaceWindow(turnEvents(2, 20, true), true)
    assembler.activateTarget('chat')
    const builder = new ChatSnapshotBuilder()
    mountSeats(buildSnapshot(assembler, builder))

    assembler.prepend(stoppedAutomationTurn(1, 1), false)
    assembler.flush()
    const snapshot = buildSnapshot(assembler, builder)
    const rows = mountSeats(snapshot, { deferCollapse: true })
    const processRows = rows.filter(row => row.turn === '1' && row.kind === 'tool-call')
    const injected = rows.filter(row => row.turn === '1' && row.kind !== 'turn-process')

    expect(processRows.length).toBeGreaterThan(0)
    expect(processRows.every(row => row.member && row.hidden && row.domHidden)).toBe(true)
    expect(turnProcessLockedOpen(processControlNode(snapshot, 1))).toBe(false)
    expect(injected.length).toBeGreaterThan(0)
  })

  it('keeps the latest stopped Turn open', () => {
    const assembler = new ConversationNodeAssembler(new TestEventDefinitions(), new TestViewDefinitions())
    assembler.replaceWindow(stoppedTurnEvents(1, 1, true), true)
    assembler.activateTarget('chat')
    const builder = new ChatSnapshotBuilder()
    const snapshot = buildSnapshot(assembler, builder)
    const rows = mountSeats(snapshot, { deferCollapse: true })
    const processRows = rows.filter(row => row.turn === '1' && row.kind === 'tool-call')

    expect(processRows.length).toBeGreaterThan(0)
    expect(processRows.every(row => row.member && !row.domHidden)).toBe(true)
    expect(turnProcessAlwaysOpen(processControlNode(snapshot, 1))).toBe(true)
  })

  it('keeps a completed Turn process folded when an older page commits under deferred collapse', () => {
    const assembler = new ConversationNodeAssembler(new TestEventDefinitions(), new TestViewDefinitions())
    assembler.replaceWindow(turnEvents(2, 20), true)
    assembler.activateTarget('chat')
    const builder = new ChatSnapshotBuilder()
    mountSeats(buildSnapshot(assembler, builder))

    assembler.prepend(turnEvents(1, 1), false)
    assembler.flush()
    const snapshot = buildSnapshot(assembler, builder)
    const rows = mountSeats(snapshot, { deferCollapse: true })
    const processRows = rows.filter(row => row.turn === '1' && row.kind === 'tool-call')

    expect(processRows.length).toBeGreaterThan(0)
    expect(processRows.every(row => row.member && row.hidden && row.domHidden)).toBe(true)
  })
})
