import { lazy, StrictMode, Suspense } from 'react'
import { createRoot } from 'react-dom/client'
import { getLocale, initializeLanguage, subscribeLanguage } from '../../shared/i18n'
import { installRemoteClientBridgeIfNeeded } from './platform/remote-client'
import './index.css'

const DesktopApp = lazy(() => import('./App').then((m) => ({ default: m.App })))
const MobileAppShell = lazy(() =>
  import('./components/mobile/MobileAppShell').then((m) => ({ default: m.MobileAppShell }))
)

async function start() {
  const rootElement = document.getElementById('root')
  if (!rootElement) return

  const controller = installRemoteClientBridgeIfNeeded()

  const saved = await window.api.language().catch(() => null)
  initializeLanguage(saved?.preference, saved?.system ?? navigator.language)
  document.documentElement.lang = getLocale()
  subscribeLanguage(() => {
    document.documentElement.lang = getLocale()
  })

  const bootFallback = (
    <div className="calcode-boot-loader" role="status" aria-live="polite">
      <div className="calcode-boot-spinner" aria-hidden="true" />
      <span>CalCode</span>
    </div>
  )

  createRoot(rootElement).render(
    <StrictMode>
      <Suspense fallback={bootFallback}>
        {controller ? <MobileAppShell controller={controller} /> : <DesktopApp />}
      </Suspense>
    </StrictMode>
  )
}

void start()
