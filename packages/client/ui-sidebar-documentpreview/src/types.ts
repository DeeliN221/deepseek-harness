/** Document preview configuration and selection questions shared by Host and Client. */
import type { Volatile } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-typert-protocol'

/** One selection and up to six preceding exchanges from its temporary conversation. */
export interface DocumentQuestion {
  readonly selection: string
  readonly path?: string
  readonly nearby?: string
  readonly includeSession?: boolean
  readonly question: string
  readonly history: readonly { readonly question: string; readonly answer: string }[]
}

/** Provisional Markdown chunks followed by a single complete answer. */
export type SelectionFrame = { delta: string } | { answer: string }

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** The selected model could not provide a complete text answer. */
    'document-preview/unavailable': {}
  }
}

/** Retained PDF limits; pending conversions share cancellation by reader lifetime. */
export interface OfficeLimits {
  /** Maximum retained completed PDFs. */
  maxCachedEntries: number
  /** Maximum retained PDF bytes, counted by each binary buffer's byteLength. */
  maxCachedBytes: number
  /** Maximum unsettled Host conversion RPCs, including cancellation teardown. */
  maxPending: number
  /** Maximum readers including source and renderer metadata lookups. */
  maxReaders: number
}

/** Browser spreadsheet parser and dense cell allocation limits. */
export interface ExcelLimits {
  /** Maximum source file bytes. */
  maxBytes: number
  /** Maximum combined rectangular cell area across worksheets. */
  maxCells: number
  /** Maximum parser Worker lifetime in milliseconds. */
  timeoutMs: number
}

/** Preview limits; the browser receives each object through its synced Config and reads it once when the plugin activates. */
export interface DocumentPreviewConfig {
  /** Transient Office conversion reuse within one Client connection. */
  office: Volatile<OfficeLimits>
  /** Browser spreadsheet parser limits. */
  excel: Volatile<ExcelLimits>
  /** Show code in the read-only CodeMirror editor instead of the default code body; the browser observes changes without reloading. */
  newFilePreview: Volatile<boolean>
}
