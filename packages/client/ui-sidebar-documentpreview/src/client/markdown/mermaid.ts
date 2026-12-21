/** Browser-only Mermaid renderer, loaded when a settled file contains a Mermaid fence. */
import mermaid from 'mermaid'

mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', htmlLabels: false, suppressErrorRendering: true })

/** Rendered image and its preferred width in Markdown body ems, when a viewBox is available. */
export interface MermaidImage {
  readonly url: string
  readonly widthEm?: number
}

/**
 * Render a diagram into an SVG image URL. The image runs in the browser's SVG image context.
 * @param id - Unique, CSS-safe diagram id.
 * @param code - Authored Mermaid source.
 * @returns The image and preferred width. Invalid diagrams reject.
 */
export async function renderMermaid(id: string, code: string): Promise<MermaidImage> {
  const { svg } = await mermaid.render(id, code)
  const url = `data:image/svg+xml,${encodeURIComponent(svg)}`
  const root = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement
  const viewBox = root.getAttribute('viewBox')?.trim().split(/[\s,]+/u).map(Number)
  if (viewBox?.length !== 4 || !viewBox.every(Number.isFinite)) return { url }
  const [, , width = 0, height = 0] = viewBox
  if (width <= 0 || height <= 0) return { url }
  // Match Mermaid's default 16px scale to Markdown body text, retaining authored font size differences.
  return { url, widthEm: width / 16 }
}
