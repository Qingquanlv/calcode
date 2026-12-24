import common from './locales/en/common'
import planning from './locales/en/planning'
import work from './locales/en/work'
import assistant from './locales/en/assistant'
import sessions from './locales/en/sessions'

export type Locale = 'zh-CN' | 'en'
export type LanguagePreference = Locale | 'system'

const english = { ...common, ...planning, ...work, ...assistant, ...sessions }
const listeners = new Set<() => void>()
let preference: LanguagePreference = 'system'
let systemLocale: Locale = 'zh-CN'

export function isLanguagePreference(value: unknown): value is LanguagePreference {
  return value === 'system' || value === 'zh-CN' || value === 'en'
}

export function initializeLanguage(value: unknown, system: string): void {
  systemLocale = /^zh(?:[-_]|$)/i.test(system) ? 'zh-CN' : 'en'
  preference = isLanguagePreference(value) ? value : 'system'
}

export function getLanguagePreference(): LanguagePreference {
  return preference
}

export function getLocale(): Locale {
  return preference === 'system' ? systemLocale : preference
}

export function subscribeLanguage(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function setLanguagePreference(value: LanguagePreference): void {
  if (!isLanguagePreference(value) || preference === value) return
  preference = value
  for (const listener of listeners) listener()
}

// Only translate source strings. Values are inserted once, including literal $ and braces.
export function t(source: keyof typeof english, ...values: unknown[]): string {
  const message = getLocale() === 'en' && Object.hasOwn(english, source) ? english[source] : source
  if (!values.length) return message
  return message.replace(/\{(\d+)\}/g, (token, index) =>
    Number(index) < values.length ? String(values[Number(index)]) : token
  )
}
