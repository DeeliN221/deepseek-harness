/** Browser-only Mermaid renderer, loaded when a settled file contains a Mermaid fence. */
import mermaid from 'mermaid'

mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', htmlLabels: false, suppressErrorRendering: true })

/**
 * Render a diagram into an SVG image URL. The image runs in the browser's SVG image context.
 * @param id - Unique, CSS-safe diagram id.
 * @param code - Authored Mermaid source.
 * @returns The SVG image URL. Invalid diagrams reject.
 */
export async function renderMermaid(id: string, code: string): Promise<string> {
  const { svg } = await mermaid.render(id, code)
  return `data:image/svg+xml,${encodeURIComponent(svg)}`
}
