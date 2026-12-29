import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react'
import {
  CheckCircle2,
  ClipboardPaste,
  Link2,
  Loader2,
  ShieldAlert,
  ShieldCheck,
  ChevronDown,
  XCircle
} from 'lucide-react'
import calcodeIcon from '../../assets/calcode.svg'
import { MobileBottomSheet } from './MobileBottomSheet'
import { validateRemoteUrl } from '../../../../shared/remote-url'
import { t } from '../../../../shared/i18n'
import type { RemoteTestConnectionResult } from '../../../../shared/types/remote'
import {
  parsePairingPayload,
  requestPairing,
  probeRemoteHost,
  type PairingResult,
  type RemoteClientController
} from '../../platform/remote-client'

export interface MobileOnboardingViewProps {
  controller: RemoteClientController
  initialUrl?: string
  initialCode?: string
  initialLabel?: string
  canCancel?: boolean
  onCancel?: () => void
  onPaired?: () => void
}

function defaultAndroidDeviceName(): string {
  const nativeName =
    typeof window !== 'undefined' ? window.AndroidCalCodeBridge?.getDeviceName?.() : undefined
  if (nativeName?.trim()) return nativeName.trim()
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : ''
  const match = ua.match(/Android\s+[\d.]+;\s*([^;)]+)/i)
  if (match?.[1]) return match[1].trim().slice(0, 48)
  return 'Android Phone'
}

