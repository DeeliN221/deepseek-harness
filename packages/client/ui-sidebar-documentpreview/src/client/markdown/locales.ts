/** Markdown implementation labels and primitive chrome. */
export const zh = {
  'viewer.label': 'Markdown',
  'summary.title': '上下文摘要',
  'summary.expired': '此预览已失效，重新加载页面后不再保留之前窗口打开的内容',
  'code.copy': '复制',
  'code.copied': '已复制',
  'footnotes': '脚注',
  'diagram.loading': '正在渲染图表',
  'diagram.mermaid': 'Mermaid 图表',
  'diagram.mermaidError': 'Mermaid 渲染失败，请检查图表源码',
  'export.pdf': '导出 PDF',
  'export.preparing': '正在准备 PDF',
  'export.readError': '文档未读完，请在预览中重试读取',
  'export.diagramError': '图表未能渲染，请检查预览中的图表后重试',
  'export.plantumlUnavailable': '请启用 PlantUML 插件后重试',
  'export.printError': '无法打开打印窗口，请重试',
} satisfies Record<string, string>

/** Markdown namespace keys. */
export type MarkdownPreviewKey = keyof typeof zh

/** English labels, paired with the Chinese key set. */
export const en = {
  'viewer.label': 'Markdown',
  'summary.title': 'Context summary',
  'summary.expired': 'This preview is no longer available. Content from a previous window is not kept after reload.',
  'code.copy': 'Copy',
  'code.copied': 'Copied',
  'footnotes': 'Footnotes',
  'diagram.loading': 'Rendering diagram',
  'diagram.mermaid': 'Mermaid diagram',
  'diagram.mermaidError': 'Could not render Mermaid. Check the diagram source.',
  'export.pdf': 'Export PDF',
  'export.preparing': 'Preparing PDF',
  'export.readError': 'Could not read the full document. Retry loading in the preview.',
  'export.diagramError': 'Could not render a diagram. Check the diagrams in the preview and retry.',
  'export.plantumlUnavailable': 'Enable the PlantUML plugin and retry.',
  'export.printError': 'Could not open the print dialog. Try again.',
} satisfies Record<MarkdownPreviewKey, string>

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Markdown document renderer and its code/footnote controls. */
    documentMarkdown: MarkdownPreviewKey
  }
}

/** Japanese copy, checked against the English keys. */
export const ja = {
  'viewer.label': 'Markdown',
  'summary.title': 'コンテキストの要約',
  'summary.expired': 'このプレビューは利用できなくなりました。以前のウィンドウで開いた内容は再読み込み後に保持されません。',
  'code.copy': 'コピー',
  'code.copied': 'コピーしました',
  'footnotes': '脚注',
  'diagram.loading': '図を描画しています',
  'diagram.mermaid': 'Mermaid 図',
  'diagram.mermaidError': 'Mermaid を描画できませんでした。図のソースを確認してください。',
  'export.pdf': 'PDF をエクスポート',
  'export.preparing': 'PDF を準備しています',
  'export.readError': '文書全体を読み込めませんでした。プレビューで再試行してください。',
  'export.diagramError': '図を描画できませんでした。プレビューで図を確認して再試行してください。',
  'export.plantumlUnavailable': 'PlantUML プラグインを有効にして再試行してください。',
  'export.printError': '印刷ダイアログを開けませんでした。再試行してください。',
} satisfies Record<keyof typeof en, string>

/** Spanish dictionary, checked against the English keys. */
export const es = {
  'viewer.label': 'Markdown',
  'summary.title': 'Resumen del contexto',
  'summary.expired': 'Esta vista previa ya no está disponible. El contenido de una ventana anterior no se conserva al recargar.',
  'code.copy': 'Copiar',
  'code.copied': 'Copiado',
  'footnotes': 'Notas a pie de página',
  'diagram.loading': 'Renderizando diagrama',
  'diagram.mermaid': 'Diagrama Mermaid',
  'diagram.mermaidError': 'No se pudo renderizar Mermaid. Revisa el código del diagrama.',
  'export.pdf': 'Exportar PDF',
  'export.preparing': 'Preparando PDF',
  'export.readError': 'No se pudo leer el documento completo. Reintenta la carga en la vista previa.',
  'export.diagramError': 'No se pudo renderizar un diagrama. Revisa los diagramas en la vista previa y vuelve a intentarlo.',
  'export.plantumlUnavailable': 'Activa el complemento PlantUML y vuelve a intentarlo.',
  'export.printError': 'No se pudo abrir el cuadro de impresión. Vuelve a intentarlo.',
} satisfies Record<keyof typeof en, string>

