---
description: "How the agent keeps historical attachments available by reference and retries oversized model requests."
kind: "package-reference"
---

# @deepseek-ai/dsh-compaction-image-offload

English | [中文](README.zh.md)

## Summary

The agent sends new images to the model and keeps the originals in attachment storage. Before the next step, images preceding the latest assistant reply become text references, even during a sequence of tool calls. An authorized tool can read the image again. Other uploaded files already reach the model as text references on the first request.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The shipped `dsh` base mounts this plugin without configuration. It applies the same rule to uploaded images and tool results. A failed attempt leaves unanswered images available unless the adapter requests image offload or the server rejects the payload with HTTP 413. Either limit can prevent the first view.

### Minimal configuration

```yaml
- name: '@deepseek-ai/dsh-compaction-image-offload'
```

### What you can observe

Each decision appends one `image/offload` event identifying the selected occurrences by current message-event sequence and zero-based image index within the message. The message events and surface node identities remain unchanged. An agent retry follows a fresh `request/header` identifying a new message series. Summary retries remain inside the same compaction bracket.

### Failures and recovery

For `IMAGE_OFFLOAD_REQUIRED` with `offloadImages`, the plugin selects that many retained input images in request order. For HTTP 413 it replaces all remaining input images in the request with references and retries once. If no image remains, ordinary error handling applies. Neither repair spends the provider retry budget. Cancellation before recording leaves the selection unchanged. Cancellation after recording stops the retry and preserves the references.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This package owns the event declaration, reference validation, immutable image projection, selection, and retry policy. It registers `imageOffloadProjection` with Session before accepting image-offload events. The same browser-safe definition is exported from `./projection` for detached replay; the installed format catalog assembles it for offline readers. Missing registration rejects live restore, and unloading a used definition blocks further message derivation. Token measurement folds the same selections without replacement shadow prices.

Summary failures use the synchronous `compaction/summary-error` waterfall. The plugin selects only the supplied summary region and returns true after recording an omission. The compaction backend re-derives and re-prices that region before retrying; each retry omits additional retained occurrences, so recovery ends when none remain. Cancellation and unrelated selection changes reject the summary. Recorded omissions survive later failure or cancellation.

The pure projection rejects invalid or repeated image references before Session commits the event, and this executor retains no separate mutable offload state.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [compaction seam](../compaction/README.md) — the neighboring summary and text-pruning operations.
- [compaction-tool-result-pruner](../compaction-tool-result-pruner/README.md) — the sibling executor that trims tool outputs while preserving image selections.
- [dsh-llm](../../llm/llm/README.md) — `ImageBlock.offloaded`, `IMAGE_OFFLOAD_REQUIRED`, and the placeholder projection.
- [llm-deepseek adapter](../../llm/llm-deepseek/README.md) and [llm-pi-ai adapter](../../llm/llm-pi-ai/README.md) — the route budgets that report offload counts.

-----

<a id="model-experience"></a>
## Model Experience

### Offloaded request images

#### What the model sees

Every selected image occurrence reaches the model as placeholder text (`offloadedImageText`) naming the attachment and its available read-only path; unselected occurrences stay images. Selections persist across requests. A new tool read may introduce a new occurrence of the same attachment without restoring the old one.

#### Token effect

An offloaded occurrence costs its placeholder text instead of visual tokens. The token meter applies the logged selections when pricing each node. Reference-only heuristic counts exclude offload metadata.

#### KV Cache effect

A selection turns earlier images into placeholder text, so provider cache reuse ends at the first changed image for that request. The selected occurrences remain omitted afterwards.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Offloaded images never return automatically** — a larger budget, a larger route, or compaction lowering the total leaves the marks in place; recovery is the read-only path in the placeholder.
- **An oversized first request can still fail.** If the text and references alone exceed the limit, the caller must reduce the request.
- **A standalone summary can precede the next step.** It may still include recent images. Recovery on rejection is limited to the selected span.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

This Dev Note is non-authoritative working context: notes for maintainers and open questions. Shipped behavior and accepted rationale live in the sections above and the package code.

- The route-local byte checks that produce `IMAGE_OFFLOAD_REQUIRED` are provisional: once the provider reports uncacheable images itself, the adapters map that report to a count and this executor stays as it is.

</details>
