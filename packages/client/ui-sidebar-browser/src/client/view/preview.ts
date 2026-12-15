/** Build an inert view of the visible frame without copying form data or resource URLs. */
const privateFields = [
  'input', 'textarea', 'select', 'option', 'output', '[contenteditable]', '[data-private]',
  '[autocomplete]', '[role~="textbox" i]', '[role~="searchbox" i]', '[role~="combobox" i]',
  '[role~="spinbutton" i]', '[aria-private]', '[aria-valuetext]',
].join(',')

const paint = [
  'background-color', 'color', 'border-radius', 'border-width', 'border-style', 'border-color',
  'font-family', 'font-size', 'font-weight', 'font-style', 'line-height', 'letter-spacing',
  'text-align', 'text-transform', 'white-space', 'padding', 'direction',
]

/** The flat export cannot reproduce filters, masks or clipping applied to a whole subtree. */
function hasPaintEffect(element: Element, style: CSSStyleDeclaration, view: Window): boolean {
  for (let node: Element | null = element; node; node = node.parentElement) {
    const current = node === element ? style : view.getComputedStyle(node)
    if ([current.filter, current.clipPath, current.maskImage, current.getPropertyValue('-webkit-mask-image')]
      .some(value => value && value !== 'none')) return true
  }
  return false
}

/**
 * Capture visible text controls and their computed boxes for the export canvas. All other text,
 * attributes, pseudo-elements and replaced content stay in the frame.
 * @param viewportId - the current tab's mounted browser viewport.
 * @param selection - require a supported control inside the final selection.
 * @returns an inert image source, or nothing when manual cropping is required.
 */
export function previewSource(viewportId: string, selection?: { x: number; y: number; width: number; height: number }): string | undefined {
  try {
    const frame = document.getElementById(viewportId)?.querySelector<HTMLIFrameElement>(':scope > iframe[data-sidebar-browser-frame]')
    const page = frame?.contentDocument
    const view = page?.defaultView
    if (!page?.body || !view || page.readyState !== 'complete' || page.designMode === 'on'
      || !/^https?:$/u.test(page.location.protocol) || page.location.origin !== window.location.origin) return
    const { innerWidth: width, innerHeight: height } = view
    if (!width || !height) return
    const surface = document.createElement('div')
    surface.style.cssText = 'position:relative;overflow:hidden;width:100%;height:100%;background:white'
    const background = view.getComputedStyle(page.body).backgroundColor
    if (background !== 'rgba(0, 0, 0, 0)') surface.style.backgroundColor = background
    let found = false
    for (const element of page.querySelectorAll(`button,a[href],summary,${privateFields}`)) {
      const masked = element.closest(privateFields) !== null
      const rect = element.getBoundingClientRect()
      const style = view.getComputedStyle(element)
      if (!rect.width || !rect.height || rect.right <= 0 || rect.bottom <= 0 || rect.left >= width || rect.top >= height
        || style.visibility !== 'visible') continue
      const box = document.createElement(masked || element.localName !== 'button' ? 'div' : 'button')
      box.style.cssText = 'position:absolute;box-sizing:border-box;overflow:hidden'
      Object.assign(box.style, { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` })
      if (masked) {
        box.style.backgroundColor = 'gray'
        box.style.zIndex = '1'
      } else {
        const security = style.getPropertyValue('-webkit-text-security')
        if (element.namespaceURI !== 'http://www.w3.org/1999/xhtml' || element.childElementCount || element.shadowRoot
          || element.closest('[hidden],[aria-hidden="true" i]') || element.checkVisibility?.({ opacityProperty: true }) === false
          || !element.textContent?.trim() || (security !== '' && security !== 'none')
          || hasPaintEffect(element, style, view)
          || style.transform !== 'none' || style.backgroundImage !== 'none'
          || page.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2) !== element) continue
        for (const property of paint) box.style.setProperty(property, style.getPropertyValue(property))
        box.style.margin = '0'
        box.textContent = element.textContent
        if (!selection || (selection.x < rect.right && selection.y < rect.bottom
          && selection.x + selection.width > rect.left && selection.y + selection.height > rect.top)) found = true
      }
      surface.append(box)
    }
    if (!found) return
    const markup = new XMLSerializer().serializeToString(surface)
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><foreignObject width="100%" height="100%">${markup}</foreignObject></svg>`
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
  } catch {
    // A navigation can revoke frame access between DOM reads.
    return undefined
  }
}
