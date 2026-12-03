/**
 * Animated two-tone navigation glyphs for the sidebar's global entries.
 *
 * Geometry: Kubai Icons `duotone` style (MIT, https://icons.kubai.design/,
 * package `kubai-icons-react@0.17.0`). The npm binding cannot be a client
 * dependency — its React runtime is not in the platform module table — so the
 * duotone geometry is vendored here and the paint is re-expressed as CSS
 * variables plus hover/focus-only animation. Every Kubai part keeps its
 * `data-l` index and gains a `data-layer` role (`main` / `soft` / `detail`)
 * that the stylesheet paints from one colour variable per navigation item.
 *
 * Motion contract: nothing animates at rest; an interactive ancestor's
 * `:hover` or `:focus-visible` starts it, and `prefers-reduced-motion: reduce`
 * removes it entirely while the two-tone paint stays.
 */
import { useId } from 'react'
import clsx from 'clsx'
import css from './nav-icons.module.css'

/** Nav glyph identity: one per animated sidebar entry (workspace is CSS-owned). */
export type NavGlyphName =
  | 'task-center'
  | 'task-board'
  | 'context-insight'
  | 'bot-team'
  | 'plugins'
  | 'settings'
  | 'achievements'
  | 'workspace'

/** Presentation props shared by every nav glyph. */
export interface NavGlyphProps {
  /** Square edge in pixels, as the sidebar asks its rows for. */
  size: number
  /** Panel identity stamped into the DOM for the panel icons only. */
  panelId?: string | undefined
}

/**
 * Common SVG envelope: decorative, Kubai duotone 16-unit grid, per-item ink.
 * @param props - glyph identity, size, optional panel identity, and the layers.
 * @returns one inline SVG glyph.
 */
function Glyph({ name, size, panelId, children }: NavGlyphProps & {
  name: NavGlyphName
  children: React.ReactNode
}) {
  return (
    <svg
      className={clsx(css.icon)}
      data-anim-icon={name}
      {...(panelId === undefined ? {} : { 'data-dsh-panel-entry': panelId })}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      overflow="visible"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  )
}

/**
 * 任务中心: Kubai `clipboard-check` — clipboard whose check redraws and whose clip settles.
 * @param props - requested size and optional panel identity.
 * @returns the task-center glyph.
 */
export function TaskCenterGlyph({ size, panelId }: NavGlyphProps) {
  const maskId = 'dsh-nav-task-center-' + useId().replace(/[^a-zA-Z0-9_-]/g, '')
  return (
    <Glyph name="task-center" size={size} panelId={panelId}>
      <defs>
        <mask id={maskId} maskUnits="userSpaceOnUse" x="-2" y="-2" width="20" height="20">
          <rect x="-2" y="-2" width="20" height="20" fill="#fff" />
          <g data-l="1">
            <path d="M5 2.5C5 2.057 5 1.586 5.293 1.293C5.586 1 6.057 1 6.5 1L9.5 1C9.943 1 10.414 1 10.707 1.293C11 1.586 11 2.057 11 2.5L11 2.5C11 2.943 11 3.414 10.707 3.707C10.414 4 9.943 4 9.5 4L6.5 4C6.057 4 5.586 4 5.293 3.707C5 3.414 5 2.943 5 2.5Z" fill="#000" stroke="#000" strokeWidth="2" strokeLinejoin="round" />
          </g>
        </mask>
      </defs>
      <g data-l="all">
        <g mask={`url(#${maskId})`}>
          <g data-l="0" data-layer="soft">
            <path d="M2 6.1C2 4.614 2 3.672 2.586 3.086C3.172 2.5 4.114 2.5 5.6 2.5L10.4 2.5C11.886 2.5 12.828 2.5 13.414 3.086C14 3.672 14 4.614 14 6.1L14 11.4C14 12.886 14 13.828 13.414 14.414C12.828 15 11.886 15 10.4 15L5.6 15C4.114 15 3.172 15 2.586 14.414C2 13.828 2 12.886 2 11.4Z" />
          </g>
        </g>
        <g data-l="1" data-layer="main">
          <path d="M5 2.5C5 2.057 5 1.586 5.293 1.293C5.586 1 6.057 1 6.5 1L9.5 1C9.943 1 10.414 1 10.707 1.293C11 1.586 11 2.057 11 2.5L11 2.5C11 2.943 11 3.414 10.707 3.707C10.414 4 9.943 4 9.5 4L6.5 4C6.057 4 5.586 4 5.293 3.707C5 3.414 5 2.943 5 2.5Z" />
        </g>
        <g data-l="2" data-layer="detail">
          <path d="M5.75 9.5L7.25 11L10.25 8" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" pathLength="1" />
        </g>
      </g>
    </Glyph>
  )
}
/**
 * 上下文洞察: Kubai `lightbulb` — bulb that glows while its base settles.
 * @param props - requested size and optional panel identity.
 * @returns the context-insight glyph.
 */
