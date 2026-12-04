/**
 * Typed `Agent` / `Inbox` doubles for tests that drive the background-job and
 * completion-callback seams. Every member the interface requires is present, so
 * a test states only the behavior it observes and never fabricates the rest
 * through an `unknown` assertion.
 * @module tests/agent-double
 */

import type { Agent, AgentOptions, Inbox, Model } from '@deepseek-ai/dsh-agent'
import type { MessageId, UserMessage } from '@deepseek-ai/dsh-llm'

/** Inbox double over caller-owned arrays; `remove` carries the test's own semantics. */
export interface InboxDoubleParts {
  /** Next-turn lane storage the test owns and inspects. */
  readonly nextTurn: UserMessage[]
  /** Next-step lane storage the test owns and inspects. */
  readonly nextStep: UserMessage[]
  /** Remove one pending message; the test decides what a removal records. */
  readonly remove: (messageId: MessageId) => boolean
}

/**
 * Build the complete `Inbox` surface over caller-owned lanes.
 * @param parts - lane storage and the test's own removal behavior.
 * @returns an `Inbox` whose unrelated operations mutate the same lanes.
 */
export function inboxDouble(parts: InboxDoubleParts): Inbox {
  const lane = (target: 'next-turn' | 'next-step'): UserMessage[] =>
    target === 'next-turn' ? parts.nextTurn : parts.nextStep
  const inbox: Inbox = {
    nextTurn: parts.nextTurn,
    nextStep: parts.nextStep,
    restoreInterrupted() {},
    clear() {
      parts.nextStep.length = 0
      parts.nextTurn.length = 0
    },
    append(target, message) {
      lane(target).push(message)
    },
    prepend(target, message) {
      lane(target).unshift(message)
    },
    replace(messageId, newMessage) {
      for (const list of [parts.nextTurn, parts.nextStep]) {
        const index = list.findIndex(message => message.id === messageId)
        if (index !== -1) {
          list[index] = newMessage
          return true
        }
      }
      return false
    },
    remove: parts.remove,
    splice(target, start, deleteCount, inserted) {
      return lane(target).splice(start, deleteCount, ...inserted)
    },
  }
  return inbox
}

/** The `Agent` members a test may state; everything else gets an inert default. */
export type AgentDoubleParts = Pick<Agent, 'id' | 'ctx' | 'session'>
  & Partial<Omit<Agent, 'id' | 'ctx' | 'session'>>

/**
 * Build a complete `Agent` double from the members under test.
 * @param parts - identity, context, session, and any behavior this test observes.
 * @returns an `Agent` with an inert default for every member left out.
 */
export function agentDouble(parts: AgentDoubleParts): Agent {
  const options: AgentOptions = parts.options ?? {}
  const model: Model = parts.model ?? {
    current: () => undefined,
    select: () => {},
  }
  const agent: Agent = {
    id: parts.id,
    ctx: parts.ctx,
    session: parts.session,
    options,
    model,
    inbox: parts.inbox ?? inboxDouble({ nextTurn: [], nextStep: [], remove: () => false }),
    status: parts.status ?? 'idle',
    cancel: parts.cancel ?? (() => {}),
    whenIdle: parts.whenIdle ?? (() => Promise.resolve()),
    runMaintenance: parts.runMaintenance ?? (task => task(new AbortController().signal)),
    send: parts.send ?? (() => {}),
    followup: parts.followup ?? (() => {}),
    steer: parts.steer ?? (() => {}),
    inject: parts.inject ?? (() => {}),
    ...(parts.resumePending === undefined ? {} : { resumePending: parts.resumePending }),
  }
  return agent
}