/** French dictionary, checked against the English keys. */
export const fr = {
  'viewer.label': 'Markdown',
  'summary.title': 'Résumé du contexte',
  'summary.expired': 'Cet aperçu n’est plus disponible. Le contenu d’une fenêtre précédente n’est pas conservé après un rechargement.',
  'code.copy': 'Copier',
  'code.copied': 'Copié',
  'footnotes': 'Notes de bas de page',
  'diagram.loading': 'Rendu du diagramme',
  'diagram.mermaid': 'Diagramme Mermaid',
  'diagram.mermaidError': 'Impossible de rendre le diagramme Mermaid. Vérifiez son code source.',
  'export.pdf': 'Exporter en PDF',
  'export.preparing': 'Préparation du PDF',
  'export.readError': 'Impossible de lire le document entier. Relancez le chargement dans l’aperçu.',
  'export.diagramError': 'Impossible de rendre un diagramme. Vérifiez les diagrammes dans l’aperçu et réessayez.',
  'export.plantumlUnavailable': 'Activez le module PlantUML et réessayez.',
  'export.printError': 'Impossible d’ouvrir la boîte de dialogue d’impression. Réessayez.',
} satisfies Record<keyof typeof en, string>

/** German dictionary, checked against the English keys. */
export const de = {
  'viewer.label': 'Markdown',
  'summary.title': 'Kontextzusammenfassung',
  'summary.expired': 'Diese Vorschau ist nicht mehr verfügbar. Inhalte aus einem früheren Fenster bleiben nach dem Neuladen nicht erhalten.',
  'code.copy': 'Kopieren',
  'code.copied': 'Kopiert',
  'footnotes': 'Fußnoten',
  'diagram.loading': 'Diagramm wird gerendert',
  'diagram.mermaid': 'Mermaid-Diagramm',
  'diagram.mermaidError': 'Mermaid konnte nicht gerendert werden. Prüfen Sie den Diagrammquelltext.',
  'export.pdf': 'PDF exportieren',
  'export.preparing': 'PDF wird vorbereitet',
  'export.readError': 'Das Dokument konnte nicht vollständig gelesen werden. Laden Sie es erneut in der Vorschau.',
  'export.diagramError': 'Ein Diagramm konnte nicht gerendert werden. Prüfen Sie die Diagramme in der Vorschau und versuchen Sie es erneut.',
  'export.plantumlUnavailable': 'Aktivieren Sie das PlantUML-Plug-in und versuchen Sie es erneut.',
  'export.printError': 'Der Druckdialog konnte nicht geöffnet werden. Versuchen Sie es erneut.',
} satisfies Record<keyof typeof en, string>

/** Russian dictionary, checked against the English keys. */
export const ru = {
  'viewer.label': 'Markdown',
  'summary.title': 'Сводка контекста',
  'summary.expired': 'Этот просмотр больше недоступен. Содержимое из предыдущего окна не сохраняется после перезагрузки.',
  'code.copy': 'Копировать',
  'code.copied': 'Скопировано',
  'footnotes': 'Сноски',
  'diagram.loading': 'Подготовка диаграммы',
  'diagram.mermaid': 'Диаграмма Mermaid',
  'diagram.mermaidError': 'Не удалось отобразить Mermaid. Проверьте исходный код диаграммы.',
  'export.pdf': 'Экспортировать PDF',
  'export.preparing': 'Подготовка PDF',
  'export.readError': 'Не удалось прочитать весь документ. Повторите загрузку в окне просмотра.',
  'export.diagramError': 'Не удалось отобразить диаграмму. Проверьте диаграммы в окне просмотра и повторите попытку.',
  'export.plantumlUnavailable': 'Включите плагин PlantUML и повторите попытку.',
  'export.printError': 'Не удалось открыть окно печати. Повторите попытку.',
} satisfies Record<keyof typeof en, string>

/** Portuguese dictionary, checked against the English keys. */
export const pt = {
  'viewer.label': 'Markdown',
  'summary.title': 'Resumo do contexto',
  'summary.expired': 'Esta visualização não está mais disponível. O conteúdo de uma janela anterior não é mantido após recarregar.',
  'code.copy': 'Copiar',
  'code.copied': 'Copiado',
  'footnotes': 'Notas de rodapé',
  'diagram.loading': 'Renderizando diagrama',
  'diagram.mermaid': 'Diagrama Mermaid',
  'diagram.mermaidError': 'Não foi possível renderizar o Mermaid. Confira o código do diagrama.',
  'export.pdf': 'Exportar PDF',
  'export.preparing': 'Preparando PDF',
  'export.readError': 'Não foi possível ler o documento completo. Tente carregá-lo novamente na prévia.',
  'export.diagramError': 'Não foi possível renderizar um diagrama. Confira os diagramas na prévia e tente novamente.',
  'export.plantumlUnavailable': 'Ative o plugin PlantUML e tente novamente.',
  'export.printError': 'Não foi possível abrir a caixa de impressão. Tente novamente.',
} satisfies Record<keyof typeof en, string>