export function ContextInsightGlyph({ size, panelId }: NavGlyphProps) {
  return (
    <Glyph name="context-insight" size={size} panelId={panelId}>

      <g data-l="all">
        <g data-l="0" data-layer="soft">
          <path d="M5.5 11V10.33A5 5 0 1 1 10.5 10.33V11Z" />
        </g>
        <g data-l="1" data-layer="main">
          <path d="M5.5 12L10.5 12L10.5 12.6C10.5 12.972 10.5 13.207 10.354 13.354C10.207 13.5 9.972 13.5 9.6 13.5L6.4 13.5C6.029 13.5 5.793 13.5 5.646 13.354C5.5 13.207 5.5 12.972 5.5 12.6ZM6.25 13L9.75 13L9.75 13.65C9.75 14.207 9.75 14.561 9.53 14.78C9.311 15 8.957 15 8.4 15L7.6 15C7.043 15 6.689 15 6.47 14.78C6.25 14.561 6.25 14.207 6.25 13.65Z" />
        </g>
        <g data-l="2" data-layer="detail">
          <path d="M5.25 6A2.75 2.75 0 0 1 8 3.25" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" pathLength="1" />
        </g>
      </g>
    </Glyph>
  )
}
/**
 * 任务看板: Kubai `layout-dashboard` — dashboard whose panes unfold out of the split.
 * @param props - requested size and optional panel identity.
 * @returns the task-board glyph.
 */
export function TaskBoardGlyph({ size, panelId }: NavGlyphProps) {
  return (
    <Glyph name="task-board" size={size} panelId={panelId}>

      <g transform="translate(8 8) scale(1.083) translate(-8 -8)">
        <g data-l="all">
          <g data-l="0" data-layer="main">
            <path d="M2 5.6C2 4.114 2 3.172 2.586 2.586C3.172 2 4.114 2 5.6 2L5.7 2C6.443 2 6.914 2 7.207 2.293C7.5 2.586 7.5 3.057 7.5 3.8L7.5 7.2C7.5 7.943 7.5 8.414 7.207 8.707C6.914 9 6.443 9 5.7 9L3.8 9C3.057 9 2.586 9 2.293 8.707C2 8.414 2 7.943 2 7.2Z" />
          </g>
          <g data-l="1" data-layer="soft">
            <path d="M2 11.333C2 11.057 2 10.586 2.293 10.293C2.586 10 3.057 10 3.333 10L5.7 10C6.443 10 6.914 10 7.207 10.293C7.5 10.586 7.5 11.057 7.5 11.8L7.5 12.2C7.5 12.943 7.5 13.414 7.207 13.707C6.914 14 6.443 14 5.7 14L4.667 14C4.114 14 3.172 14 2.586 13.414C2 12.828 2 11.886 2 11.333Z" />
          </g>
          <g data-l="2" data-layer="soft">
            <path d="M8.5 3.8C8.5 3.057 8.5 2.586 8.793 2.293C9.086 2 9.557 2 10.3 2L11.333 2C11.886 2 12.828 2 13.414 2.586C14 3.172 14 4.114 14 4.667L14 4.667C14 4.943 14 5.414 13.707 5.707C13.414 6 12.943 6 12.667 6L10.3 6C9.557 6 9.086 6 8.793 5.707C8.5 5.414 8.5 4.943 8.5 4.2Z" />
          </g>
          <g data-l="3" data-layer="soft">
            <path d="M8.5 8.8C8.5 8.057 8.5 7.586 8.793 7.293C9.086 7 9.557 7 10.3 7L12.2 7C12.943 7 13.414 7 13.707 7.293C14 7.586 14 8.057 14 8.8L14 10.4C14 11.886 14 12.828 13.414 13.414C12.828 14 11.886 14 10.4 14L10.3 14C9.557 14 9.086 14 8.793 13.707C8.5 13.414 8.5 12.943 8.5 12.2Z" />
          </g>
        </g>
      </g>
    </Glyph>
  )
}
/**
 * Bot Team: Kubai `bot` — robot whose antenna swings and eyes blink.
 * @param props - requested size and optional panel identity.
 * @returns the bot-team glyph.
 */
