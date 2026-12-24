import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { getLocale, initializeLanguage, subscribeLanguage } from '../../shared/i18n'
import './index.css'
import { App } from './App'

async function start() {
  const rootElement = document.getElementById('root')
  if (!rootElement) return

  const saved = await window.api.language().catch(() => null)
  initializeLanguage(saved?.preference, saved?.system ?? navigator.language)
  document.documentElement.lang = getLocale()
  subscribeLanguage(() => {
    document.documentElement.lang = getLocale()
  })

  createRoot(rootElement).render(
    <StrictMode>
      <App />
    </StrictMode>
  )
}

void start()
