/** Browser-safe session projection vocabulary for async dispatch. */
declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** Historical selection exposed to older clients. Web submissions ignore this value. */
    asyncDispatch: boolean
  }
}
declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Historical selection saved for the next submission. */
    'conversation/async-dispatch-selected': { enabled: boolean }
    /** Historical preference recorded at human input admission. */
    'conversation/async-dispatch-admitted': { enabled: boolean }
  }
}
export {}