export function MobileOnboardingView({
  controller,
  initialUrl = '',
  initialCode = '',
  initialLabel = '',
  canCancel = false,
  onCancel,
  onPaired
}: MobileOnboardingViewProps) {
  const [serverUrl, setServerUrl] = useState(initialUrl)
  const [hostLabel, setHostLabel] = useState(initialLabel)
  const [pairingCode, setPairingCode] = useState(initialCode)
  const [showManualPaste, setShowManualPaste] = useState(false)
  const [manualPasteText, setManualPasteText] = useState('')
  const [deviceName, setDeviceName] = useState(defaultAndroidDeviceName)
  const [testing, setTesting] = useState(false)
  const [probeResult, setProbeResult] = useState<RemoteTestConnectionResult | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pendingState, setPendingState] = useState<{
    baseUrl: string
    requestId: string
    pollSecret: string
    expiresAt: number
  } | null>(null)
  const pairingAttempt = useRef(0)
  useEffect(() => () => { pairingAttempt.current++ }, [])

  useEffect(() => {
    if (initialUrl) setServerUrl(initialUrl)
  }, [initialUrl])

  useEffect(() => {
    if (initialCode) setPairingCode(initialCode)
  }, [initialCode])

  const trimmedServerUrl = serverUrl.trim()
  const urlValidation = trimmedServerUrl ? validateRemoteUrl(trimmedServerUrl) : null
  const showInsecureHttpWarning = Boolean(urlValidation?.ok && urlValidation.isInsecureHttp)

  const applyPastedText = useCallback((raw: string) => {
    const parsed = parsePairingPayload(raw)
    if (parsed.url) setServerUrl(parsed.url)
    if (parsed.code) setPairingCode(parsed.code)
    if (!parsed.url && !parsed.code) {
      setError(t('未能识别配对二维码或链接，请确认内容以 calcode://pair 开头或为 6 位配对码。'))
    } else {
      setError(null)
    }
  }, [])

  const handlePastePairingLink = async () => {
    try {
      const text = await navigator.clipboard?.readText()
      if (text) {
        applyPastedText(text)
        setShowManualPaste(false)
        return
      }
    } catch {
      // Fallback to inline paste box (avoid blocking native window.prompt in Android WebView)
    }
    setShowManualPaste((prev) => !prev)
  }

  const handleTestConnection = async () => {
    setError(null)
    setProbeResult(null)
    const validation = validateRemoteUrl(serverUrl)
    if (!validation.ok) {
      setError(validation.error)
      return
    }
    setTesting(true)
    try {
      const result = await probeRemoteHost(validation.baseUrl)
      setProbeResult(result)
      if (result.ok && result.hostName && !hostLabel.trim()) {
        setHostLabel(result.hostName)
      }
    } finally {
      setTesting(false)
    }
  }

  const handleSubmitPairing = async () => {
    const validation = validateRemoteUrl(serverUrl)
    if (!validation.ok) {
      setError(validation.error)
      return
    }
    const normalized = validation.baseUrl
    const cleanCode = pairingCode.trim().toUpperCase()
    if (cleanCode.length !== 6) {
      setError(t('请输入桌面端设置页生成的一次性配对码'))
      return
    }

    const attempt = ++pairingAttempt.current
    setSubmitting(true)
    setError(null)
    try {
      const result = await requestPairing(normalized, {
        code: cleanCode,
        deviceName: deviceName.trim() || 'Android Device',
        devicePlatform: /Android/i.test(navigator.userAgent) ? 'android' : 'mobile-web'
      })
      if (attempt === pairingAttempt.current) await handlePairingResult(normalized, result)
    } finally {
      setSubmitting(false)
    }
  }

  const handlePairingResult = async (baseUrl: string, result: PairingResult) => {
    if (result.status === 'pending') {
      setPendingState({
        baseUrl, requestId: result.requestId, pollSecret: result.pollSecret,
        expiresAt: result.expiresAt ?? Date.now() + 180_000
      })
      return
    }
    setPendingState(null)
    if (result.status === 'approved') {
      await controller.addOrSelectHost({ baseUrl, label: hostLabel, ...result })
      onPaired?.()
    } else if (result.status === 'error') {
      setError(result.error)
    } else {
      setError(
        result.status === 'rejected'
          ? t('桌面端已拒绝本次配对请求。')
          : t('配对等待已超时，请在桌面端重新生成配对码。')
      )
    }
  }

  // Schedule the next poll only after a response. Ignore late approvals after cancellation.
  const finishPairing = useEffectEvent(handlePairingResult)
  useEffect(() => {
    if (!pendingState) return
    const { baseUrl, requestId, pollSecret, expiresAt } = pendingState
    let cancelled = false
    const poll = async () => {
      const result = await requestPairing(baseUrl, { requestId, pollSecret })
      if (cancelled) return
      if (result.status === 'pending' || result.status === 'error') {
        timer = setTimeout(poll, 1500)
      } else {
        await finishPairing(baseUrl, result)
      }
    }
    let timer = setTimeout(poll, 1500)
    const expiry = setTimeout(() => {
      cancelled = true
      clearTimeout(timer)
      void finishPairing(baseUrl, { status: 'expired' })
    }, Math.max(0, expiresAt - Date.now()))
    return () => {
      clearTimeout(expiry)
      cancelled = true
      clearTimeout(timer)
    }
  }, [pendingState])

  const actions = !pendingState && (
    <div className="sheet-actions">
      {canCancel && (
        <button type="button" onClick={onCancel}>
          {t('取消')}
        </button>
      )}
      <button
        type="button"
        className="solid"
        disabled={submitting || !serverUrl.trim() || pairingCode.trim().length !== 6}
        onClick={() => void handleSubmitPairing()}
      >
        {submitting ? <Loader2 size={17} className="animate-spin" /> : <ShieldCheck size={17} />}
        {submitting ? t('正在发起配对...') : t('连接并配对电脑')}
      </button>
    </div>
  )
  const form = (
    <div className="mobile-form pair-form">
      {error && (
        <div
          role="alert"
          className="p-3 rounded-2xl text-sm flex items-start gap-2"
          style={{
            backgroundColor: 'var(--m-danger-container)',
            color: 'var(--m-danger)'
          }}
        >
          <XCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {pendingState ? (
        <div
          className="mobile-panel p-5 text-center space-y-3"
          style={{
            backgroundColor: 'var(--m-surface)',
            border: '1px solid var(--m-border)'
          }}
        >
          <div
            className="w-12 h-12 mx-auto rounded-full flex items-center justify-center"
            style={{
              backgroundColor: 'var(--m-primary-container)',
              color: 'var(--m-primary)'
            }}
          >
            <Loader2 className="w-6 h-6 animate-spin" />
          </div>
          <h2 className="text-base font-semibold">{t('等待桌面端确认授权')}</h2>
          <p className="text-sm leading-relaxed" style={{ color: 'var(--m-text-secondary)' }}>
            {t('请在电脑端 CalCode「设置 → 远程访问」中点击批准设备“{0}”。', deviceName)}
          </p>
          <button
            type="button"
            onClick={() => setPendingState(null)}
            className="min-h-[44px] px-5 rounded-full text-sm font-medium cursor-pointer touch-manipulation"
            style={{
              backgroundColor: 'var(--m-surface-variant)',
              color: 'var(--m-text-primary)'
            }}
          >
            {t('取消等待')}
          </button>
        </div>
      ) : (
        <>
          <p className="pair-intro">
            {t('在电脑端打开「设置 → 远程访问」，生成配对码。粘贴配对链接，或手动填写地址和配对码。')}
          </p>
          <button type="button" className="pair-paste" onClick={() => void handlePastePairingLink()}>
            <ClipboardPaste size={17} />
            {t('粘贴配对链接')}
          </button>
          {showManualPaste && (
            <div className="pair-address">
              <input
                aria-label={t('粘贴配对链接')}
                value={manualPasteText}
                onChange={(e) => setManualPasteText(e.target.value)}
                placeholder="calcode://pair?url=...&code=..."
              />
              <button
                type="button"
                disabled={!manualPasteText.trim()}
                onClick={() => {
                  applyPastedText(manualPasteText)
                  setManualPasteText('')
                  setShowManualPaste(false)
                }}
              >
                {t('填入')}
              </button>
            </div>
          )}
          <div className="form-field">
            <label htmlFor="pair-url">{t('桌面端 HTTPS 服务地址')}</label>
            <div className="pair-address">
              <input
                id="pair-url"
                type="url"
                inputMode="url"
                autoCapitalize="none"
                autoCorrect="off"
                value={serverUrl}
                onChange={(e) => {
                  setProbeResult(null)
                  setServerUrl(e.target.value)
                }}
                placeholder="https://calcode.example.com"
              />
              <button
                type="button"
                disabled={testing || !serverUrl.trim()}
                onClick={() => void handleTestConnection()}
              >
                {testing ? <Loader2 size={16} className="animate-spin" /> : <Link2 size={16} />}
                {t('测试')}
              </button>
            </div>
          </div>
          {showInsecureHttpWarning && (
            <div
              role="status"
              className="p-2.5 rounded-xl text-mobile-meta flex items-start gap-2"
              style={{
                backgroundColor: 'var(--m-warn-container)',
                color: 'var(--m-warn)'
              }}
            >
              <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{t('未启用 HTTPS：当前仅限受信任私有网络（局域网 / Tailscale / 回环）调试使用。')}</span>
            </div>
          )}

          {probeResult && (
            <div
              className="p-2.5 rounded-xl text-mobile-meta flex items-center gap-2"
              style={{
                backgroundColor: probeResult.ok ? 'var(--m-success-container)' : 'var(--m-danger-container)',
                color: probeResult.ok ? 'var(--m-success)' : 'var(--m-danger)'
              }}
            >
              {probeResult.ok ? (
                <CheckCircle2 className="w-4 h-4 shrink-0" />
              ) : (
                <XCircle className="w-4 h-4 shrink-0" />
              )}
              <span>
                {probeResult.ok
                  ? t(
                      '已连通 {0}（{1} · {2}ms）{3}',
                      probeResult.hostName || probeResult.targetUrl,
                      probeResult.platform || 'desktop',
                      probeResult.latencyMs ?? 0,
                      probeResult.pairingActive ? '' : ` · ${t('请在电脑端先生成配对码')}`
                    )
                  : probeResult.error}
              </span>
            </div>
          )}

          <label className="form-field">
            {t('一次性配对码（6 位）')}
            <input
              className="pair-code"
              type="text"
              autoCapitalize="characters"
              autoCorrect="off"
              value={pairingCode}
              onChange={(e) => setPairingCode(e.target.value.replace(/\s/g, '').toUpperCase())}
              autoComplete="one-time-code"
              aria-invalid={pairingCode.length > 0 && pairingCode.trim().length !== 6}
              placeholder="· · · · · ·"
            />
          </label>
          <div>
            <details className="form-disclosure">
              <summary>
                {t('设备名称与备注')}
                <span>{deviceName}</span>
                <ChevronDown size={16} />
              </summary>
              <div className="form-pair">
                <label className="form-field">
                  {t('本机设备名称')}
                  <input value={deviceName} onChange={(e) => setDeviceName(e.target.value)} />
                </label>
                <label className="form-field">
                  {t('电脑备注名（可选）')}
                  <input
                    value={hostLabel}
                    onChange={(e) => setHostLabel(e.target.value)}
                    placeholder={t('例如 公司 Mac')}
                  />
                </label>
              </div>
            </details>
            <details className="form-disclosure">
              <summary>
                {t('兼容的个人网络环境')}
                <ChevronDown size={16} />
              </summary>
              <p className="pb-4 leading-relaxed">
                {t(
                  '支持 Nginx、Caddy、Cloudflare Tunnel、Tailscale Serve 与 FRP。CalCode 不使用官方云中继，所有数据仅在你的手机与个人电脑之间直连传输。'
                )}
              </p>
            </details>
          </div>
        </>
      )}
    </div>
  )
  if (canCancel) {
    return (
      <MobileBottomSheet isOpen title={t('配对电脑')} onClose={() => onCancel?.()} footer={actions}>
        {form}
      </MobileBottomSheet>
    )
  }

  return (
    <div className="mobile-root mobile-safe-top flex flex-col" data-mobile-shell="">
      <main className="mw mobile-scroll-y flex-1 min-h-0 w-full max-w-xl mx-auto">
        <div className="bar">
          <div className="brand flex items-center">
            <img src={calcodeIcon} alt="" width={26} height={26} />
            CalCode
          </div>
        </div>
        <div className="sectionwrap">
          <h1 className="py-3">{t('连接电脑')}</h1>
          {form}
        </div>
      </main>
      {actions && <div className="sheet-footer w-full max-w-xl mx-auto">{actions}</div>}
    </div>
  )
}