export function BotTeamGlyph({ size, panelId }: NavGlyphProps) {
  const maskId = 'dsh-nav-bot-team-' + useId().replace(/[^a-zA-Z0-9_-]/g, '')
  return (
    <Glyph name="bot-team" size={size} panelId={panelId}>
      <defs>
        <mask id={maskId} maskUnits="userSpaceOnUse" x="-2" y="-2" width="20" height="20">
          <rect x="-2" y="-2" width="20" height="20" fill="#fff" />
          <g data-l="1">
            <path d="M2 8.6C2 7.114 2 6.172 2.586 5.586C3.172 5 4.114 5 5.6 5L10.4 5C11.886 5 12.828 5 13.414 5.586C14 6.172 14 7.114 14 8.6L14 10.4C14 11.886 14 12.828 13.414 13.414C12.828 14 11.886 14 10.4 14L5.6 14C4.114 14 3.172 14 2.586 13.414C2 12.828 2 11.886 2 10.4Z" fill="#000" stroke="#000" strokeWidth="1.846" strokeLinejoin="round" />
          </g>
        </mask>
      </defs>
      <g transform="translate(8 8) scale(1.083) translate(-8 -8)">
        <g data-l="all">
          <g mask={`url(#${maskId})`}>
            <g data-l="0" data-layer="main">
              <path d="M7.375 3.625C7.375 3.28 7.655 3 8 3L8 3C8.345 3 8.625 3.28 8.625 3.625L8.625 5.875C8.625 6.22 8.345 6.5 8 6.5L8 6.5C7.655 6.5 7.375 6.22 7.375 5.875ZM7 3A1 1 0 1 1 9 3A1 1 0 1 1 7 3Z" />
            </g>
          </g>
          <g data-l="1" data-layer="soft">
            <path d="M2 8.6C2 7.114 2 6.172 2.586 5.586C3.172 5 4.114 5 5.6 5L10.4 5C11.886 5 12.828 5 13.414 5.586C14 6.172 14 7.114 14 8.6L14 10.4C14 11.886 14 12.828 13.414 13.414C12.828 14 11.886 14 10.4 14L5.6 14C4.114 14 3.172 14 2.586 13.414C2 12.828 2 11.886 2 10.4Z" />
          </g>
          <g data-l="2" data-layer="main">
            <path d="M4.625 9.5A1.125 1.125 0 1 1 6.875 9.5A1.125 1.125 0 1 1 4.625 9.5Z" />
          </g>
          <g data-l="3" data-layer="main">
            <path d="M9.125 9.5A1.125 1.125 0 1 1 11.375 9.5A1.125 1.125 0 1 1 9.125 9.5Z" />
          </g>
        </g>
      </g>
    </Glyph>
  )
}
/**
 * 插件: a puzzle piece whose pale socket accepts the module it extends — the
 * plug/puzzle pairing reads as "extension" at 16px where a pinwheel did not.
 * @param props - requested size and optional panel identity.
 * @returns the plugins glyph.
 */
