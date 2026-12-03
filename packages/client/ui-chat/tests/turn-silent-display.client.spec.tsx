// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { contextMenuHook, allowAllAccess, bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionProviderComponent } from '@deepseek-ai/dsh-client-ui-slots'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionEventLikeEntry, SessionLiveEventEntry } from '@deepseek-ai/dsh-api-session-controller/client'
import {
  ConversationNodeAssembler,
  type ConversationNodeDefinition,
  type ConversationViewDefinition,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { SessionSeq, type SessionEvent, type SessionEventMap, type SessionId } from '@deepseek-ai/dsh-session/types'
import { MessageId, ToolCallId, type MessageSource, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock } from '@deepseek-ai/dsh-llm/types'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { inspectSystemPrompt } from '../../ui-conversation/src/client/contract/system-prompt.ts'
import { assistantDefinition } from '../src/client/conversation-nodes/assistant.ts'
import { chatViewDefinition } from '../src/client/conversation-nodes/chat-snapshot-builder.ts'
import { commandDefinition } from '../src/client/conversation-nodes/command.ts'
import { compactionDefinition } from '../src/client/conversation-nodes/compaction.ts'
import { unknownFallbackDefinition } from '../src/client/conversation-nodes/fallback.ts'
import { nextStepInboxDefinition, nextTurnInboxDefinition } from '../src/client/conversation-nodes/inbox.ts'
import { developerMessageDefinition, messageDefinition } from '../src/client/conversation-nodes/message.ts'
import { systemMessageDefinition } from '../src/client/conversation-nodes/request-prompt.ts'
import { retryDefinition } from '../src/client/conversation-nodes/retry.ts'
import { toolDefinition } from '../src/client/conversation-nodes/tool.ts'
import { turnErrorDefinition } from '../src/client/conversation-nodes/turn-error.ts'
import { turnMaxTokensDefinition } from '../src/client/conversation-nodes/turn-max-tokens.ts'
import { turnTailDefinition } from '../src/client/conversation-nodes/turn-tail.ts'
import { processEvidenceDefinition, turnProcessDefinition } from '../src/client/conversation-nodes/turn-process.ts'
import { createChatStore } from '../src/client/stores.ts'
import { derivePresentationPolicy, type CollapseTiming, type FoldedReplies } from '../src/client/presentation-policy.ts'
import type { TranscriptViewMode } from '../src/chat-settings.ts'
import { en } from '../src/client/locale.ts'
import { ChatNodeSeat } from '../src/client/chat/ChatNodeSeat.tsx'
import { TurnProcessNodeView } from '../src/client/chat/TurnProcessNodeView.tsx'
import { AssistantNodeView } from '../src/client/chat/AssistantNodeView.tsx'
import { useSearchableHidden } from '../src/client/chat/searchable-hidden.ts'
import { CHAT_NODE_INJECT } from '../src/client/apply.ts'
import type { ChatNode, ChatSnapshot } from '@deepseek-ai/dsh-client-ui-chat/client'
import type {
  ChatFlowSlotProps, ChatNodeHookContext, ChatNodeOwnerProps, ChatNodeViewProps,
} from '../src/client/contract/slots.ts'
import { renderReasoningSlot, unusedImageLoader } from './reasoning-component-fixture.tsx'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'turn-guard': { kind: 'turn-guard'; round: number }
    goal: { kind: 'goal' }
    'subagent-settled': { kind: 'subagent-settled'; stopReason: string }
  }
}

const DEFINITIONS: readonly ConversationNodeDefinition[] = [
  nextStepInboxDefinition,
  nextTurnInboxDefinition,
  messageDefinition,
  developerMessageDefinition,
  systemMessageDefinition(inspectSystemPrompt),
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
  seq: number,
  type: Type,
  data: SessionEventMap[Type],
  extra: Record<string, unknown> = {},
): SessionLiveEventEntry {
  return {
    type: 'event',
    event: { seq: SessionSeq(seq), time: 1_700_000_000_000 + seq * 100, type, data, ...extra } as SessionEvent,
  }
}

function userEvent(seq: number, text: string, source: MessageSource = { kind: 'user' }): SessionLiveEventEntry {
  return at(seq, 'user/message', {
    id: MessageId(`u-${seq}`), role: 'user', content: [{ type: 'text', text }], source,
  }, { surfaceOp: 'append' })
}

