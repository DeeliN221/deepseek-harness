/** Typed startup-notice copy; every shipped locale resolves its own dictionary. */
import type { Translate } from '@deepseek-ai/dsh-client-ui-slots/client'

/** English notice dictionary and key source. */
export const en = {
  'notice.one': '1 plugin did not start',
  'notice.many': '{count} plugins did not start',
  'notice.hint': 'The rest of the application keeps running. Settings → Plugins lists installed plugins.',
  'notice.dismiss': 'Dismiss',
} satisfies Record<string, string>

/** Chinese notice dictionary, complete against the English keys. */
export const zh = {
  'notice.one': '1 个插件未启动',
  'notice.many': '{count} 个插件未启动',
  'notice.hint': '应用的其他部分仍可使用。可在设置 → 插件中查看已安装的插件',
  'notice.dismiss': '关闭',
} satisfies Record<keyof typeof en, string>

/** Japanese notice dictionary, complete against the English keys. */
export const ja = {
  'notice.one': '1 件のプラグインが起動しませんでした',
  'notice.many': '{count} 件のプラグインが起動しませんでした',
  'notice.hint': 'アプリケーションの他の部分は動作を続けます。インストール済みのプラグインは 設定 → プラグイン で確認できます。',
  'notice.dismiss': '閉じる',
} satisfies Record<keyof typeof en, string>

/** Spanish notice dictionary, complete against the English keys. */
export const es = {
  'notice.one': '1 complemento no se inició',
  'notice.many': '{count} complementos no se iniciaron',
  'notice.hint': 'El resto de la aplicación sigue funcionando. Los complementos instalados aparecen en Ajustes → Complementos.',
  'notice.dismiss': 'Descartar',
} satisfies Record<keyof typeof en, string>

/** French notice dictionary, complete against the English keys. */
export const fr = {
  'notice.one': '1 extension n’a pas démarré',
  'notice.many': '{count} extensions n’ont pas démarré',
  'notice.hint': 'Le reste de l’application continue de fonctionner. Les extensions installées sont listées dans Réglages → Extensions.',
  'notice.dismiss': 'Ignorer',
} satisfies Record<keyof typeof en, string>

/** German notice dictionary, complete against the English keys. */
export const de = {
  'notice.one': '1 Plugin wurde nicht gestartet',
  'notice.many': '{count} Plugins wurden nicht gestartet',
  'notice.hint': 'Der Rest der Anwendung läuft weiter. Installierte Plugins listet Einstellungen → Plugins auf.',
  'notice.dismiss': 'Schließen',
} satisfies Record<keyof typeof en, string>

/** Russian notice dictionary, complete against the English keys. */
export const ru = {
  'notice.one': '1 плагин не запустился',
  'notice.many': 'Не запустилось плагинов: {count}',
  'notice.hint': 'Остальная часть приложения продолжает работать. Установленные плагины перечислены в разделе Настройки → Плагины.',
  'notice.dismiss': 'Закрыть',
} satisfies Record<keyof typeof en, string>

/** Portuguese notice dictionary, complete against the English keys. */
export const pt = {
  'notice.one': '1 plugin não foi iniciado',
  'notice.many': '{count} plugins não foram iniciados',
  'notice.hint': 'O restante do aplicativo continua funcionando. Os plugins instalados aparecem em Configurações → Plugins.',
  'notice.dismiss': 'Dispensar',
} satisfies Record<keyof typeof en, string>

/** Shipped notice dictionaries by locale id. */
const DICTIONARIES: Readonly<Record<string, Record<keyof typeof en, string>>> = { en, zh, ja, es, fr, de, ru, pt }

/**
 * Bind notice copy to the document language resolved by the locale plugin.
 * @param language - Document language tag; a shipped locale selects its own dictionary, any other falls back to English.
 * @returns Typed translation function with named parameter substitution.
 */
export function bootNoticeTranslator(language: string): Translate<keyof typeof en> {
  const dictionary = DICTIONARIES[language.toLowerCase().split('-')[0] ?? ''] ?? en
  return (key, params) => dictionary[key].replace(/\{(\w+)\}/g, (placeholder: string, name: string) => {
    const value = params?.[name]
    // Placeholders carry scalars; any other value leaves the token in place.
    return typeof value === 'string' || typeof value === 'number' ? String(value) : placeholder
  })
}
