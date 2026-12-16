/** Preview and local screenshot selection. Only the confirmed PNG leaves this view. */
import { useCallback, useRef, useState } from 'react'
import type { PointerEvent, ReactNode } from 'react'
import { Button, IconCloseOutlineRegular, IconScreenshotOutlineRegular, IconShieldOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { BrowserBodyProps } from './BrowserBody.tsx'
import { previewSource } from './preview.ts'
import css from './Browser.module.css'

type Point = { x: number; y: number }

function point(event: PointerEvent<HTMLCanvasElement>): Point {
  const canvas = event.currentTarget
  const rect = canvas.getBoundingClientRect()
  return {
    x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
    y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)),
  }
}

/**
 * Round both edges inward so no adjacent pixel is included.
 * @param a - start in normalized image coordinates.
 * @param b - end in normalized image coordinates.
 * @param image - source dimensions in pixels.
 * @returns the selected pixels or nothing for an empty selection.
 */
export function cropBounds(a: Point, b: Point, image: Pick<HTMLCanvasElement, 'width' | 'height'>) {
  const x = Math.ceil(Math.min(a.x, b.x) * image.width)
  const y = Math.ceil(Math.min(a.y, b.y) * image.height)
  const width = Math.floor(Math.max(a.x, b.x) * image.width) - x
  const height = Math.floor(Math.max(a.y, b.y) * image.height) - y
  return width > 0 && height > 0 ? { x, y, width, height } : undefined
}