function assistantEvent(
  seq: number,
  turn: number,
  step: number,
  content: readonly ContentBlock[],
  source: SessionEventMap['assistant/message']['message']['source'] = { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
): SessionLiveEventEntry {
  return at(seq, 'assistant/message', {
    turn,
    step,
    message: { id: MessageId(`a-${seq}`), role: 'assistant', content, source },
    stream: [],
  }, { surfaceOp: 'append' })
}

function toolCallEvent(seq: number, turn: number, step: number, callId: string, name: string): SessionLiveEventEntry {
  return at(seq, 'tool/call', { turn, step, callId: ToolCallId(callId), name, arguments: '{}' })
}

function toolResultEvent(seq: number, turn: number, step: number, callId: string): SessionLiveEventEntry {
  return at(seq, 'tool/result', {
    turn,
    step,
    message: {
      id: MessageId(`tr-${seq}`),
      role: 'tool',
      toolCallId: ToolCallId(callId),
      content: [{ type: 'text', text: 'ok' }],
      source: { kind: 'tool', callId: ToolCallId(callId) },
    },
  }, { surfaceOp: 'append' })
}

const imageBlock = {
  type: 'image',
  attachment: { id: 'image-1', mime: 'image/png', name: 'shot.png' },
} as unknown as ContentBlock

function renderSeats(entries: readonly SessionEventLikeEntry[], options: { foldedReplies?: FoldedReplies } = {}) {
  const assembler = new ConversationNodeAssembler(new TestEventDefinitions(), new TestViewDefinitions())
  assembler.replaceWindow(entries, false)
  assembler.activateTarget('chat')
  let snap = assembler.snapshot('chat') as ChatSnapshot
  const chatStore = createChatStore().create()
  const mode = createSnapshotStore<TranscriptViewMode>('detailed')
  const timing = createSnapshotStore<CollapseTiming>('completion')
  const replies = createSnapshotStore<FoldedReplies>(options.foldedReplies ?? 'all')
  const presentation = derivePresentationPolicy(mode, timing, replies)
  const usePresentation = bindSnapshotSelector(presentation)
  const useStore = bindSnapshotSelector(chatStore)
  const t = makeTranslate(en, commonEn)
  const { getTriggerProps } = contextMenuHook()()
  const useGroupAction = useSearchableHidden
  const SessionProvider: SessionProviderComponent = ({ children }) => <>{children}</>
  const standard = {
    ...allowAllAccess,
    useChat: (() => undefined) as never,
    useSession: (() => undefined) as never,
    sessionId: 's1' as SessionId,
    useProjection: (() => undefined) as never,
    useConversation: (() => undefined) as never,
    useInput: (() => undefined) as never,
    inputActions: {} as never,
    useTrajectory: (() => undefined) as never,
    useSessions: (() => undefined) as never,
    useSessionRetainInfo: () => undefined,
    useWorkspaces: (() => undefined) as never,
    useContextMenu: contextMenuHook(),
    useResource: (() => ({ status: 'none' as const, value: undefined, failure: undefined })) as never,
    usePanelInfo: ((selector: (value: unknown) => unknown) => selector({ activePanelId: null })) as never,
    useSessionStatus: (() => undefined) as never,
    SessionProvider,
  }
  const renderFactorySlot: ChatNodeViewProps['renderFactorySlot'] = (name) => {
    throw new Error(`Unexpected Chat Factory: ${name}`)
  }
  const renderSlot: ChatFlowSlotProps['renderSlot'] = (slotName, owner, opts) => {
    if (slotName !== 'conversation.chat.node') return null
    const typed = owner as unknown as ChatNodeOwnerProps & { readonly node: ChatNode }
    const hookContext = opts?.hookContext as ChatNodeHookContext
    if (typed.node.kind === 'turn-process') {
      return (
        <TurnProcessNodeView
          {...standard}
          node={typed.node}
          turnProcess={typed.turnProcess}
          openFile={vi.fn()}
          inspectCall={vi.fn()}
          forkAt={vi.fn()}
          loadImage={unusedImageLoader}
          renderFactorySlot={renderFactorySlot}
          useTurnData={CHAT_NODE_INJECT.hooks.turnData(standard, hookContext)}
          useDisclosure={CHAT_NODE_INJECT.hooks.disclosure(standard, hookContext)}
          useGroupAction={useGroupAction}
          t={t}
        />
      )
    }
    if (typed.node.kind === 'assistant-step') {
      return (
        <AssistantNodeView
          {...standard}
          node={typed.node}
          {...(typed.groupPart === undefined ? {} : { groupPart: typed.groupPart })}
          turnProcess={typed.turnProcess}
          openFile={vi.fn()}
          inspectCall={vi.fn()}
          forkAt={vi.fn()}
          loadImage={unusedImageLoader}
          renderFactorySlot={renderFactorySlot}
          fileMentions={() => ({ resolve: () => undefined })}
          resolveFilePath={p => p}
          useDisclosure={CHAT_NODE_INJECT.hooks.disclosure(standard, hookContext)}
          useGroupAction={useGroupAction}
          useTurnData={CHAT_NODE_INJECT.hooks.turnData(standard, hookContext)}
          usePresentation={usePresentation}
          renderSlot={(name, subOwner, subOpts) =>
            name === 'conversation.chat.message.images'
              ? null
              : renderReasoningSlot(name, subOwner, subOpts)}
          t={t}
          sessionId={'s1' as SessionId}
          useContextMenu={() => ({ getTriggerProps })}
        />
      )
    }
    if (typed.node.kind === 'tool-call') {
      return <div data-testid={`tool-${typed.node.data.root.name}`}>{typed.node.data.root.name}</div>
    }
    if (typed.node.kind === 'user') {
      return <div data-testid="user-msg">user</div>
    }
    if (typed.node.kind === 'turn-trigger') {
      return <div data-testid="turn-trigger">trigger</div>
    }
    return null
  }
  const latestTurn = snap.order.reduce<number>((latest, key) => {
    const location = snap.nodes.get(key)?.location
    return location?.kind === 'turn' || location?.kind === 'step' ? Math.max(latest, location.turn.turn) : latest
  }, 0)
  const renderTree = () => (
    <div>
      {snap.order.map(key => (
        <ChatNodeSeat
          key={key}
          nodeKey={key}
          nodeStore={snap.nodes}
          useChatNode={(keyArg: string) => snap.nodes.source(keyArg).getSnapshot()}
          useChatNodeBottom={(keyArg: string) => snap.nodes.bottomSource(keyArg).getSnapshot()}
          useChatNodeProcess={(keyArg: string) => snap.nodes.processSource(keyArg).getSnapshot()}
          usePresentation={usePresentation}
          useStore={useStore}
          actions={chatStore.actions}
          renderSlot={renderSlot}
          t={t}
          deferCollapse={false}
          latestTurn={latestTurn}
          useGroupAction={useGroupAction}
          openFile={vi.fn()}
          inspectCall={vi.fn()}
          forkAt={vi.fn()}
          loadImage={unusedImageLoader}
        />
      ))}
    </div>
  )
  const rendered = render(renderTree())
  const refresh = () => {
    snap = assembler.snapshot('chat') as ChatSnapshot
    rendered.rerender(renderTree())
  }
  return {
    ...rendered,
    order: () => snap.order,
    node: (key: string) => snap.nodes.get(key) as ChatNode | undefined,
    nodes: () => [...snap.nodes.values()] as ChatNode[],
    /** Snapshot lookup; a Turn narrows multi-Turn fixtures that repeat a kind. */
    find: (kind: string, turn?: number): ChatNode | undefined => (snap.nodes.get(
      [...snap.nodes.values()].find((candidate) => {
        if (candidate.kind !== kind) return false
        if (turn === undefined) return true
        const location = candidate.location
        return (location.kind === 'turn' || location.kind === 'step') && location.turn.turn === turn
      })?.key ?? '',
    ) as ChatNode | undefined),
    visibilityOf: (kind: string, turn?: number): string | undefined => (snap.nodes.get(
      [...snap.nodes.values()].find((candidate) => {
        if (candidate.kind !== kind) return false
        if (turn === undefined) return true
        const location = candidate.location
        return (location.kind === 'turn' || location.kind === 'step') && location.turn.turn === turn
      })?.key ?? '',
    ) as ChatNode | undefined)?.visibility,
    append(next: readonly SessionEventLikeEntry[]) {
      act(() => {
        for (const entry of next) assembler.append(entry)
        assembler.flush()
        refresh()
      })
    },
  }
}

afterEach(cleanup)
beforeEach(() => { localStorage.clear() })

function guardMessage(turn: number): UserMessage {
  return {
    id: MessageId(`guard-${turn}`),
    role: 'user',
    content: [{ type: 'text', text: 'Continue the goal; answer NO_REPLY when nothing needs fixing.' }],
    source: { kind: 'turn-guard', round: 1 },
  }
}

/** Real AgentLoop order: pending insert, turn start, claim, logged message, reply, close. */
function silentGuardTurn(seq = 1, turn = 1): SessionEventLikeEntry[] {
  const message = guardMessage(turn)
  return [
    at(seq, 'agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [message] }),
    at(seq + 1, 'turn/start', { turn }),
    at(seq + 2, 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }),
    at(seq + 3, 'user/message', message, { surfaceOp: 'append' }),
    at(seq + 4, 'step/start', { turn, step: 1 }),
    assistantEvent(seq + 5, turn, 1, [{ type: 'text', text: 'NO_REPLY' }]),
    at(seq + 6, 'step/end', { turn, step: 1 }),
    at(seq + 7, 'turn/end', { turn, reason: { kind: 'completed' } }),
  ]
}

function wakingTurn(source: MessageSource, reply: string, seq = 1, turn = 1): SessionEventLikeEntry[] {
  const message: UserMessage = {
    id: MessageId(`wake-${turn}`),
    role: 'user',
    content: [{ type: 'text', text: 'Wake up and continue.' }],
    source,
  }
  return [
    at(seq, 'agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [message] }),
    at(seq + 1, 'turn/start', { turn }),
    at(seq + 2, 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }),
    at(seq + 3, 'user/message', message, { surfaceOp: 'append' }),
    at(seq + 4, 'step/start', { turn, step: 1 }),
    assistantEvent(seq + 5, turn, 1, [{ type: 'text', text: reply }]),
    at(seq + 6, 'step/end', { turn, step: 1 }),
    at(seq + 7, 'turn/end', { turn, reason: { kind: 'completed' } }),
  ]
}

const completedFooter = /Completed|Worked/

describe('silent Turn display', () => {
  it('hides the turn-guard injection, its NO_REPLY reply and the empty Turn footer', () => {
    const view = renderSeats(silentGuardTurn())
    expect(view.order()).toEqual([])
    expect(view.visibilityOf('turn-trigger')).toBe('hidden')
    expect(view.visibilityOf('turn-tail')).toBe('hidden')
    expect(view.visibilityOf('turn-process')).toBe('hidden')
    expect(view.queryByText('NO_REPLY')).toBeNull()
    expect(view.queryByText('Continue the goal; answer NO_REPLY when nothing needs fixing.')).toBeNull()
    expect(view.queryByRole('button', { name: completedFooter })).toBeNull()
    expect(view.container.textContent).toBe('')
  })

  it('keeps a human Turn and its footer while hiding a blank assistant', () => {
    const view = renderSeats([
      at(1, 'turn/start', { turn: 1 }),
      userEvent(2, 'hello'),
      at(3, 'step/start', { turn: 1, step: 1 }),
      assistantEvent(4, 1, 1, [{ type: 'text', text: '   ' }]),
      at(5, 'step/end', { turn: 1, step: 1 }),
      at(6, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ])
    expect(view.getByTestId('user-msg')).toBeDefined()
    expect(view.getByRole('button', { name: completedFooter })).toBeDefined()
    expect(view.visibilityOf('assistant-step')).toBe('hidden')
    expect(view.order()).not.toContain(view.find('assistant-step')?.key)
    expect(view.visibilityOf('turn-tail')).toBe('visible')
  })

  it('keeps a Tool card, its Turn footer and the hidden sentinel assistant', () => {
    const view = renderSeats([
      at(1, 'turn/start', { turn: 1 }),
      userEvent(2, 'check the status'),
      at(3, 'step/start', { turn: 1, step: 1 }),
      assistantEvent(4, 1, 1, [
        { type: 'text', text: 'NO_REPLY' },
        { type: 'tool-call', id: ToolCallId('status'), name: 'turn_status', arguments: '{"status":"done"}' },
      ]),
      toolCallEvent(5, 1, 1, 'status', 'turn_status'),
      toolResultEvent(6, 1, 1, 'status'),
      at(7, 'step/end', { turn: 1, step: 1 }),
      at(8, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ])
    expect(view.getByTestId('tool-turn_status')).toBeDefined()
    expect(view.getByRole('button', { name: completedFooter })).toBeDefined()
    expect(view.visibilityOf('turn-tail')).toBe('visible')
    expect(view.visibilityOf('assistant-step')).toBe('hidden')
    expect(view.queryByText('NO_REPLY')).toBeNull()
  })

  it('keeps an image-only reply visible', () => {
    const view = renderSeats([
      at(1, 'turn/start', { turn: 1 }),
      userEvent(2, 'show the screenshot'),
      at(3, 'step/start', { turn: 1, step: 1 }),
      assistantEvent(4, 1, 1, [imageBlock]),
      at(5, 'step/end', { turn: 1, step: 1 }),
      at(6, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ])
    const assistant = view.find('assistant-step')
    expect(assistant?.visibility).toBe('visible')
    expect(view.order()).toContain(assistant?.key)
  })

  it('does not hide prose that merely mentions the sentinel', () => {
    const text = 'NO_REPLY 不适用：这里有一段实际回答。'
    const view = renderSeats([
      at(1, 'turn/start', { turn: 1 }),
      userEvent(2, 'explain'),
      at(3, 'step/start', { turn: 1, step: 1 }),
      assistantEvent(4, 1, 1, [{ type: 'text', text }]),
      at(5, 'step/end', { turn: 1, step: 1 }),
      at(6, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ])
    expect(view.getByText(text)).toBeDefined()
  })

  const WAKE_SOURCES = [
    { kind: 'goal' },
    { kind: 'subagent-settled', stopReason: 'completed' },
  ] satisfies readonly MessageSource[]

  it.each(WAKE_SOURCES)('keeps the recorded %j Turn trigger visible', (source) => {
    const view = renderSeats(wakingTurn(source, 'Finished the requested work.'))
    expect(view.getByTestId('turn-trigger')).toBeDefined()
    expect(view.visibilityOf('turn-trigger')).toBe('visible')
    expect(view.getByText('Finished the requested work.')).toBeDefined()
    expect(view.getByRole('button', { name: completedFooter })).toBeDefined()
  })

  it('keeps a reasoning-only settled step visible and hides reasoning around the sentinel', () => {
    const reasoningOnly = renderSeats([
      at(1, 'turn/start', { turn: 1 }),
      userEvent(2, 'think about it'),
      at(3, 'step/start', { turn: 1, step: 1 }),
      assistantEvent(4, 1, 1, [{ type: 'reasoning', text: 'THINKING_ONLY' }]),
      at(5, 'step/end', { turn: 1, step: 1 }),
      at(6, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ])
    expect(reasoningOnly.visibilityOf('assistant-step')).toBe('visible')

    const silent = renderSeats([
      ...silentGuardTurn(1, 1).slice(0, 5),
      assistantEvent(6, 1, 1, [
        { type: 'reasoning', text: 'SELF_CHECK_THINKING' },
        { type: 'text', text: 'NO_REPLY' },
      ]),
      at(7, 'step/end', { turn: 1, step: 1 }),
      at(8, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ])
    expect(silent.order()).toEqual([])
    expect(silent.visibilityOf('assistant-step')).toBe('hidden')
    expect(silent.queryByText('SELF_CHECK_THINKING')).toBeNull()
    expect(silent.queryByText('NO_REPLY')).toBeNull()
  })

  it('keeps an interrupted sentinel assistant visible', () => {
    const view = renderSeats([
      at(1, 'turn/start', { turn: 1 }),
      userEvent(2, 'interrupt me'),
      at(3, 'step/start', { turn: 1, step: 1 }),
      at(4, 'assistant/message', {
        turn: 1, step: 1, interrupted: true,
        message: {
          id: MessageId('a-interrupted'), role: 'assistant',
          content: [{ type: 'text', text: 'NO_REPLY' }],
          source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
        },
        stream: [],
      }, { surfaceOp: 'append' }),
      at(5, 'step/end', { turn: 1, step: 1 }),
      at(6, 'turn/end', { turn: 1, reason: { kind: 'interrupted' } }),
    ])
    expect(view.visibilityOf('assistant-step')).toBe('visible')
  })

  it('keeps an open guard Turn footer while its reply settles', () => {
    const view = renderSeats(silentGuardTurn().slice(0, 7))
    expect(view.visibilityOf('turn-process')).toBe('visible')
    expect(view.visibilityOf('turn-tail')).toBeUndefined()
  })

  it('reveals the footer again when a later Tool result settles the silent Turn', () => {
    const view = renderSeats(silentGuardTurn())
    expect(view.order()).toEqual([])
    view.append([
      at(11, 'turn/start', { turn: 2 }),
      userEvent(12, 'run it'),
      at(13, 'step/start', { turn: 2, step: 1 }),
      toolCallEvent(14, 2, 1, 'run', 'bash'),
      toolResultEvent(15, 2, 1, 'run'),
      at(16, 'step/end', { turn: 2, step: 1 }),
      at(17, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
    ])
    expect(view.visibilityOf('turn-tail', 2)).toBe('visible')
    expect(view.visibilityOf('turn-tail', 1)).toBe('hidden')
    expect(view.getByRole('button', { name: completedFooter })).toBeDefined()
  })
})