export function PluginsGlyph({ size, panelId }: NavGlyphProps) {
  const gradId = 'dsh-nav-plugins-' + useId().replace(/[^a-zA-Z0-9_-]/g, '')
  return (
    <Glyph name="plugins" size={size} panelId={panelId}>
      <defs>
        <linearGradient id={gradId} x1="0" y1="16" x2="16" y2="0" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="var(--nav-color-plugins)" />
          <stop offset="1" stopColor="var(--nav-color-plugins-to)" />
        </linearGradient>
      </defs>
      <g data-l="all">
        <g data-l="0" data-layer="main">
          <path
            d="M 3.2 3.3 L 4.75 3.3 A 1.75 1.75 0 0 0 8.25 3.3 L 9.8 3.3 Q 11.2 3.3 11.2 4.7 L 11.2 5.9 A 2.1 2.1 0 0 1 11.2 10.1 L 11.2 11.3 Q 11.2 12.7 9.8 12.7 L 3.2 12.7 Q 1.8 12.7 1.8 11.3 L 1.8 4.7 Q 1.8 3.3 3.2 3.3 Z"
            style={{ fill: `url(#${gradId})` }}
          />
        </g>
        <g data-l="1" data-layer="soft">
          <path d="M 4.5 8 A 2 2 0 1 0 8.5 8 A 2 2 0 1 0 4.5 8 Z" />
        </g>
      </g>
    </Glyph>
  )
}

/**
 * 设置: a cog whose pale hub settles into the ring when the row is hovered.
 * @param props - requested size and optional panel identity.
 * @returns the settings glyph.
 */
export function SettingsGlyph({ size, panelId }: NavGlyphProps) {
  return (
    <Glyph name="settings" size={size} panelId={panelId}>
      <g data-l="all">
        <g data-l="0" data-layer="main">
          <path
            fillRule="evenodd"
            d="M 7.32 3.704 L 7.447 1.925 A 6.1 6.1 0 0 1 8.553 1.925 L 8.68 3.704 A 4.35 4.35 0 0 1 10.557 4.481 L 11.905 3.313 A 6.1 6.1 0 0 1 12.687 4.095 L 11.519 5.443 A 4.35 4.35 0 0 1 12.296 7.32 L 14.075 7.447 A 6.1 6.1 0 0 1 14.075 8.553 L 12.296 8.68 A 4.35 4.35 0 0 1 11.519 10.557 L 12.687 11.905 A 6.1 6.1 0 0 1 11.905 12.687 L 10.557 11.519 A 4.35 4.35 0 0 1 8.68 12.296 L 8.553 14.075 A 6.1 6.1 0 0 1 7.447 14.075 L 7.32 12.296 A 4.35 4.35 0 0 1 5.443 11.519 L 4.095 12.687 A 6.1 6.1 0 0 1 3.313 11.905 L 4.481 10.557 A 4.35 4.35 0 0 1 3.704 8.68 L 1.925 8.553 A 6.1 6.1 0 0 1 1.925 7.447 L 3.704 7.32 A 4.35 4.35 0 0 1 4.481 5.443 L 3.313 4.095 A 6.1 6.1 0 0 1 4.095 3.313 L 5.443 4.481 A 4.35 4.35 0 0 1 7.32 3.704 Z M 5.85 8 A 2.15 2.15 0 1 0 10.15 8 A 2.15 2.15 0 1 0 5.85 8 Z"
          />
        </g>
        <g data-l="1" data-layer="soft">
          <path d="M 6.1 8 A 1.9 1.9 0 1 0 9.9 8 A 1.9 1.9 0 1 0 6.1 8 Z" />
        </g>
      </g>
    </Glyph>
  )
}

/**
 * 成就: a trophy whose cup pops and whose pale shine sweeps across on hover.
 * @param props - requested size and optional panel identity.
 * @returns the achievements glyph.
 */
export function AchievementsGlyph({ size, panelId }: NavGlyphProps) {
  return (
    <Glyph name="achievements" size={size} panelId={panelId}>
      <g data-l="all">
        <g data-l="0" data-layer="main">
          <path d="M 5.4 3.2 Q 5.5 7.6 8 7.6 Q 10.5 7.6 10.6 3.2 Z" />
        </g>
        <g data-l="1" data-layer="main">
          <path d="M 7.35 7.4 L 8.65 7.4 L 8.65 10.3 L 7.35 10.3 Z" />
          <path d="M 5.8 10.4 L 10.2 10.4 L 10.2 12 Q 10.2 12.5 9.7 12.5 L 6.3 12.5 Q 5.8 12.5 5.8 12 Z" />
        </g>
        <g data-l="2" data-layer="detail">
          <path d="M 5.35 3.9 C 3.75 4 3.7 6.1 5.3 6.3" strokeWidth="1.05" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M 10.65 3.9 C 12.25 4 12.3 6.1 10.7 6.3" strokeWidth="1.05" strokeLinecap="round" strokeLinejoin="round" />
        </g>
        <g data-l="3" data-layer="soft">
          <path d="M 6.15 4.2 L 6.95 4.2 L 6.95 5.7 Q 6.95 6.25 6.55 6.25 Q 6.15 6.25 6.15 5.7 Z" />
        </g>
      </g>
    </Glyph>
  )
}


