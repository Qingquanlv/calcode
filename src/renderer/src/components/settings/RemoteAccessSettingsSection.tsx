import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  KeyRound,
  Link2,
  Loader2,
  QrCode,
  RefreshCw,
  Shield,
  ShieldAlert,
  Smartphone,
  Trash2,
  Wifi,
  XCircle
} from 'lucide-react'
import { t } from '../../../../shared/i18n'
import { generateQrSvg } from '../../../../shared/qr-svg'
import type {
  RemoteAccessStatus,
  RemotePermissionScope,
  RemoteTestConnectionResult
} from '../../../../shared/types/remote'

function formatRemainingSec(expiresAt: number, nowMs: number): string {
  const sec = Math.max(0, Math.ceil((expiresAt - nowMs) / 1000))
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

function formatShortTime(ts: number | null): string {
  if (!ts) return '—'
  try {
    return new Date(ts).toLocaleString(undefined, {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    })
  } catch {
    return String(ts)
  }
}

export function RemoteAccessSettingsSection() {
  const [status, setStatus] = useState<RemoteAccessStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [bindHost, setBindHost] = useState('127.0.0.1')
  const [portInput, setPortInput] = useState('18420')
  const [publicUrl, setPublicUrl] = useState('')
  const [requireApproval, setRequireApproval] = useState(true)
  const [defaultScope, setDefaultScope] = useState<RemotePermissionScope>('operate')
  const [rateLimit, setRateLimit] = useState('120')

  const [pairScope, setPairScope] = useState<RemotePermissionScope>('operate')
  const [generatingCode, setGeneratingCode] = useState(false)
  const [testingUrl, setTestingUrl] = useState(false)
  const [testResult, setTestResult] = useState<RemoteTestConnectionResult | null>(null)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [showAudit, setShowAudit] = useState(false)
  const [showProxyGuide, setShowProxyGuide] = useState(false)
  const [nowMs, setNowMs] = useState(Date.now)

  const syncFormFromStatus = useCallback((next: RemoteAccessStatus) => {
    setStatus(next)
    setBindHost(next.config.bindHost)
    setPortInput(String(next.config.port))
    setPublicUrl(next.config.publicUrl)
    setRequireApproval(next.config.requireDeviceApproval)
    setDefaultScope(next.config.defaultDeviceScope)
    setRateLimit(String(next.config.rateLimitPerMinute))
    setPairScope(next.config.defaultDeviceScope)
  }, [])

  const loadStatus = useCallback(async () => {
    if (!window.api?.getRemoteAccessStatus) {
      setLoading(false)
      return
    }
    try {
      const next = await window.api.getRemoteAccessStatus()
      syncFormFromStatus(next)
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [syncFormFromStatus])

  useEffect(() => {
    void loadStatus()
    const unsub = window.api?.onRemoteAccessUpdated?.((next) => {
      setStatus(next)
    })
    return () => {
      unsub?.()
    }
  }, [loadStatus])

  useEffect(() => {
    if (!status?.activePairingCode) return
    const timer = setInterval(() => setNowMs(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [status?.activePairingCode])

  const qrDataUrl = useMemo(() => {
    const payload = status?.activePairingCode?.qrPayload
    if (!payload) return null
    try {
      const svg = generateQrSvg(payload, { quietZone: 3, darkColor: '#1F2329', lightColor: '#FFFFFF' })
      return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
    } catch {
      return null
    }
  }, [status?.activePairingCode?.qrPayload])

  const copyText = useCallback((key: string, value: string) => {
    void navigator.clipboard?.writeText(value).then(() => {
      setCopiedKey(key)
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1800)
    })
  }, [])

  const handleToggleEnabled = async (nextEnabled: boolean) => {
    if (!window.api?.saveRemoteAccessConfig) return
    setSaving(true)
    setError(null)
    try {
      const parsedPort = Number.parseInt(portInput, 10)
      const next = await window.api.saveRemoteAccessConfig({
        enabled: nextEnabled,
        bindHost,
        port: Number.isFinite(parsedPort) ? parsedPort : 18420,
        publicUrl: publicUrl.trim(),
        requireDeviceApproval: requireApproval,
        defaultDeviceScope: defaultScope,
        rateLimitPerMinute: Number.parseInt(rateLimit, 10) || 120
      })
      syncFormFromStatus(next)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleSaveNetworkConfig = async () => {
    if (!window.api?.saveRemoteAccessConfig || !status) return
    setSaving(true)
    setError(null)
    try {
      const parsedPort = Number.parseInt(portInput, 10)
      const next = await window.api.saveRemoteAccessConfig({
        enabled: status.config.enabled,
        bindHost,
        port: Number.isFinite(parsedPort) ? parsedPort : 18420,
        publicUrl: publicUrl.trim(),
        requireDeviceApproval: requireApproval,
        defaultDeviceScope: defaultScope,
        rateLimitPerMinute: Number.parseInt(rateLimit, 10) || 120
      })
      syncFormFromStatus(next)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleTestConnection = async () => {
    if (!window.api?.testRemoteAccessConnection) return
    setTestingUrl(true)
    setTestResult(null)
    try {
      const res = await window.api.testRemoteAccessConnection(publicUrl.trim() || undefined)
      setTestResult(res)
    } catch (err) {
      setTestResult({
        ok: false,
        targetUrl: publicUrl.trim(),
        error: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setTestingUrl(false)
    }
  }

  const handleGeneratePairingCode = async () => {
    if (!window.api?.generateRemotePairingCode) return
    setGeneratingCode(true)
    setError(null)
    try {
      await window.api.generateRemotePairingCode({ scope: pairScope, ttlSeconds: 300 })
      const fresh = await window.api.getRemoteAccessStatus()
      setStatus(fresh)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setGeneratingCode(false)
    }
  }

  const handleRevokePairingCode = async () => {
    if (!window.api?.revokeRemotePairingCode) return
    const next = await window.api.revokeRemotePairingCode()
    setStatus(next)
  }

  const handleApproveRequest = async (requestId: string, scope: RemotePermissionScope) => {
    if (!window.api?.approveRemotePairing) return
    const res = await window.api.approveRemotePairing({ requestId, scope })
    if (!res.ok && res.error) setError(res.error)
    const fresh = await window.api.getRemoteAccessStatus()
    setStatus(fresh)
  }

  const handleRejectRequest = async (requestId: string) => {
    if (!window.api?.rejectRemotePairing) return
    await window.api.rejectRemotePairing(requestId)
    const fresh = await window.api.getRemoteAccessStatus()
    setStatus(fresh)
  }

  const handleUpdateScope = async (deviceId: string, scope: RemotePermissionScope) => {
    if (!window.api?.updateRemoteDeviceScope) return
    await window.api.updateRemoteDeviceScope({ deviceId, scope })
    const fresh = await window.api.getRemoteAccessStatus()
    setStatus(fresh)
  }

  const handleRevokeDevice = async (deviceId: string, deviceName: string) => {
    if (!window.api?.revokeRemoteDevice) return
    if (!window.confirm(t('确定解绑并立即断开设备“{0}”吗？', deviceName))) return
    await window.api.revokeRemoteDevice(deviceId)
    const fresh = await window.api.getRemoteAccessStatus()
    setStatus(fresh)
  }

  const handleRevokeAllDevices = async (count: number) => {
    if (!window.api?.revokeAllRemoteDevices || count <= 0) return
    if (!window.confirm(t('确定撤销并立即断开全部 {0} 台已授权设备吗？', count))) return
    try {
      await window.api.revokeAllRemoteDevices()
      const fresh = await window.api.getRemoteAccessStatus()
      setStatus(fresh)
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  if (loading) {
    return (
      <div className="py-12 flex items-center justify-center text-[#8F959E] gap-2">
        <Loader2 className="w-4 h-4 animate-spin" />
        <span>{t('加载远程访问配置中...')}</span>
      </div>
    )
  }

  const activeDevices = (status?.devices ?? []).filter((d) => d.revokedAt === null)
  const revokedDevices = (status?.devices ?? []).filter((d) => d.revokedAt !== null)
  const activeCode = status?.activePairingCode ?? null
  const codeExpired = activeCode ? activeCode.expiresAt <= nowMs : false

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-[14px] font-semibold text-[#1F2329] flex items-center gap-2">
            <Smartphone className="w-4 h-4 text-[#245BDB]" />
            {t('Android 远程访问服务')}
          </h3>
          <p className="text-[12px] text-[#646A73] mt-1 leading-relaxed">
            {t('让手机通过你自己的 HTTPS 域名反向代理或网络隧道远程管理当前电脑。默认关闭且仅监听本机回环地址。')}
          </p>
        </div>

        <label className="inline-flex items-center gap-2 shrink-0 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={Boolean(status?.config.enabled)}
            disabled={saving}
            onChange={(e) => void handleToggleEnabled(e.target.checked)}
            className="w-4 h-4 accent-[#245BDB] rounded cursor-pointer"
          />
          <span className="text-[12px] font-medium text-[#1F2329]">
            {status?.config.enabled ? t('已开启') : t('已关闭')}
          </span>
        </label>
      </div>

      {error && (
        <div role="alert" className="p-2.5 rounded-lg bg-[#FEF3F2] border border-[#FECDCA] text-[#B42318] text-[12px]">
          {error}
        </div>
      )}

      {status?.lastError && (
        <div role="alert" className="p-2.5 rounded-lg bg-[#FEF3F2] border border-[#FECDCA] text-[#B42318] text-[12px]">
          {t('服务启动失败：{0}', status.lastError)}
        </div>
      )}

      {/* Service Status Card */}
      <div className="p-3.5 rounded-lg bg-[#FAFBFD] border border-[#E5E6EB] space-y-2.5">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <div className="flex items-center gap-2">
            <span
              className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-medium ${
                status?.running
                  ? 'bg-[#ECFDF3] text-[#027A48] border border-[#ABEFC6]'
                  : 'bg-[#F2F3F5] text-[#646A73] border border-[#DEE0E3]'
              }`}
            >
              <span className={`w-1.5 h-1.5 rounded-full ${status?.running ? 'bg-[#12B76A]' : 'bg-[#8F959E]'}`} />
              {status?.running ? t('运行中') : t('未启动')}
            </span>
            {status?.running && status.localUrl && (
              <code className="text-[11px] px-1.5 py-0.5 rounded bg-white border border-[#DEE0E3] text-[#1F2329]">
                {status.localUrl}
              </code>
            )}
          </div>
          <div className="flex items-center gap-3 text-[11px] text-[#646A73]">
            <span>{t('协议 v{0}', status?.protocolVersion ?? 1)}</span>
            <span className="flex items-center gap-1">
              <Wifi className="w-3.5 h-3.5 text-[#245BDB]" />
              {t('实时连接 {0}', status?.connectedSseClients ?? 0)}
            </span>
          </div>
        </div>

        {/* Network & Security Form */}
        <div className="grid grid-cols-2 gap-2.5 pt-1">
          <label className="space-y-1">
            <span className="text-[11px] font-medium text-[#4E5969]">{t('监听地址')}</span>
            <select
              value={bindHost}
              onChange={(e) => setBindHost(e.target.value)}
              className="w-full h-8 px-2 text-[12px] bg-white border border-[#DEE0E3] rounded-md text-[#1F2329]"
            >
              <option value="127.0.0.1">{t('127.0.0.1（仅本机回环，推荐）')}</option>
              <option value="0.0.0.0">{t('0.0.0.0（局域网接口，仅受信任内网）')}</option>
            </select>
          </label>

          <label className="space-y-1">
            <span className="text-[11px] font-medium text-[#4E5969]">{t('监听端口')}</span>
            <input
              type="number"
              min={1024}
              max={65535}
              value={portInput}
              onChange={(e) => setPortInput(e.target.value)}
              className="w-full h-8 px-2.5 text-[12px] bg-white border border-[#DEE0E3] rounded-md text-[#1F2329]"
            />
          </label>
        </div>

        {bindHost === '0.0.0.0' && (
          <div className="flex items-start gap-2 p-2 rounded-md bg-[#FFF7E6] border border-[#FFD591] text-[#AD4E00] text-[11px]">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
            <span>{t('监听 0.0.0.0 会暴露 HTTP 到局域网。公网访问请务必保持 127.0.0.1 并前置 HTTPS 反向代理或隧道。')}</span>
          </div>
        )}

        <div className="space-y-1">
          <span className="text-[11px] font-medium text-[#4E5969]">{t('外部 HTTPS 访问地址（用于二维码与连接测试）')}</span>
          <div className="flex items-center gap-2">
            <input
              type="url"
              value={publicUrl}
              onChange={(e) => setPublicUrl(e.target.value)}
              placeholder="https://calcode.example.com"
              className="flex-1 h-8 px-2.5 text-[12px] bg-white border border-[#DEE0E3] rounded-md text-[#1F2329]"
            />
            <button
              type="button"
              onClick={() => void handleTestConnection()}
              disabled={testingUrl}
              className="h-8 px-3 text-[12px] font-medium rounded-md border border-[#DEE0E3] bg-white hover:bg-[#F5F6F7] text-[#1F2329] inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              {testingUrl ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Link2 className="w-3.5 h-3.5" />}
              {t('测试连接')}
            </button>
          </div>
        </div>

        {testResult && (
          <div
            className={`p-2 rounded-md text-[11px] flex items-center gap-2 ${
              testResult.ok
                ? 'bg-[#ECFDF3] border border-[#ABEFC6] text-[#027A48]'
                : 'bg-[#FEF3F2] border border-[#FECDCA] text-[#B42318]'
            }`}
          >
            {testResult.ok ? <CheckCircle2 className="w-3.5 h-3.5 shrink-0" /> : <XCircle className="w-3.5 h-3.5 shrink-0" />}
            <span>
              {testResult.ok
                ? t('连接成功 · {0} · 延迟 {1}ms · 协议 v{2}', testResult.hostName || testResult.targetUrl, testResult.latencyMs ?? 0, testResult.protocolVersion ?? 1)
                : t('连接失败：{0}', testResult.error || testResult.targetUrl)}
            </span>
          </div>
        )}

        <div className="grid grid-cols-3 gap-2 pt-1">
          <label className="flex items-center gap-1.5 text-[11px] text-[#1F2329] cursor-pointer col-span-1">
            <input
              type="checkbox"
              checked={requireApproval}
              onChange={(e) => setRequireApproval(e.target.checked)}
              className="accent-[#245BDB]"
            />
            <span>{t('新设备需桌面确认')}</span>
          </label>

          <label className="flex items-center gap-1.5 text-[11px] text-[#4E5969]">
            <span className="shrink-0">{t('默认权限')}</span>
            <select
              value={defaultScope}
              onChange={(e) => setDefaultScope(e.target.value as RemotePermissionScope)}
              className="flex-1 h-7 px-1.5 text-[11px] bg-white border border-[#DEE0E3] rounded"
            >
              <option value="operate">{t('完整操作')}</option>
              <option value="read">{t('仅查看')}</option>
            </select>
          </label>

          <label className="flex items-center gap-1.5 text-[11px] text-[#4E5969]">
            <span className="shrink-0">{t('限流/分')}</span>
            <input
              type="number"
              min={20}
              max={1000}
              value={rateLimit}
              onChange={(e) => setRateLimit(e.target.value)}
              className="w-16 h-7 px-1.5 text-[11px] bg-white border border-[#DEE0E3] rounded"
            />
          </label>
        </div>

        <div className="flex justify-end pt-1">
          <button
            type="button"
            disabled={saving}
            onClick={() => void handleSaveNetworkConfig()}
            className="h-7 px-3 text-[11px] font-medium rounded-md bg-[#245BDB] hover:bg-[#3370FF] text-white cursor-pointer disabled:opacity-50"
          >
            {saving ? t('应用中...') : t('应用远程服务配置')}
          </button>
        </div>
      </div>

      {/* Pending Device Approval Queue */}
      {(status?.pendingPairings.length ?? 0) > 0 && (
        <div className="p-3.5 rounded-lg bg-[#FFF8EB] border border-[#FEDF89] space-y-2">
          <div className="text-[12px] font-semibold text-[#B54708] flex items-center gap-1.5">
            <ShieldAlert className="w-4 h-4" />
            {t('待桌面确认的配对请求（{0}）', status!.pendingPairings.length)}
          </div>
          {status!.pendingPairings.map((req) => (
            <div
              key={req.requestId}
              className="p-2.5 rounded-md bg-white border border-[#FDE68A] flex items-center justify-between gap-3"
            >
              <div className="min-w-0">
                <div className="text-[12px] font-medium text-[#1F2329] truncate">
                  {req.deviceName}{' '}
                  <span className="text-[11px] text-[#646A73] font-normal">({req.devicePlatform})</span>
                </div>
                <div className="text-[11px] text-[#646A73]">
                  IP: {req.remoteIp} · {t('请求权限：{0}', req.requestedScope === 'read' ? t('仅查看') : t('完整操作'))}
                </div>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => void handleApproveRequest(req.requestId, req.requestedScope)}
                  className="h-7 px-2.5 text-[11px] font-medium rounded bg-[#027A48] hover:bg-[#05603A] text-white cursor-pointer"
                >
                  {t('批准')}
                </button>
                <button
                  type="button"
                  onClick={() => void handleRejectRequest(req.requestId)}
                  className="h-7 px-2.5 text-[11px] font-medium rounded bg-white border border-[#DEE0E3] hover:bg-[#FEF3F2] hover:text-[#B42318] text-[#646A73] cursor-pointer"
                >
                  {t('拒绝')}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* One-time Pairing Code & QR Code */}
      <div className="p-3.5 rounded-lg bg-white border border-[#E5E6EB] space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="text-[12px] font-semibold text-[#1F2329] flex items-center gap-1.5">
            <QrCode className="w-4 h-4 text-[#245BDB]" />
            {t('一次性配对码与扫码配对')}
          </div>
          <div className="flex items-center gap-2">
            <select
              value={pairScope}
              onChange={(e) => setPairScope(e.target.value as RemotePermissionScope)}
              className="h-7 px-2 text-[11px] bg-[#FAFBFD] border border-[#DEE0E3] rounded"
            >
              <option value="operate">{t('授予操作权限')}</option>
              <option value="read">{t('授予只读权限')}</option>
            </select>
            <button
              type="button"
              disabled={!status?.running || generatingCode}
              onClick={() => void handleGeneratePairingCode()}
              className="h-7 px-2.5 text-[11px] font-medium rounded bg-[#245BDB] hover:bg-[#3370FF] text-white inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
            >
              {generatingCode ? <Loader2 className="w-3 h-3 animate-spin" /> : <KeyRound className="w-3 h-3" />}
              {activeCode && !codeExpired ? t('重新生成') : t('生成配对码')}
            </button>
          </div>
        </div>

        {!status?.running ? (
          <p className="text-[11px] text-[#8F959E]">{t('请先开启上方远程访问服务，再生成配对码或二维码。')}</p>
        ) : activeCode && !codeExpired ? (
          <div className="flex items-center gap-4 p-3 rounded-lg bg-[#FAFBFD] border border-[#E5E6EB]">
            {qrDataUrl && (
              <img
                src={qrDataUrl}
                alt={t('配对二维码')}
                className="w-28 h-28 rounded-md border border-[#DEE0E3] bg-white p-1 shrink-0"
              />
            )}
            <div className="min-w-0 flex-1 space-y-2">
              <div className="flex items-center gap-2">
                <span className="font-mono text-[22px] font-bold tracking-[0.22em] text-[#1F2329]">
                  {activeCode.code}
                </span>
                <span className="px-1.5 py-0.5 rounded bg-[#EEF3FF] text-[#245BDB] text-[10px] font-medium tabular-nums">
                  {t('剩余 {0}', formatRemainingSec(activeCode.expiresAt, nowMs))}
                </span>
              </div>
              <div className="text-[11px] text-[#646A73] truncate">
                {t('连接地址：{0}', activeCode.connectUrl || t('未填写外部地址'))}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => copyText('code', activeCode.code)}
                  className="h-7 px-2 text-[11px] rounded border border-[#DEE0E3] bg-white hover:bg-[#F5F6F7] inline-flex items-center gap-1 cursor-pointer"
                >
                  {copiedKey === 'code' ? <Check className="w-3 h-3 text-[#027A48]" /> : <Copy className="w-3 h-3" />}
                  {t('复制配对码')}
                </button>
                <button
                  type="button"
                  onClick={() => copyText('payload', activeCode.qrPayload)}
                  className="h-7 px-2 text-[11px] rounded border border-[#DEE0E3] bg-white hover:bg-[#F5F6F7] inline-flex items-center gap-1 cursor-pointer"
                >
                  {copiedKey === 'payload' ? <Check className="w-3 h-3 text-[#027A48]" /> : <Copy className="w-3 h-3" />}
                  {t('复制配对链接')}
                </button>
                <button
                  type="button"
                  onClick={() => void handleRevokePairingCode()}
                  className="h-7 px-2 text-[11px] rounded border border-[#FECDCA] text-[#B42318] bg-white hover:bg-[#FEF3F2] cursor-pointer"
                >
                  {t('作废')}
                </button>
              </div>
            </div>
          </div>
        ) : (
          <p className="text-[11px] text-[#8F959E]">
            {t('配对码单次有效（5 分钟过期），手机扫码或输入后将签发独立设备凭证。')}
          </p>
        )}
      </div>

      {/* Authorized Devices */}
      <div className="p-3.5 rounded-lg bg-white border border-[#E5E6EB] space-y-2.5">
        <div className="flex items-center justify-between">
          <div className="text-[12px] font-semibold text-[#1F2329] flex items-center gap-1.5">
            <Shield className="w-4 h-4 text-[#245BDB]" />
            {t('已授权设备（{0}）', activeDevices.length)}
          </div>
          <div className="flex items-center gap-2">
            {activeDevices.length > 0 && (
              <button
                type="button"
                onClick={() => void handleRevokeAllDevices(activeDevices.length)}
                className="h-6 px-2 text-[11px] rounded border border-[#FECDCA] text-[#B42318] bg-white hover:bg-[#FEF3F2] inline-flex items-center gap-1 cursor-pointer"
              >
                <Trash2 className="w-3 h-3" />
                {t('一键撤销全部')}
              </button>
            )}
            <button
              type="button"
              onClick={() => void loadStatus()}
              className="text-[11px] text-[#646A73] hover:text-[#1F2329] inline-flex items-center gap-1 cursor-pointer"
            >
              <RefreshCw className="w-3 h-3" />
              {t('刷新')}
            </button>
          </div>
        </div>

        {activeDevices.length === 0 ? (
          <p className="text-[11px] text-[#8F959E]">{t('暂无已配对的手机设备。')}</p>
        ) : (
          <div className="space-y-1.5">
            {activeDevices.map((dev) => (
              <div
                key={dev.deviceId}
                className="p-2.5 rounded-md bg-[#FAFBFD] border border-[#EBEDF0] flex items-center justify-between gap-2"
              >
                <div className="min-w-0">
                  <div className="text-[12px] font-medium text-[#1F2329] truncate flex items-center gap-1.5">
                    <span>{dev.deviceName}</span>
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-[#EAECEF] text-[#4E5969]">
                      {dev.devicePlatform}
                    </span>
                  </div>
                  <div className="text-[10.5px] text-[#8F959E] mt-0.5">
                    {dev.tokenPreview} · {t('最近活跃 {0}', formatShortTime(dev.lastSeenAt))}
                    {dev.lastIp ? ` · ${dev.lastIp}` : ''}
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <select
                    value={dev.scope}
                    onChange={(e) =>
                      void handleUpdateScope(dev.deviceId, e.target.value as RemotePermissionScope)
                    }
                    className="h-7 px-1.5 text-[11px] bg-white border border-[#DEE0E3] rounded"
                  >
                    <option value="operate">{t('操作')}</option>
                    <option value="read">{t('只读')}</option>
                  </select>
                  <button
                    type="button"
                    onClick={() => void handleRevokeDevice(dev.deviceId, dev.deviceName)}
                    className="h-7 px-2 text-[11px] rounded border border-[#FECDCA] text-[#B42318] bg-white hover:bg-[#FEF3F2] inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Trash2 className="w-3 h-3" />
                    {t('解绑')}
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        {revokedDevices.length > 0 && (
          <p className="text-[10.5px] text-[#8F959E]">
            {t('已撤销历史设备：{0} 台', revokedDevices.length)}
          </p>
        )}
      </div>

      {/* Collapsible Reverse Proxy Tips & Audit Log */}
      <div className="space-y-2">
        <button
          type="button"
          onClick={() => setShowProxyGuide((v) => !v)}
          className="w-full px-3 py-2 rounded-lg bg-[#FAFBFD] border border-[#E5E6EB] flex items-center justify-between text-[12px] font-medium text-[#1F2329] cursor-pointer"
        >
          <span>{t('反向代理与隧道配置要点（Nginx / Caddy / Cloudflare / Tailscale / FRP）')}</span>
          {showProxyGuide ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
        </button>
        {showProxyGuide && (
          <div className="p-3 rounded-lg bg-[#FAFBFD] border border-[#E5E6EB] text-[11px] text-[#4E5969] space-y-1.5 leading-relaxed">
            <p>• <strong>Nginx</strong>：{t('对 /api/events 关闭 proxy_buffering、gzip，设置 proxy_read_timeout 3600s 与 X-Accel-Buffering: no。')}</p>
            <p>• <strong>Caddy</strong>：{t('reverse_proxy 127.0.0.1:18420 并设置 flush_interval -1。')}</p>
            <p>• <strong>Cloudflare Tunnel / Tailscale Serve / FRP</strong>：{t('统一转发至 127.0.0.1:18420，并启用 HTTPS；完整配置模板见 android/REMOTE_ACCESS.md。')}</p>
          </div>
        )}

        <button
          type="button"
          onClick={() => setShowAudit((v) => !v)}
          className="w-full px-3 py-2 rounded-lg bg-[#FAFBFD] border border-[#E5E6EB] flex items-center justify-between text-[12px] font-medium text-[#1F2329] cursor-pointer"
        >
          <span>{t('远程操作审计日志（最近 {0} 条）', status?.recentAudit.length ?? 0)}</span>
          {showAudit ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
        </button>
        {showAudit && (
          <div className="max-h-48 overflow-y-auto rounded-lg border border-[#E5E6EB] divide-y divide-[#F0F1F4] bg-white">
            {(status?.recentAudit ?? []).length === 0 ? (
              <div className="p-3 text-[11px] text-[#8F959E]">{t('暂无审计记录')}</div>
            ) : (
              status!.recentAudit.map((item) => (
                <div key={item.id} className="px-3 py-1.5 text-[11px] flex items-center justify-between gap-2">
                  <div className="min-w-0 truncate">
                    <span className={item.ok ? 'text-[#027A48]' : 'text-[#B42318]'}>
                      {item.ok ? '●' : '▲'}
                    </span>{' '}
                    <span className="font-mono text-[#1F2329]">{item.action}</span>
                    {item.channel ? <span className="text-[#646A73]"> · {item.channel}</span> : null}
                    {item.deviceName ? <span className="text-[#8F959E]"> · {item.deviceName}</span> : null}
                  </div>
                  <span className="text-[10px] text-[#8F959E] shrink-0 tabular-nums">
                    {formatShortTime(item.ts)}
                  </span>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  )
}
