/** Source-safe task-board browser registration. */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionPanelActivityItem } from '@deepseek-ai/dsh-client-ui-session-panel/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { teamActivities, TeamTaskContent } from './TeamBoard.tsx'
import { TeamCommandRow } from './TeamCommandRow.tsx'
import { en, ja, es, fr, de, ru, pt, NS, zh, type TeamKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Shared task-board copy. */
    'agent-team': TeamKey
  }
}

/** Required browser services for slots and localized copy. */
export const inject = ['slots', 'locale']

/**
 * Register shared tasks, their expanded content, and historical Team command receipts.
 * @param ctx - Client Context carrying the injected locale and slot services.
 */
export function registerAgentTeamUi(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'client-ui-agent-team: dictionaries')
  const t = ctx.locale.bind(NS)
  ctx.slots.inject('conversation.chat.commandview', () => ctx.slots.register({
    name: 'conversation.chat.commandview', key: 'team', locale: NS,
  }, TeamCommandRow))
  ctx.inject(['sessions', 'sessionPanelActivities'], (scope) => {
    scope.effect(() => scope.sessionPanelActivities.register({
      id: 'shared-tasks',
      // After subagents (200) and sidechat (220), before background jobs (300).
      order: 250,
      showOnIsland: false,
      title: () => t('tasks'),
      observe: (sessionId) => {
        let cachedTeam: ReturnType<typeof scope.sessions.list.getSnapshot>['projectionsBySession'][SessionId]['values']['agentTeam']
        let cachedRevision = -1
        let cached: readonly SessionPanelActivityItem[] = []
        return {
          getSnapshot: () => {
            const team = scope.sessions.list.getSnapshot().projectionsBySession[sessionId]?.values.agentTeam
            const revision = ctx.locale.getSnapshot().revision
            if (team !== cachedTeam || revision !== cachedRevision) {
              cachedTeam = team
              cachedRevision = revision
              cached = teamActivities(team, t)
            }
            return cached
          },
          subscribe: (listener) => {
            const offs = [scope.sessions.list.subscribe(listener), ctx.locale.subscribe(listener)]
            return () => {
              for (const off of offs) off()
            }
          },
        }
      },
    }), 'client-ui-agent-team: activity')
  })
  ctx.slots.inject('conversation.session.panel.activity.item.content', () => ctx.slots.register({
    name: 'conversation.session.panel.activity.item.content',
    key: 'shared-tasks',
    locale: NS,
  }, TeamTaskContent))
}
