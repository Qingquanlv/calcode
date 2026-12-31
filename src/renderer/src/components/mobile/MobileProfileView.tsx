import { type ReactNode, useState } from 'react'
import {
  Activity,
  Bell,
  CheckCircle2,
  ChevronRight,
  Edit3,
  Globe,
  Info,
  Laptop,
  Loader2,
  MonitorSmartphone,
  Moon,
  Plus,
  RefreshCw,
  Server,
  Shield,
  Smartphone,
  Sun,
  Trash2,
  XCircle
} from 'lucide-react'
import {
  getLanguagePreference,
  setLanguagePreference,
  t,
  type LanguagePreference
} from '../../../../shared/i18n'
import type { RemoteTestConnectionResult } from '../../../../shared/types/remote'
import {
  applyThemeMode,
  getSavedThemeMode,
  isNativeSecureStorageEncrypted,
  probeRemoteHost,
  type MobileThemeMode,
  type RemoteClientController,
  type RemoteClientSnapshot
} from '../../platform/remote-client'
import {
  describeNotificationStatus,
  getAndroidNotificationSettings,
  openAndroidNotificationSettings,
  requestAndroidNotificationPermission,
  setAndroidBackgroundMonitorEnabled,
  setAndroidNotificationsEnabled,
  type AndroidNotificationSettings
} from '../../platform/decision-notifications'
import { useRemoteWorkers } from '../../hooks/useRemoteWorkers'
import { MobileBottomSheet } from './MobileBottomSheet'

export interface MobileProfileViewProps {
  toolbar?: ReactNode
  controller: RemoteClientController
  snapshot: RemoteClientSnapshot
  notificationSettings?: AndroidNotificationSettings
  onOpenPairFlow: (prefill?: { url?: string; label?: string }) => void
  onToast: (message: string, type?: 'info' | 'success' | 'error') => void
}

