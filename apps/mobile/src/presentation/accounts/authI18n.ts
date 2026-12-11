/** 账号文案取词器（缺 en 回落 zh，复用主词典 `formatMessage` 插值）。 */
import { useMemo } from 'react'

import { formatMessage, messages } from '../../../../../src/i18n/index.js'
import { useSettings } from '../../../../../src/services/settings.js'

const zh = messages.zh as Readonly<Record<string, string>>
const en = messages.en as Readonly<Record<string, string>>

export type AuthLocale = 'zh' | 'en'

export type AuthTranslator = (key: string, params?: Record<string, string | number>) => string

const lookup = (table: Readonly<Record<string, string>>, key: string): string | undefined =>
  Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined

export const createAuthTranslator = (locale: AuthLocale = 'zh'): AuthTranslator => {
  const primary = locale === 'en' ? en : zh
  return (key, params) => {
    const template = lookup(primary, key) ?? lookup(zh, key)
    if (template === undefined) {
      return `⟦missing:${key}⟧`
    }
    return params === undefined ? template : formatMessage(template, params)
  }
}

export const useAuthTranslator = (): AuthTranslator => {
  const locale = useSettings((state) => state.locale)
  return useMemo(() => createAuthTranslator(locale === 'zh-CN' ? 'zh' : 'en'), [locale])
}
