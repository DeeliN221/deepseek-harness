/** Shared language, wrapping, and clipboard controls for code cards. */
import {
  IconCheckOutlineRegular, IconCopyOutlineRegular, IconNowrapFillRegular, IconWrapFillRegular,
} from './icons/index.tsx'
import { Tooltip } from './Tooltip.tsx'
import { supportsHighlighting } from './markdown/highlight.ts'
import css from './CodeCard.module.css'

/** Localized language fallback and wrapping actions supplied by the card owner. */
export interface CodeToolbarLabels {
  /** Title for an absent or unsupported language. */
  codeLabel: string
  /** Action that enables wrapping. */
  wrapLabel: string
  /** Action that preserves source columns with horizontal scrolling. */
  unwrapLabel: string
}

/** Display state and callbacks for a code card's toolbar. */
interface CodeToolbarProps {
  /** Language id; an unknown or absent one shows the localized fallback. */
  lang?: string | undefined
  /** Secondary source description, such as a read window's file path. */
  title?: string | undefined
  /** Owner status text at the end of the row, such as a save state. */
  status?: string | undefined
  /** Whether `status` announces its changes politely; the owner supplies the text. */
  statusLive?: boolean | undefined
  labels: CodeToolbarLabels
  /** Copy action labels; required only with `onCopy`. */
  copyLabel?: string | undefined
  /** Copy confirmation label; required only with `onCopy`. */
  copiedLabel?: string | undefined
  /** Whether the copy action just succeeded. */
  copied?: boolean | undefined
  wrapped: boolean
  /** Omitted when the owner offers no copy action, as for an editing surface. */
  onCopy?: (() => void) | undefined
  onWrap?: (() => void) | undefined
}

/**
 * Render a language label and keyboard-accessible icon actions with tooltips.
 * @param props - Localized labels, current state, and card-owned actions.
 * @returns The shared code-card header.
 */
export function CodeToolbar({
  lang, title, status, statusLive, labels, copyLabel, copiedLabel, copied = false, wrapped, onCopy, onWrap,
}: CodeToolbarProps) {
  const wrapLabel = wrapped ? labels.unwrapLabel : labels.wrapLabel
  // One action object keeps the optional label pair and its callback narrowed together.
  const copy = onCopy === undefined || copyLabel === undefined || copiedLabel === undefined
    ? undefined
    : { run: onCopy, label: copied ? copiedLabel : copyLabel, copied }
  return (
    <div className={css.header} data-code-block-banner>
      <div className={css.heading}>
        <span className={css.language}>{supportsHighlighting(lang) ? lang : labels.codeLabel}</span>
        {title !== undefined && <span className={css.title} title={title}>{title}</span>}
      </div>
      <div className={css.actions}>
        {status !== undefined && <span className={css.status} role={statusLive === true ? 'status' : undefined}>{status}</span>}
        {onWrap !== undefined && <Tooltip label={wrapLabel} side="top" portal>
          <button type="button" className={css.action} aria-label={labels.wrapLabel} aria-pressed={wrapped} onClick={onWrap}>
            {wrapped ? <IconNowrapFillRegular size={14} /> : <IconWrapFillRegular size={14} />}
          </button>
        </Tooltip>}
        {copy !== undefined && <Tooltip label={copy.label} side="top" portal>
          <button type="button" className={css.action} aria-label={copy.label} onClick={copy.run}>
            {copy.copied ? <IconCheckOutlineRegular size={14} /> : <IconCopyOutlineRegular size={14} />}
          </button>
        </Tooltip>}
      </div>
    </div>
  )
}
