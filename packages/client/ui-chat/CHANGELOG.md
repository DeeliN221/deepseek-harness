# Changelog

## Unreleased

### `@deepseek-ai/dsh-client-ui-chat`

- Keep the retained history anchor on the reader's position: a delivered scroll the view did not write re-bases the anchor instead of being compensated away, the retained offset is measured from the mounted row rather than from the stored sample, and the one-shot prepend anchor follows reader movement too. Readers that leave the follow band stop following new content immediately.
- Fold intermediate commentary, assistant replies, and tool progress by default for completed OpenAI-format provider Turns once `turn-process` establishes a reliable `answerAnchorSeq` / `answerStep` final answer, while keeping the final answer expanded and allowing manual expansion via `TurnProcessNodeView`.
- Keep OpenAI-format Turns expanded during streaming, on failure/interruption (`error`, `aborted`, `interrupted`), and when no reliable final answer boundary (`answerAnchorSeq === null`) exists.
- Preserve existing DeepSeek reasoning and `foldedReplies` defaults without regression by excluding DeepSeek routes and models from OpenAI-format auto-folding.