export function MobileProfileView({
  toolbar,
  controller,
  snapshot,
  notificationSettings,
  onOpenPairFlow,
  onToast
}: MobileProfileViewProps) {
  const [themeMode, setThemeMode] = useState<MobileThemeMode>(() => getSavedThemeMode())
  const [langPref, setLangPref] = useState<LanguagePreference>(() => getLanguagePreference())
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<RemoteTestConnectionResult | null>(null)
  const [editingHostId, setEditingHostId] = useState<string | null>(null)
  const [editLabel, setEditLabel] = useState('')
  const [editUrl, setEditUrl] = useState('')
  const [pendingUnbind, setPendingUnbind] = useState<{ hostId: string; label: string } | null>(null)
  const remoteWorkers = useRemoteWorkers({
    enabled: snapshot.status === 'connected',
    resetWhenDisabled: true,
    refreshKey: snapshot.activeHost?.id ?? null
  })

  const [panel, setPanel] = useState<'devices' | 'notifications' | 'security' | 'about' | 'language' | null>(null)
  const [localNotif, setLocalNotif] = useState<AndroidNotificationSettings>(() => getAndroidNotificationSettings())
  const effectiveNotif = notificationSettings ?? localNotif
  const nativeStorageEncrypted = isNativeSecureStorageEncrypted()
  const activeHost = snapshot.activeHost
  const status =
    snapshot.status === 'connected'
      ? t('已连接')
      : snapshot.status === 'reconnecting'
        ? t('重连中')
        : snapshot.status === 'revoked'
          ? t('已撤销')
          : snapshot.status === 'protocol_mismatch'
            ? t('协议不兼容')
            : t('电脑离线')
  const languages = [
    { id: 'system', label: t('跟随系统') },
    { id: 'zh-CN', label: '简体中文' },
    { id: 'en', label: 'English' }
  ] as const
  const titles = {
    devices: t('已配对设备'),
    notifications: t('待决策通知'),
    language: t('界面语言'),
    security: t('连接安全'),
    about: t('关于 CalCode')
  }

  const handleThemeChange = (mode: MobileThemeMode) => {
    setThemeMode(mode)
    applyThemeMode(mode)
  }

  const handleLanguageChange = async (next: LanguagePreference) => {
    setLangPref(next)
    setLanguagePreference(next)
    await window.api.language(next).catch(() => undefined)
  }

  const handleTestActive = async () => {
    if (!activeHost) return
    setTesting(true)
    setTestResult(null)
    try {
      const res = await probeRemoteHost(activeHost.baseUrl)
      setTestResult(res)
    } finally {
      setTesting(false)
    }
  }

  const handleStartEditHost = (hostId: string, label: string, baseUrl: string) => {
    setEditingHostId(hostId)
    setEditLabel(label)
    setEditUrl(baseUrl)
  }

  const handleSaveHostEdit = () => {
    if (!editingHostId) return
    try {
      controller.updateHostLabelOrUrl(editingHostId, {
        label: editLabel,
        baseUrl: editUrl
      })
      setEditingHostId(null)
      onToast(t('已更新电脑连接地址'), 'success')
    } catch (err) {
      onToast(err instanceof Error ? err.message : t('无效的服务地址'), 'error')
    }
  }

  const handleConfirmUnbind = async () => {
    if (!pendingUnbind) return
    const target = pendingUnbind
    setPendingUnbind(null)
    await controller.unbindHost(target.hostId)
    onToast(t('已解绑设备'), 'info')
  }

  return (
    <div className="mw mobile-profile flex-1 min-h-0 mobile-scroll-y">
      {toolbar}
      <section className="sectionwrap">
        <div className="heading">
          <h2>{t('当前电脑')}</h2>
          <button className="more" onClick={() => setPanel('devices')}>
            {t('管理设备')}
            <ChevronRight size={15} />
          </button>
        </div>
        <button className="pc" onClick={() => setPanel('security')}>
          <span className="avatar" data-tone="brand">
            <Laptop size={22} />
          </span>
          <span className="lines">
            <b>{activeHost?.label || activeHost?.hostName || t('未连接电脑')}</b>
            <small>
              {activeHost
                ? [
                    activeHost.scope === 'read' ? t('只读权限') : t('完整操作权限'),
                    activeHost.platform === 'macos'
                      ? 'macOS'
                      : activeHost.platform === 'windows'
                        ? 'Windows'
                        : activeHost.platform
                  ]
                    .filter(Boolean)
                    .join(' · ')
                : t('请先配对你的 macOS / Windows 电脑')}
            </small>
          </span>
          <span
            className="status"
            style={{ color: snapshot.status === 'connected' ? 'var(--teal)' : 'var(--coral)' }}
          >
            {status}
          </span>
          <ChevronRight size={16} />
        </button>
        <div className="shortcuts">
          <button onClick={() => void handleTestActive()} disabled={!activeHost || testing}>
            {testing ? <Loader2 className="animate-spin" size={16} /> : <Activity size={17} />}
            {t('测速')}
          </button>
          <button
            onClick={() => void controller.connectActiveHost({ isReconnect: true })}
            disabled={!activeHost}
          >
            <RefreshCw size={16} />
            {t('重连')}
          </button>
          <button onClick={() => onOpenPairFlow()}>
            <Plus size={17} />
            {t('配对电脑')}
          </button>
        </div>
        {testResult && (
          <div
            className="p-2.5 rounded-xl text-mobile-meta flex items-center gap-2"
            style={{
              backgroundColor: testResult.ok ? 'var(--m-success-container)' : 'var(--m-danger-container)',
              color: testResult.ok ? 'var(--m-success)' : 'var(--m-danger)'
            }}
          >
            {testResult.ok ? (
              <CheckCircle2 className="w-4 h-4 shrink-0" />
            ) : (
              <XCircle className="w-4 h-4 shrink-0" />
            )}
            <span>
              {testResult.ok
                ? t(
                    '连接正常 · {0}ms · 协议 v{1}',
                    testResult.latencyMs ?? 0,
                    testResult.protocolVersion ?? 1
                  )
                : testResult.error}
            </span>
          </div>
        )}
        {remoteWorkers.length > 0 && (
          <div className="mt-2.5 rounded-xl border border-[var(--line)] bg-[var(--surface)] px-3 py-2.5 space-y-1.5">
            <div className="flex items-center justify-between text-[12px] font-medium text-[var(--ink-2)]">
              <span className="inline-flex items-center gap-1.5">
                <Server size={13} />
                <span>{t('主控挂载的远程工作机')}</span>
              </span>
              <span className="tabular-nums text-[11px] text-[var(--ink-3)]">
                {remoteWorkers.filter((w) => w.runtime.status === 'connected').length}/{remoteWorkers.length}
              </span>
            </div>
            <div className="space-y-1">
              {remoteWorkers.map((worker) => {
                const online = worker.runtime.status === 'connected'
                return (
                  <div key={worker.id} className="flex items-center justify-between gap-2 text-[12px]">
                    <span className="truncate text-[var(--ink)]">{worker.name}</span>
                    <span
                      className="shrink-0 text-[11px] tabular-nums"
                      style={{ color: online ? 'var(--teal)' : 'var(--ink-3)' }}
                    >
                      {online
                        ? worker.runtime.activeRuns > 0
                          ? t('在线 · {0} 项运行中', worker.runtime.activeRuns)
                          : t('在线')
                        : worker.runtime.status === 'auth_failed'
                          ? t('认证失败')
                          : t('离线')}
                    </span>
                  </div>
                )
              })}
            </div>
          </div>
        )}
      </section>
      <div className="divider" />
      <section className="sectionwrap">
        <div className="heading">
          <h2>{t('外观')}</h2>
        </div>
        <div className="schemes">
          {(
            [
              ['system', Smartphone, t('系统')],
              ['light', Sun, t('浅色')],
              ['dark', Moon, t('深色')]
            ] as const
          ).map(([key, Icon, label]) => (
            <button aria-pressed={themeMode === key} key={key} onClick={() => handleThemeChange(key)}>
              <Icon size={16} />
              {label}
            </button>
          ))}
        </div>
      </section>
      <div className="divider" />
      <section className="sectionwrap prefs">
        {(
          [
            ...(effectiveNotif.supported
              ? ([
                  [
                    'notifications',
                    Bell,
                    describeNotificationStatus(effectiveNotif),
                    effectiveNotif.enabled && effectiveNotif.permissionGranted ? 'teal' : 'sub'
                  ]
                ] as const)
              : []),
            [
              'security',
              Shield,
              snapshot.isInsecureHttp ? t('未启用 HTTPS') : activeHost ? 'HTTPS' : '',
              snapshot.isInsecureHttp ? 'coral' : 'teal'
            ],
            ['devices', MonitorSmartphone, t('{0} 台', snapshot.hosts.length), 'brand'],
            ['language', Globe, languages.find((l) => l.id === langPref)?.label, 'sub'],
            ['about', Info, 'Android', 'sub']
          ] as const
        ).map(([id, Icon, sub, tone]) => (
          <button key={id} className="pref" data-tone={tone} onClick={() => setPanel(id)}>
            <Icon size={18} />
            {titles[id]}
            <span>{sub}</span>
            <ChevronRight size={15} />
          </button>
        ))}
      </section>
      <MobileBottomSheet
        isOpen={!!panel}
        title={panel ? titles[panel] : undefined}
        onClose={() => setPanel(null)}
      >
        {panel === 'devices' && (
          <>
            <div className="flex items-center justify-between">
              <h2 className="text-mobile-body font-semibold">
                {t('已配对的电脑（{0}）', snapshot.hosts.length)}
              </h2>
              <button
                type="button"
                onClick={() => {
                  setPanel(null)
                  onOpenPairFlow()
                }}
                className="min-h-11 px-3 rounded-full text-mobile-meta font-medium inline-flex items-center gap-1 cursor-pointer touch-manipulation"
                style={{
                  backgroundColor: 'var(--m-primary-container)',
                  color: 'var(--m-on-primary-container)'
                }}
              >
                <Plus className="w-3.5 h-3.5" />
                {t('添加电脑')}
              </button>
            </div>

            <div className="space-y-2">
              {snapshot.hosts.map((host) => {
                const isCurrent = host.id === activeHost?.id
                return (
                  <div key={host.id} className="py-1 flex items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        if (!isCurrent) {
                          void controller.switchHost(host.id)
                          onToast(t('已切换至 {0}', host.label), 'info')
                        }
                      }}
                      className="min-w-0 flex-1 text-left cursor-pointer touch-manipulation"
                    >
                      <div className="text-mobile-body font-semibold truncate flex items-center gap-1.5">
                        <span className="truncate">{host.label}</span>
                        {isCurrent && (
                          <span className="shrink-0 text-xs px-1.5 py-0.5 rounded-lg bg-[var(--m-primary-container)] text-[var(--m-on-primary-container)]">
                            {t('当前')}
                          </span>
                        )}
                      </div>
                      <div className="text-mobile-meta truncate" style={{ color: 'var(--m-text-secondary)' }}>
                        {host.baseUrl}
                      </div>
                    </button>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => handleStartEditHost(host.id, host.label, host.baseUrl)}
                        aria-label={t('修改地址')}
                        className="w-11 h-11 rounded-full flex items-center justify-center cursor-pointer touch-manipulation"
                        style={{ color: 'var(--m-text-secondary)' }}
                      >
                        <Edit3 className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setPendingUnbind({ hostId: host.id, label: host.label })}
                        aria-label={t('解绑')}
                        className="w-11 h-11 rounded-full flex items-center justify-center cursor-pointer touch-manipulation"
                        style={{ color: 'var(--m-danger)' }}
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          </>
        )}
        {panel === 'notifications' && (
          <div className="space-y-3 text-sm pb-2">
            <div
              className="p-3 rounded-xl flex items-center justify-between gap-3"
              style={{
                backgroundColor: 'var(--m-surface-elevated)',
                border: '1px solid var(--m-border)'
              }}
            >
              <div className="min-w-0">
                <div className="font-medium text-[var(--m-text-primary)]">{t('待决策系统通知')}</div>
                <p className="text-xs text-[var(--m-text-secondary)] mt-0.5">
                  {t('桌面端出现新的反问、报错或待验收条目时发送手机系统通知')}
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={effectiveNotif.enabled}
                aria-label={t('待决策系统通知')}
                onClick={() => {
                  const next = setAndroidNotificationsEnabled(!effectiveNotif.enabled)
                  setLocalNotif(next)
                }}
                className="shrink-0 w-12 h-7 rounded-full p-0.5 transition-colors cursor-pointer"
                style={{
                  backgroundColor: effectiveNotif.enabled ? 'var(--m-solid)' : 'var(--m-surface-variant)'
                }}
              >
                <span
                  className={`block w-6 h-6 rounded-full bg-white shadow transition-transform ${
                    effectiveNotif.enabled ? 'translate-x-5' : 'translate-x-0'
                  }`}
                />
              </button>
            </div>

            {effectiveNotif.enabled && (
              <div
                className="p-3 rounded-xl flex items-center justify-between gap-3"
                style={{
                  backgroundColor: 'var(--m-surface-elevated)',
                  border: '1px solid var(--m-border)'
                }}
              >
                <div className="min-w-0">
                  <div className="font-medium text-[var(--m-text-primary)]">{t('后台实时保活连接')}</div>
                  <p className="text-xs text-[var(--m-text-secondary)] mt-0.5">
                    {t('保持与电脑直连监听，退到后台或锁屏也能即时弹窗（通知栏会保留轻量连接提示）')}
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={effectiveNotif.backgroundMonitorEnabled}
                  aria-label={t('后台实时保活连接')}
                  onClick={() => {
                    const next = setAndroidBackgroundMonitorEnabled(!effectiveNotif.backgroundMonitorEnabled)
                    setLocalNotif(next)
                  }}
                  className="shrink-0 w-12 h-7 rounded-full p-0.5 transition-colors cursor-pointer"
                  style={{
                    backgroundColor: effectiveNotif.backgroundMonitorEnabled
                      ? 'var(--m-solid)'
                      : 'var(--m-surface-variant)'
                  }}
                >
                  <span
                    className={`block w-6 h-6 rounded-full bg-white shadow transition-transform ${
                      effectiveNotif.backgroundMonitorEnabled ? 'translate-x-5' : 'translate-x-0'
                    }`}
                  />
                </button>
              </div>
            )}

            {effectiveNotif.requiresRuntimePermission && !effectiveNotif.permissionGranted && (
              <div
                className="p-3 rounded-xl space-y-2"
                style={{
                  backgroundColor: 'var(--m-warn-container)',
                  color: 'var(--m-warn)'
                }}
              >
                <p className="text-xs leading-relaxed">
                  {t('当前未授予 Android 系统通知权限，无法弹出待决策提醒。')}
                </p>
                <button
                  type="button"
                  onClick={() => {
                    if (effectiveNotif.canRequestPermission) {
                      requestAndroidNotificationPermission()
                    } else {
                      openAndroidNotificationSettings()
                    }
                  }}
                  className="px-3 py-1.5 rounded-lg text-xs font-semibold text-white cursor-pointer"
                  style={{ backgroundColor: 'var(--m-solid)' }}
                >
                  {effectiveNotif.canRequestPermission ? t('授予通知权限') : t('前往系统设置开启通知')}
                </button>
              </div>
            )}
          </div>
        )}
        {panel === 'language' &&
          languages.map((l) => (
            <button
              className="pick"
              aria-pressed={langPref === l.id}
              key={l.id}
              onClick={() => {
                void handleLanguageChange(l.id)
                setPanel(null)
              }}
            >
              {l.label}
              {langPref === l.id && <CheckCircle2 size={16} />}
            </button>
          ))}
        {panel === 'security' && activeHost && (
          <div className="space-y-3 text-sm">
            <p>
              {activeHost.label} · {status}
            </p>
            <p className="break-all">{activeHost.baseUrl}</p>
            {snapshot.isInsecureHttp && (
              <p className="text-[var(--m-warn)]">{t('未启用 HTTPS，仅限可信私有网络')}</p>
            )}
            {nativeStorageEncrypted === false && (
              <p className="text-[var(--m-warn)]">
                {t('当前设备密钥库不可用，凭证已降级为应用私有存储')}
              </p>
            )}
            {nativeStorageEncrypted === true && (
              <p className="text-[var(--m-text-secondary)]">
                {t('设备凭证已通过 Android Keystore 加密存储')}
              </p>
            )}
            <button
              className="pick"
              onClick={() => handleStartEditHost(activeHost.id, activeHost.label, activeHost.baseUrl)}
            >
              <Edit3 size={17} />
              {t('修改地址')}
            </button>
            <button
              className="pick"
              onClick={() => {
                setPanel(null)
                onOpenPairFlow({ url: activeHost.baseUrl, label: activeHost.label })
              }}
            >
              <RefreshCw size={17} />
              {t('重新配对')}
            </button>
          </div>
        )}
        {panel === 'about' && (
          <div className="space-y-2 pb-4">
            <p>
              {t('在手机上创建任务、调整排期、查看效能看板、与智能体对话和验收结果。自动化规则请在电脑端配置。')}
            </p>
            <p>{t('手机与电脑直接连接，不经过官方云中继。开启“待决策通知与后台实时保活”后，切到后台也能直连接收待决策提醒。')}</p>
            <p>{t('事件序号 #{0}', snapshot.lastEventSeq)}</p>
          </div>
        )}
      </MobileBottomSheet>
      {/* Edit Host Address Bottom Sheet */}
      <MobileBottomSheet
        isOpen={editingHostId !== null}
        title={t('修改电脑连接信息')}
        onClose={() => setEditingHostId(null)}
        footer={
          <button
            type="button"
            onClick={handleSaveHostEdit}
            className="w-full min-h-[48px] rounded-2xl text-mobile-body font-semibold text-white cursor-pointer touch-manipulation"
            style={{ backgroundColor: 'var(--m-solid)' }}
          >
            {t('保存并重连')}
          </button>
        }
      >
        <div className="space-y-3 pb-2">
          <label className="block space-y-1">
            <span className="text-mobile-meta" style={{ color: 'var(--m-text-secondary)' }}>
              {t('电脑名称')}
            </span>
            <input
              type="text"
              value={editLabel}
              onChange={(e) => setEditLabel(e.target.value)}
              className="w-full min-h-[44px] px-3 rounded-xl text-mobile-body"
              style={{
                backgroundColor: 'var(--m-surface-elevated)',
                border: '1px solid var(--m-border)'
              }}
            />
          </label>
          <label className="block space-y-1">
            <span className="text-mobile-meta" style={{ color: 'var(--m-text-secondary)' }}>
              {t('HTTPS 访问地址')}
            </span>
            <input
              type="url"
              value={editUrl}
              onChange={(e) => setEditUrl(e.target.value)}
              className="w-full min-h-[44px] px-3 rounded-xl text-mobile-body"
              style={{
                backgroundColor: 'var(--m-surface-elevated)',
                border: '1px solid var(--m-border)'
              }}
            />
          </label>
        </div>
      </MobileBottomSheet>

      {/* Unbind Host Confirmation Bottom Sheet */}
      <MobileBottomSheet
        isOpen={pendingUnbind !== null}
        title={t('解绑电脑确认')}
        onClose={() => setPendingUnbind(null)}
        footer={
          <div className="grid grid-cols-2 gap-2.5">
            <button
              type="button"
              onClick={() => setPendingUnbind(null)}
              className="min-h-[46px] rounded-2xl text-mobile-body font-medium cursor-pointer touch-manipulation"
              style={{ backgroundColor: 'var(--m-surface-variant)' }}
            >
              {t('取消')}
            </button>
            <button
              type="button"
              onClick={() => void handleConfirmUnbind()}
              className="min-h-[46px] rounded-2xl text-mobile-body font-semibold text-white cursor-pointer touch-manipulation"
              style={{ backgroundColor: 'var(--m-danger-solid)' }}
            >
              {t('确认解绑')}
            </button>
          </div>
        }
      >
        <p className="text-mobile-body leading-relaxed py-2">
          {pendingUnbind ? t('确定解绑电脑“{0}”并清除本地设备凭证吗？', pendingUnbind.label) : ''}
        </p>
      </MobileBottomSheet>
    </div>
  )
}
