// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { contextMenuHook, allowAllAccess, bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionProviderComponent } from '@deepseek-ai/dsh-client-ui-slots'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionEventLikeEntry, SessionLiveEventEntry } from '@deepseek-ai/dsh-api-session-controller/client'
import {
  ConversationNodeAssembler,
  type ConversationNodeDefinition,
  type ConversationViewDefinition,
  inspectRequestPrompt,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { SessionSeq, type SessionEvent, type SessionEventMap, type SessionId } from '@deepseek-ai/dsh-session/types'
import { LlmAttemptId, MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, StreamChunk } from '@deepseek-ai/dsh-llm/types'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { inspectSystemPrompt } from '../../ui-conversation/src/client/contract/system-prompt.ts'
import { assistantDefinition } from '../src/client/conversation-nodes/assistant.ts'
import { chatViewDefinition } from '../src/client/conversation-nodes/chat-snapshot-builder.ts'
import { commandDefinition } from '../src/client/conversation-nodes/command.ts'
import { compactionDefinition } from '../src/client/conversation-nodes/compaction.ts'
import { unknownFallbackDefinition } from '../src/client/conversation-nodes/fallback.ts'
import { nextStepInboxDefinition, nextTurnInboxDefinition } from '../src/client/conversation-nodes/inbox.ts'
import { developerMessageDefinition, messageDefinition } from '../src/client/conversation-nodes/message.ts'
import { requestPromptDefinition, systemMessageDefinition } from '../src/client/conversation-nodes/request-prompt.ts'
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
import { useSearchableHidden } from '../src/client/chat/searchable-hidden.ts'
import { AssistantNodeView } from '../src/client/chat/AssistantNodeView.tsx'
import { CHAT_NODE_INJECT } from '../src/client/apply.ts'
import type { ChatNode, ChatSnapshot } from '@deepseek-ai/dsh-client-ui-chat/client'
import type {
  ChatFlowSlotProps, ChatNodeHookContext, ChatNodeOwnerProps, ChatNodeViewProps,
} from '../src/client/contract/slots.ts'
import { renderReasoningSlot, unusedImageLoader } from './reasoning-component-fixture.tsx'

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

function userEvent(seq: number, text: string): SessionLiveEventEntry {
  return at(seq, 'user/message', {
    id: MessageId(`u-${seq}`), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' },
  })
}

function assistantEvent(
  seq: number,
  turn: number,
  step: number,
  content: readonly ContentBlock[],
  source: SessionEventMap['assistant/message']['message']['source'] = { kind: 'model', provider: 'openai', model: 'gpt-5' },
): SessionLiveEventEntry {
  return at(seq, 'assistant/message', {
    turn,
    step,
    message: { id: MessageId(`a-${seq}`), role: 'assistant', content, source },
    stream: [],
  }, { surfaceOp: 'append' })
}

function toolCallEvent(seq: number, turn: number, step: number, callId: string, name: string, args = '{}'): SessionLiveEventEntry {
  return at(seq, 'tool/call', { turn, step, callId: ToolCallId(callId), name, arguments: args })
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

function renderSeats(entries: readonly SessionEventLikeEntry[], options: { foldedReplies?: FoldedReplies; hasMore?: boolean } = {}) {
  const assembler = new ConversationNodeAssembler(new TestEventDefinitions(), new TestViewDefinitions())
  assembler.replaceWindow(entries, options.hasMore ?? false)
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
  // Framework standard seats for hand-built component props; renderers here read only t and access.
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
    ...rendered, assembler, chatStore,
    append(next: readonly SessionEventLikeEntry[]) {
      act(() => {
        for (const entry of next) assembler.append(entry)
        assembler.flush()
        refresh()
      })
    },
    prepend(older: readonly SessionEventLikeEntry[]) {
      act(() => { assembler.prepend(older, false); assembler.flush(); refresh() })
    },
    reconnect(all: readonly SessionEventLikeEntry[]) {
      act(() => { assembler.replaceWindow(all, false); refresh() })
    },
    chooseReplies(value: FoldedReplies) { act(() => { replies.set(value) }) },
  }
}

afterEach(() => { cleanup() })
beforeEach(() => { localStorage.clear() })

const primaryAnswer = '## TPS 主答\n\nTPS = 输出 token 数 ÷ 生成耗时（秒）。\n\n'.padEnd(4012, '实测正文。')
const metaClosing = '我已经回答完，公式和实测在上面。'.padEnd(99, '。')
const magpieSource = {
  kind: 'model' as const,
  provider: 'dsh-magpie-connector-routing',
  model: 'group/deepseek-flash-priority',
  replayState: { response: { api: 'openai-completions' } },
}

/** Reply-bearing tool step followed by a shorter completion, matching the reported transcript shape. */
function answerThenClosing(source?: Parameters<typeof assistantEvent>[4]): SessionEventLikeEntry[] {
  return [
    at(1, 'turn/start', { turn: 1 }),
    userEvent(2, 'TPS 到底怎么算，准吗？'),
    at(3, 'step/start', { turn: 1, step: 1 }),
    assistantEvent(4, 1, 1, [
      { type: 'reasoning', text: 'PRIMARY_REASONING' },
      { type: 'text', text: primaryAnswer },
      { type: 'tool-call', id: ToolCallId('status'), name: 'turn_status', arguments: '{"status":"done"}' },
    ], source),
    toolCallEvent(5, 1, 1, 'status', 'turn_status', '{"status":"done"}'),
    toolResultEvent(6, 1, 1, 'status'),
    at(7, 'step/end', { turn: 1, step: 1 }),
    at(8, 'step/start', { turn: 1, step: 2 }),
    assistantEvent(9, 1, 2, [{ type: 'text', text: metaClosing }], source),
    at(10, 'step/end', { turn: 1, step: 2 }),
    at(11, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'turn-guard': { kind: 'turn-guard'; round: number }
  }
}

describe('OpenAI process folding DOM presentation', () => {
  it.each([
    { label: 'OpenAI provider hint', source: undefined },
    { label: 'reported Magpie completions source', source: magpieSource },
  ])('retains the main answer before a short closing for $label', ({ source }) => {
    const view = renderSeats(answerThenClosing(source))
    const heading = view.getByRole('heading', { name: 'TPS 主答' })
    expect(heading.closest('[hidden]')).toBeNull()
    expect(view.getByText(metaClosing).closest('[hidden]')).toBeNull()
    expect(view.getByText('PRIMARY_REASONING').closest('[hidden]')).not.toBeNull()
    expect(view.getByTestId('tool-turn_status').closest('[data-chat-node-key]')?.getAttribute('hidden')).toBe('until-found')
  })

  it('retains explicit corrections and additions regardless of their relative length', () => {
    const events = answerThenClosing().slice(0, 8)
    const correction = '更正：上面的分母只计算生成时间，替代原先包含等待时间的结论。'
    const addition = '新增：另一个实测样本。'.repeat(500)
    events.push(
      assistantEvent(9, 1, 2, [{ type: 'text', text: correction }]),
      at(10, 'step/end', { turn: 1, step: 2 }),
      at(11, 'step/start', { turn: 1, step: 3 }),
      assistantEvent(12, 1, 3, [{ type: 'text', text: addition }]),
      at(13, 'step/end', { turn: 1, step: 3 }),
      at(14, 'step/start', { turn: 1, step: 4 }),
      assistantEvent(15, 1, 4, [{ type: 'text', text: metaClosing }]),
      at(16, 'step/end', { turn: 1, step: 4 }),
      at(17, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    )
    const view = renderSeats(events)
    expect(view.getByRole('heading', { name: 'TPS 主答' }).closest('[hidden]')).toBeNull()
    for (const reply of [correction, addition, metaClosing]) {
      expect(view.getByText(reply).closest('[hidden]')).toBeNull()
    }
  })

  it('preserves the explicit Final answer only policy and switches to All without replacing the reply DOM', () => {
    const view = renderSeats(answerThenClosing(), { foldedReplies: 'final' })
    const original = view.getByRole('heading', { name: 'TPS 主答', hidden: true })
    expect(original.closest('[hidden]')).not.toBeNull()
    expect(view.getByText(metaClosing).closest('[hidden]')).toBeNull()
    view.chooseReplies('all')
    expect(view.getByRole('heading', { name: 'TPS 主答' })).toBe(original)
    expect(original.closest('[hidden]')).toBeNull()
    expect(view.getByTestId('tool-turn_status').closest('[hidden]')).not.toBeNull()
  })

  it('keeps the primary reply through streaming, completion, guard append and reconnect while preserving manual opening', () => {
    const events = answerThenClosing()
    const view = renderSeats(events.slice(0, 8))
    const heading = view.getByRole('heading', { name: 'TPS 主答' })
    const live = (seq: number, chunk: StreamChunk): SessionEventLikeEntry => ({
      type: 'transient',
      event: {
        seq, time: 1_700_000_000_000 + seq * 100, type: 'assistant/live-chunk',
        data: { turn: 1, step: 2, attemptId: LlmAttemptId('closing-live'), chunk },
      },
    })
    view.append([
      live(8.1, { type: 'block-start', index: 0, blockType: 'text' }),
      live(8.2, { type: 'text-delta', index: 0, text: metaClosing }),
    ])
    expect(heading.closest('[hidden]')).toBeNull()
    view.append(events.slice(8))
    expect(view.getByRole('heading', { name: 'TPS 主答' })).toBe(heading)
    expect(heading.closest('[hidden]')).toBeNull()
    const toggle = view.getByRole('button', { name: /Completed in/ })
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    const guard = [
      at(12, 'turn/start', { turn: 2 }),
      at(13, 'user/message', {
        id: MessageId('guard-1'), role: 'user', content: [{ type: 'text', text: 'self-check' }],
        source: { kind: 'turn-guard', round: 1 },
      }),
      at(14, 'step/start', { turn: 2, step: 1 }),
      assistantEvent(15, 2, 1, [{ type: 'text', text: '新增：自检补充，不替换原答。' }]),
      at(16, 'step/end', { turn: 2, step: 1 }),
      at(17, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
    ]
    view.append(guard)
    expect(heading.closest('[hidden]')).toBeNull()
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    view.reconnect([...events, ...guard])
    expect(view.getByRole('heading', { name: 'TPS 主答' })).toBe(heading)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
  })

  it('restores replies from a real history prepend and reveals only process content through beforematch', () => {
    const events = answerThenClosing()
    const view = renderSeats(events.slice(7), { hasMore: true })
    expect(view.queryByRole('heading', { name: 'TPS 主答' })).toBeNull()
    view.prepend(events.slice(0, 7))
    const heading = view.getByRole('heading', { name: 'TPS 主答' })
    expect(heading.closest('[hidden]')).toBeNull()
    const tool = view.getByTestId('tool-turn_status').closest('[data-chat-node-key]')!
    expect(tool.getAttribute('hidden')).toBe('until-found')
    const toggle = view.getByRole('button', { name: /Completed in/ })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent(tool, new Event('beforematch', { bubbles: true }))
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(tool.hasAttribute('hidden')).toBe(false)
    toggle.focus()
    fireEvent.click(toggle)
    expect(document.activeElement).toBe(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(heading.closest('[hidden]')).toBeNull()
    view.reconnect(events)
    expect(view.getByRole('heading', { name: 'TPS 主答' })).toBe(heading)
    view.unmount()
    const refreshed = renderSeats(events)
    expect(refreshed.getByRole('heading', { name: 'TPS 主答' }).closest('[hidden]')).toBeNull()
  })

  it('honors All replies for OpenAI commentary while folding tool progress and allowing manual expansion', () => {
    const view = renderSeats([
      at(1, 'turn/start', { turn: 1 }),
      userEvent(2, 'check this'),
      at(3, 'step/start', { turn: 1, step: 1 }),
      assistantEvent(4, 1, 1, [
        { type: 'text', text: 'Commentary: inspecting files' },
        { type: 'tool-call', id: ToolCallId('c1'), name: 'read', arguments: '{}' },
      ]),
      toolCallEvent(5, 1, 1, 'c1', 'read'),
      toolResultEvent(6, 1, 1, 'c1'),
      at(7, 'step/end', { turn: 1, step: 1 }),
      at(8, 'step/start', { turn: 1, step: 2 }),
      assistantEvent(9, 1, 2, [{ type: 'text', text: 'Final OpenAI Answer' }]),
      at(10, 'step/end', { turn: 1, step: 2 }),
      at(11, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ])

    const toggle = view.container.querySelector<HTMLButtonElement>('[data-turn-process="1"]')!
    expect(toggle.disabled).toBe(false)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')

    const commentary = view.getByText('Commentary: inspecting files').closest('[data-chat-node-key]')!
    const tool = view.getByTestId('tool-read').closest('[data-chat-node-key]')!
    const finalAnswer = view.getByText('Final OpenAI Answer').closest('[data-chat-node-key]')!

    expect(commentary.hasAttribute('hidden')).toBe(false)
    expect(tool.hasAttribute('hidden')).toBe(true)
    expect(finalAnswer.hasAttribute('hidden')).toBe(false)

    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(commentary.hasAttribute('hidden')).toBe(false)
    expect(tool.hasAttribute('hidden')).toBe(false)
    expect(finalAnswer.hasAttribute('hidden')).toBe(false)
  })

  it('keeps unbounded OpenAI Turns (no reliable final answer) visible in the DOM', () => {
    const view = renderSeats([
      at(1, 'turn/start', { turn: 1 }),
      userEvent(2, 'run tool'),
      at(3, 'step/start', { turn: 1, step: 1 }),
      assistantEvent(4, 1, 1, [
        { type: 'text', text: 'Tool-only step commentary' },
        { type: 'tool-call', id: ToolCallId('c1'), name: 'bash', arguments: '{}' },
      ]),
      toolCallEvent(5, 1, 1, 'c1', 'bash'),
      toolResultEvent(6, 1, 1, 'c1'),
      at(7, 'step/end', { turn: 1, step: 1 }),
      at(8, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ])

    const toggle = view.container.querySelector<HTMLButtonElement>('[data-turn-process="1"]')!
    expect(toggle.disabled).toBe(true)
    const commentary = view.getByText('Tool-only step commentary').closest('[data-chat-node-key]')!
    const tool = view.getByTestId('tool-bash').closest('[data-chat-node-key]')!
    expect(commentary.hasAttribute('hidden')).toBe(false)
    expect(tool.hasAttribute('hidden')).toBe(false)
  })

  it('keeps DeepSeek intermediate replies visible by default while folding reasoning/tools', () => {
    const view = renderSeats([
      at(1, 'turn/start', { turn: 1 }),
      userEvent(2, 'deepseek question'),
      at(3, 'step/start', { turn: 1, step: 1 }),
      assistantEvent(
        4,
        1,
        1,
        [
          { type: 'reasoning', text: 'DeepSeek thinking' },
          { type: 'text', text: 'DeepSeek intermediate reply' },
          { type: 'tool-call', id: ToolCallId('c1'), name: 'read', arguments: '{}' },
        ],
        { kind: 'model', provider: 'deepseek', model: 'deepseek-reasoner' },
      ),
      toolCallEvent(5, 1, 1, 'c1', 'read'),
      toolResultEvent(6, 1, 1, 'c1'),
      at(7, 'step/end', { turn: 1, step: 1 }),
      at(8, 'step/start', { turn: 1, step: 2 }),
      assistantEvent(
        9,
        1,
        2,
        [{ type: 'text', text: 'DeepSeek final answer' }],
        { kind: 'model', provider: 'deepseek', model: 'deepseek-reasoner' },
      ),
      at(10, 'step/end', { turn: 1, step: 2 }),
      at(11, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ])

    const intermediate = view.getByText('DeepSeek intermediate reply').closest('[data-chat-node-key]')!
    const tool = view.getByTestId('tool-read').closest('[data-chat-node-key]')!
    const finalAnswer = view.getByText('DeepSeek final answer').closest('[data-chat-node-key]')!

    expect(intermediate.hasAttribute('hidden')).toBe(false)
    expect(tool.hasAttribute('hidden')).toBe(true)
    expect(finalAnswer.hasAttribute('hidden')).toBe(false)
  })
})
