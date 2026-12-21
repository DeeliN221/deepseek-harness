/** Markdown fence adapters for the local Mermaid renderer and the PlantUML plugin. */
import { useEffect, useId, useState } from 'react'
import type { ReactNode } from 'react'
import { FenceCodeBlock, FenceMathBlock } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { MarkdownDelegateFenceInfo, MarkdownLabels } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { LoadingIndicator } from '../LoadingIndicator.tsx'
import css from './MarkdownBody.module.css'
import type {} from './locales.ts'
import type { MermaidImage } from './mermaid.ts'

type Translate = PropsLocale<'documentMarkdown'>['t']
type MermaidResult = { readonly code: string; readonly image: MermaidImage | undefined }

function MermaidDiagram({ code, t }: { code: string; t: Translate }): ReactNode {
  const id = `dsh-mermaid-${useId().replaceAll(/[^a-zA-Z0-9_-]/gu, '-')}`
  const [result, setResult] = useState<MermaidResult>()
  useEffect(() => {
    let active = true
    void import('./mermaid.ts').then(module => module.renderMermaid(id, code)).then(
      (image) => { if (active) setResult({ code, image }) },
      () => { if (active) setResult({ code, image: undefined }) },
    )
    return () => { active = false }
  }, [code, id])
  if (result?.code !== code) {
    return <div data-document-mermaid="loading"><LoadingIndicator inline label={t('diagram.loading')} /></div>
  }
  if (result.image === undefined) {
    return <div data-document-mermaid="error">
      <p role="alert">{t('diagram.mermaidError')}</p>
      <pre>{code}</pre>
    </div>
  }
  const { url, widthEm } = result.image
  return <img data-document-mermaid="ready" className={css.diagram} src={url}
    style={{ width: widthEm === undefined ? undefined : `${widthEm}em` }} alt={t('diagram.mermaid')} />
}

/**
 * Render settled diagram fences as SVG, keeping the normal code block for PlantUML's plugin.
 * @param fence - Markdown parser's code fence.
 * @param labels - Shared code-block labels.
 * @param t - Markdown preview translations.
 * @returns A diagram, TeX block, or ordinary fenced source.
 */
export function renderDiagramFence(fence: MarkdownDelegateFenceInfo, labels: MarkdownLabels['code'], t: Translate): ReactNode {
  const { lang, code, streaming } = fence
  if (!streaming && lang === 'mermaid') return <MermaidDiagram code={code} t={t} />
  if (!streaming && lang === 'math') return <FenceMathBlock code={code} />
  const block = <FenceCodeBlock lang={lang} code={code} streaming={streaming} labels={labels} />
  if (!streaming && /^(?:plantuml(?:-svg|-png|-txt)?|puml|uml|iuml|pu|wsd)$/u.test(lang)) {
    return <div key={code} data-document-plantuml>{block}</div>
  }
  return block
}