/** Mask private areas and review a single crop before attaching it. */
export function Crop({ t, attach, close, sourceUrl, viewportId }: Pick<BrowserBodyProps, 't'> & {
  viewportId: string
  sourceUrl: string | undefined
  attach: (file: File) => boolean
  close: () => void
}): ReactNode {
  const generation = useRef(0)
  const source = useRef<HTMLCanvasElement | null>(null)
  const preview = useRef<HTMLCanvasElement>(null)
  const [mode, setMode] = useState(sourceUrl ? 'loading' : 'manual')
  const ready = mode === 'preview' || mode === 'local'
  const mountSource = useCallback((canvas: HTMLCanvasElement | null) => {
    source.current = canvas
    if (!canvas || !sourceUrl) return
    const token = ++generation.current
    const image = new Image()
    image.onload = () => {
      if (token !== generation.current || canvas !== source.current) return
      try {
        canvas.width = image.naturalWidth
        canvas.height = image.naturalHeight
        const context = canvas.getContext('2d')
        if (context) {
          context.drawImage(image, 0, 0)
          context.getImageData(0, 0, 1, 1)
          setMode('preview')
          return
        }
      } catch {
        // Some engines disallow reading a canvas containing an SVG foreignObject.
        canvas.width = 0
      }
      setMode('manual')
    }
    image.onerror = () => {
      if (token === generation.current && canvas === source.current) setMode('manual')
    }
    image.src = sourceUrl
  }, [sourceUrl])
  const [masking, setMasking] = useState(false)
  const [error, setError] = useState(false)
  const [file, setFile] = useState<File>()
  const [drag, setDrag] = useState<{ id: number; a: Point; b: Point }>()
  const load = async (image: File): Promise<void> => {
    const token = ++generation.current
    setMode('loading')
    setMasking(false)
    setFile(undefined)
    setDrag(undefined)
    setError(false)
    try {
      const bitmap = await createImageBitmap(image)
      try {
        const canvas = source.current
        if (!canvas || token !== generation.current) return
        canvas.width = bitmap.width
        canvas.height = bitmap.height
        const context = canvas.getContext('2d')
        if (!context) { setMode('manual'); setError(true); return }
        context.drawImage(bitmap, 0, 0)
        setMode('local')
      } finally { bitmap.close() }
    } catch {
      if (token === generation.current) { setMode('manual'); setError(true) }
    }
  }
  const finish = (event: PointerEvent<HTMLCanvasElement>): void => {
    if (drag?.id !== event.pointerId) return
    setDrag(undefined)
    const canvas = event.currentTarget
    const end = point(event)
    if (masking) {
      const context = canvas.getContext('2d')
      if (!context) { setError(true); return }
      // Cover every touched pixel, including both fractional edges.
      const left = Math.floor(Math.min(drag.a.x, end.x) * canvas.width)
      const top = Math.floor(Math.min(drag.a.y, end.y) * canvas.height)
      context.fillStyle = 'gray'
      context.fillRect(left, top, Math.ceil(Math.max(drag.a.x, end.x) * canvas.width) - left,
        Math.ceil(Math.max(drag.a.y, end.y) * canvas.height) - top)
      setMasking(false)
      return
    }
    const bounds = cropBounds(drag.a, end, canvas)
    const out = preview.current
    if (!bounds || !out) return
    if (mode === 'preview' && previewSource(viewportId, bounds) !== sourceUrl) {
      // Navigation, scrolling and layout changes invalidate the original coordinate map.
      setMode('manual')
      return
    }
    const { x, y, width, height } = bounds
    out.width = width
    out.height = height
    const context = out.getContext('2d')
    if (!context) { setError(true); return }
    context.drawImage(canvas, x, y, width, height, 0, 0, width, height)
    const token = generation.current
    out.toBlob((blob) => {
      if (token !== generation.current || out !== preview.current) return
      if (blob === null) setError(true)
      else setFile(new File([blob], 'selection.png', { type: 'image/png' }))
    }, 'image/png')
  }
  const confirm = useCallback((): void => {
    if (file && attach(file)) close()
    else setError(true)
  }, [file, attach, close])
  const reselect = useCallback(() => { setFile(undefined); setError(false) }, [])
  const live = mode === 'preview' && !file
  const picker = <input type="file" aria-label={t('crop.pick')} accept="image/png,image/jpeg,image/webp" onChange={(event) => {
    const image = event.currentTarget.files?.[0]
    event.currentTarget.value = ''
    if (image) void load(image)
  }} />
  return <section className={live ? css.liveCrop : css.crop} aria-label={t('crop')}>
    {mode === 'loading' && <p role="status">{t('loading')}</p>}
    {mode === 'manual' && <p role="status">{t('crop.manual')}</p>}
    {live && <p className={css.hint}>{t('crop.preview')}</p>}
    {mode === 'preview'
      ? !live && <details className={css.localPick}><summary>{t('crop.pick')}</summary>{picker}</details>
      : <label>{t('crop.pick')}{picker}</label>}
    {mode === 'local' && <div><label><input type="checkbox" checked={masking} onChange={(event) => {
      generation.current++
      setFile(undefined)
      setDrag(undefined)
      setMasking(event.currentTarget.checked)
    }} />{t('crop.mask')}</label></div>}
    <div className={css.sheet} hidden={!ready || (mode === 'preview' && !!file)}>
      <canvas ref={mountSource} aria-label={t(mode === 'preview' ? 'crop.preview' : 'crop.pick')} onPointerDown={(event) => {
        if (!ready || !event.isPrimary || event.button !== 0) return
        generation.current++
        setFile(undefined)
        setError(false)
        event.currentTarget.setPointerCapture(event.pointerId)
        setDrag({ id: event.pointerId, a: point(event), b: point(event) })
      }} onPointerMove={(event) => {
        if (drag?.id === event.pointerId) setDrag({ ...drag, b: point(event) })
      }} onPointerUp={finish} onLostPointerCapture={() => { setDrag(undefined) }} />
      {drag && <span style={{ left: `${100 * Math.min(drag.a.x, drag.b.x)}%`, top: `${100 * Math.min(drag.a.y, drag.b.y)}%`,
        width: `${100 * Math.abs(drag.a.x - drag.b.x)}%`, height: `${100 * Math.abs(drag.a.y - drag.b.y)}%` }} />}
    </div>
    <canvas hidden={!file} ref={preview} aria-label={t('crop.review')} />
    {file && <p className={css.privacy}><IconShieldOutlineRegular size={16} />{t('crop.review')}</p>}
    {error && <p role="alert">{t('crop.error')}</p>}
    <div className={css.cropActions} hidden={live}>
      <Tooltip label={t('crop.cancel')}>
        <Button aria-label={t('crop.cancel')} onClick={close}><IconCloseOutlineRegular size={16} /></Button>
      </Tooltip>
      {mode === 'preview' && file && <Tooltip label={t('crop')}>
        <Button aria-label={t('crop')} onClick={reselect}><IconScreenshotOutlineRegular size={16} /></Button>
      </Tooltip>}
      <Button variant="primary" disabled={!file} onClick={confirm}>{t('crop.add')}</Button>
    </div>
  </section>
}