/**
 * 工作区: Kubai `folder` — the section glyph the browsing region never had; its
 * body lifts while the front panel settles when the header is hovered.
 * @param props - requested size.
 * @returns the folder glyph.
 */
export function WorkspaceGlyph({ size }: NavGlyphProps) {
  const maskId = 'dsh-nav-workspace-' + useId().replace(/[^a-zA-Z0-9_-]/g, '')
  return (
    <Glyph name="workspace" size={size}>
      <defs>
        <mask id={maskId} maskUnits="userSpaceOnUse" x="-2" y="-2" width="20" height="20">
          <rect x="-2" y="-2" width="20" height="20" fill="#fff" />
          <g data-l="1">
            <path d="M1 4.7C1 3.586 1 2.879 1.439 2.439C1.879 2 2.586 2 3.7 2L5 2C5.415 2 6.121 2 6.561 2.439C7 2.879 7 3.586 7 4L7 4L10.5 4C12.357 4 13.536 4 14.268 4.732C15 5.464 15 6.643 15 8.5L15 9.5C15 11.357 15 12.536 14.268 13.268C13.536 14 12.357 14 10.5 14L5.5 14C3.643 14 2.464 14 1.732 13.268C1 12.536 1 11.357 1 9.5Z" fill="#000" stroke="#000" strokeWidth={2} strokeLinejoin="round" />
          </g>
        </mask>
      </defs>
      <g data-l="all">
        <g mask={`url(#${maskId})`}>
          <g data-l="0" data-layer="main">
            <path d="M6.5 8.2C6.5 7.085 6.5 6.379 6.939 5.939C7.379 5.5 8.085 5.5 9.2 5.5L10.3 5.5C11.415 5.5 12.121 5.5 12.561 5.939C13 6.379 13 7.085 13 8.2L13 9.3C13 10.415 13 11.121 12.561 11.561C12.121 12 11.415 12 10.3 12L9.2 12C8.085 12 7.379 12 6.939 11.561C6.5 11.121 6.5 10.415 6.5 9.3Z" />
          </g>
        </g>
        <g data-l="1" data-layer="soft">
          <path d="M1 4.7C1 3.586 1 2.879 1.439 2.439C1.879 2 2.586 2 3.7 2L5 2C5.415 2 6.121 2 6.561 2.439C7 2.879 7 3.586 7 4L7 4L10.5 4C12.357 4 13.536 4 14.268 4.732C15 5.464 15 6.643 15 8.5L15 9.5C15 11.357 15 12.536 14.268 13.268C13.536 14 12.357 14 10.5 14L5.5 14C3.643 14 2.464 14 1.732 13.268C1 12.536 1 11.357 1 9.5Z" />
        </g>
        <g data-l="2" data-layer="main">
          <path d="M9 11.375C9 11.03 9.28 10.75 9.625 10.75L12.375 10.75C12.72 10.75 13 11.03 13 11.375L13 11.375C13 11.72 12.72 12 12.375 12L9.625 12C9.28 12 9 11.72 9 11.375Z" />
        </g>
      </g>
    </Glyph>
  )
}

/**
 * Resolve one nav glyph by identity.
 * @param name - glyph identity.
 * @param props - requested size and optional panel identity.
 * @returns the matching glyph element.
 */
export function NavGlyph({ name, ...props }: NavGlyphProps & { name: NavGlyphName }) {
  switch (name) {
    case 'task-center': return <TaskCenterGlyph {...props} />
    case 'task-board': return <TaskBoardGlyph {...props} />
    case 'context-insight': return <ContextInsightGlyph {...props} />
    case 'bot-team': return <BotTeamGlyph {...props} />
    case 'plugins': return <PluginsGlyph {...props} />
    case 'settings': return <SettingsGlyph {...props} />
    case 'achievements': return <AchievementsGlyph {...props} />
    case 'workspace': return <WorkspaceGlyph {...props} />
  }
}
