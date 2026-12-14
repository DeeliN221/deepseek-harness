/** Prepare a print-only document from the rendered Markdown and its SVG diagrams. */

const PLANTUML = '.dsh-plantuml-block'
const READY_PLANTUML = `${PLANTUML}[data-state="ready"] .dsh-plantuml-canvas svg`
const PLANTUML_FENCE = '[data-document-plantuml]'
const MERMAID_IMAGE = '[data-document-mermaid="ready"]'
const DIAGRAM_TIMEOUT_MS = 25_000

/** Turn any abort reason or thrown value into the Error a promise rejection requires. */
function errorOf(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error(String(reason))
}

/** Print outcomes that need distinct recovery instructions in the preview. */
export type MarkdownPrintResult = 'printed' | 'diagram-error' | 'plantuml-unavailable' | 'print-error'

const PRINT_STYLE = `
@page { margin: 16mm; }
html { color-scheme: light; }
body { margin: 0; color: #171717; background: white; font: 11pt/1.5 system-ui, sans-serif; overflow-wrap: anywhere; }
h1, h2, h3, h4, h5, h6 { line-height: 1.2; break-after: avoid; }
a { color: #174590; }
pre { white-space: pre-wrap; padding: 0.5em; border: 1px solid #ccc; }
pre, code { font-family: ui-monospace, monospace; }
pre span { color: inherit !important; background: transparent !important; }
blockquote { margin-inline: 0; padding-inline-start: 1em; border-inline-start: 2px solid #aaa; }
table { width: 100%; border-collapse: collapse; }
th, td { border: 1px solid #ccc; padding: 0.25em 0.5em; text-align: start; }
tr { break-inside: avoid; }
img { max-width: 100%; max-height: 235mm; object-fit: contain; break-inside: avoid; }
img[data-print-diagram], img[data-document-mermaid] { display: block; margin: 0.8em auto; print-color-adjust: exact; }
[data-document-frontmatter] { border: 1px solid #ccc; padding: 0.5em; break-inside: avoid; }
dd { white-space: pre-wrap; }
.katex-html, [data-code-block-banner], [hidden] { display: none !important; }
`

function waitForDiagrams(source: HTMLElement, signal: AbortSignal): Promise<MarkdownPrintResult | 'ready'> {
  return new Promise((resolve, reject) => {
    const stop = () => {
      observer.disconnect()
      clearTimeout(timeout)
      signal.removeEventListener('abort', abort)
    }
    const abort = () => { stop(); reject(errorOf(signal.reason)) }
    const finish = (result: MarkdownPrintResult | 'ready') => { stop(); resolve(result) }
    const check = () => {
      if (source.querySelector(`[data-document-mermaid="error"], ${PLANTUML}[data-state="error"]`) !== null) {
        finish('diagram-error')
        return
      }
      const plantumlReady = Array.from(source.querySelectorAll(PLANTUML_FENCE)).every(fence => fence.querySelector(READY_PLANTUML) !== null)
      if (plantumlReady && source.querySelector('[data-document-mermaid="loading"]') === null) finish('ready')
    }
    const observer = new MutationObserver(check)
    const timeout = setTimeout(() => {
      const pluginMissing = source.querySelector(`${PLANTUML_FENCE}:not(:has(${PLANTUML}))`) !== null
      if (pluginMissing) finish('plantuml-unavailable')
      else finish('diagram-error')
    }, DIAGRAM_TIMEOUT_MS)
    signal.addEventListener('abort', abort, { once: true })
    observer.observe(source, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-state', 'data-document-mermaid'] })
    if (signal.aborted) abort()
    else check()
  })
}

function copyMarkdown(source: HTMLElement, target: Document): void {
  const copy = target.importNode(source, true)
  const plants = source.querySelectorAll(PLANTUML)
  for (const [index, block] of Array.from(copy.querySelectorAll(PLANTUML)).entries()) {
    const diagram = block.querySelector<SVGSVGElement>('.dsh-plantuml-canvas svg')
    if (diagram === null) continue
    const image = target.createElement('img')
    const original = plants[index]
    if (original !== undefined) image.style.backgroundColor = getComputedStyle(original).backgroundColor
    image.dataset.printDiagram = ''
    image.src = `data:image/svg+xml,${encodeURIComponent(new XMLSerializer().serializeToString(diagram))}`
    block.replaceWith(image)
  }
  for (const element of copy.querySelectorAll('[data-dsh-plantuml-hidden], [data-code-block-banner], button:not(:has(img))')) {
    element.remove()
  }
  for (const button of copy.querySelectorAll('button:has(img)')) button.replaceWith(...button.childNodes)
  for (const image of copy.querySelectorAll('img')) {
    image.loading = 'eager'
    // The preview may be hosted under a URL prefix. Resolve before changing documents.
    const src = image.getAttribute('src')
    if (src !== null) image.src = new URL(src, source.baseURI).href
  }
  target.body.replaceChildren(copy)
}

function requestPrint(view: Window, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = () => { stop(); resolve() }
    const abort = () => { stop(); reject(errorOf(signal.reason)) }
    const stop = () => {
      view.removeEventListener('afterprint', finish)
      signal.removeEventListener('abort', abort)
    }
    view.addEventListener('afterprint', finish, { once: true })
    signal.addEventListener('abort', abort, { once: true })
    try {
      view.focus()
      view.print()
    } catch (error) {
      stop()
      reject(errorOf(error))
    }
  })
}

/**
 * Print the complete preview in an isolated document. The caller owns cancellation on unmount or reload.
 * @param source - The settled Markdown preview root.
 * @param title - Suggested document title in the print dialog.
 * @param signal - Cancels preparation and removes the temporary frame.
 * @returns The print dialog outcome, or a preparation failure. Aborted exports reject.
 */
export async function printMarkdown(source: HTMLElement, title: string, signal: AbortSignal): Promise<MarkdownPrintResult> {
  const ready = await waitForDiagrams(source, signal)
  if (ready !== 'ready') return ready
  signal.throwIfAborted()
  const frame = source.ownerDocument.createElement('iframe')
  frame.dataset.markdownPrint = ''
  frame.setAttribute('aria-hidden', 'true')
  frame.tabIndex = -1
  frame.style.cssText = 'position:fixed; width:1px; height:1px; border:0; opacity:0; pointer-events:none;'
  source.ownerDocument.body.append(frame)
  try {
    const target = frame.contentDocument
    const view = frame.contentWindow
    if (target === null || view === null) return 'print-error'
    target.title = title
    const style = target.createElement('style')
    style.textContent = PRINT_STYLE
    target.head.append(style)
    copyMarkdown(source, target)
    const images = Array.from(target.images, async (image) => {
      try {
        await image.decode()
        return true
      } catch {
        return !image.matches(`[data-print-diagram], ${MERMAID_IMAGE}`)
      }
    })
    // A remote Markdown image can stall independently of the diagrams.
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)])
    const decoded = await new Promise<boolean>((resolve) => {
      const finish = (result: boolean) => { deadline.removeEventListener('abort', timedOut); resolve(result) }
      const timedOut = () => { finish(false) }
      deadline.addEventListener('abort', timedOut, { once: true })
      void Promise.all(images).then((results) => { finish(results.every(Boolean)) })
    })
    signal.throwIfAborted()
    if (!decoded) return 'diagram-error'
    await requestPrint(view, signal)
    return 'printed'
  } catch (error) {
    if (signal.aborted) throw error
    return 'print-error'
  } finally {
    frame.remove()
  }
}
