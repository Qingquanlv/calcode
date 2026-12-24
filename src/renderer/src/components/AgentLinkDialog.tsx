import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Check, ChevronDown, Loader2, RefreshCw, Terminal, X } from 'lucide-react'
import {
  isAgentLauncherTool, parseAgentProviderId, TOOL_LABELS
} from '../../../shared/agents'
import { t } from '../../../shared/i18n'
import type { AgentLogin, LocalAgent } from '../../../shared/onboarding'
import { linkPatch } from '../../../shared/onboarding'
import type { AppSettings, ToolType } from '../../../shared/types'
import { attachModalFocusTrap } from '../utils/dialog-focus'
import { useSettingsStore } from '../stores/settings-store'

const loginLabel = (status: AgentLogin) => {
  switch (status) {
    case 'signed-in': return t('已登录')
    case 'signed-out': return t('未登录')
    case 'desktop': return t('仅查看会话')
    case 'timeout': return t('检测超时')
    case 'unknown': return t('登录状态未知')
    case 'missing': return t('未检测到 CLI')
  }
}

export function AgentLinkDialog({ replay, onContinue, onSkip, onOpenSettings }: {
  replay: boolean
  onContinue: () => void
  onSkip: () => void
  onOpenSettings: (section: 'agents' | 'providers') => void
}) {
  const [agents, setAgents] = useState<LocalAgent[]>([])
  const [settings, setSettings] = useState<AppSettings>()
  const [checked, setChecked] = useState<ToolType[]>([])
  const [scanning, setScanning] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [scan, setScan] = useState(0)
  const [help, setHelp] = useState(false)
  const dialog = useRef<HTMLDivElement>(null)
  const skip = useRef<HTMLButtonElement>(null)
  const escape = useRef(onSkip)
  escape.current = saving ? () => {} : onSkip
  useLayoutEffect(() => {
    if (!dialog.current) return
    return attachModalFocusTrap({
      dialog: dialog.current, initialFocus: skip.current, onEscape: () => escape.current(),
      fallbackReturnFocus: () => document.querySelector<HTMLElement>('nav button[data-nav-section="calendar"]')
    })
  }, [])

  const probe = useRef<{ id: number; promise: Promise<[LocalAgent[], AppSettings]> } | null>(null)
  useEffect(() => {
    let cancelled = false
    setScanning(true)
    setError('')
    if (probe.current?.id !== scan) {
      probe.current = { id: scan, promise: Promise.all([window.api.scanAgents(), window.api.getSettings()]) }
    }
    void probe.current.promise.then(([rows, saved]) => {
      if (cancelled) return
      setSettings(saved)
      const previous = new Map(agents.map(row => [row.tool, row.login]))
      setAgents(rows)
      setChecked(prev => rows.filter(({ tool, login, enabled }) => {
        if (!scan) return enabled || (!replay && login === 'signed-in')
        if (prev.includes(tool)) return true
        return login === 'signed-in' && previous.get(tool) !== 'signed-in'
      }).map(row => row.tool))
    }).catch(() => {
      if (!cancelled) setError(t('扫描失败，请重新扫描或在设置中指定 CLI 路径'))
    }).finally(() => { if (!cancelled) setScanning(false) })
    return () => { cancelled = true }
  }, [scan, replay])

  const available = agents.filter(row => checked.includes(row.tool) && row.login !== 'desktop' && row.login !== 'signed-out')
  const primary = (available.find(row => row.login === 'signed-in') ?? available[0])?.tool
  const current = parseAgentProviderId(settings?.activeLlmProviderId)
  const main = current && checked.includes(current) ? current
    : settings?.activeLlmProviderId && !current ? undefined : primary

  const save = async () => {
    if (!settings || !checked.length || saving || scanning) return
    setSaving(true)
    try {
      await useSettingsStore.getState().saveSettings(
        linkPatch(settings, checked, primary && isAgentLauncherTool(primary) ? primary : undefined, agents.map(row => row.tool))
      )
      onContinue()
    } catch {
      setError(t('保存关联失败，请重试'))
      setSaving(false)
    }
  }

  const empty = !agents.length
  return (
    <div className="fixed inset-0 z-[90] grid place-items-center bg-black/20 p-4">
      <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby="guide-agents-title" aria-describedby="guide-agents-copy"
        className="w-[440px] max-w-full max-h-[90vh] flex flex-col rounded-2xl border border-border bg-white text-text-primary shadow-2xl text-[13px]">
        <div className="flex items-start gap-3 px-6 pt-5">
          <h2 id="guide-agents-title" className="flex-1 text-[18px] font-semibold tracking-tight">
            {scanning ? t('正在查找本机智能体…') : error && empty ? t('智能体检测失败') :
              empty ? t('这台 Mac 上暂未发现智能体') : t('在这台 Mac 上发现 {0} 个智能体', agents.length)}
          </h2>
          <button type="button" aria-label={t('跳过新手引导')} disabled={saving}
            className="p-1 text-text-secondary rounded hover:bg-canvas" onClick={onSkip}><X size={16} /></button>
        </div>
        <div className="min-h-0 overflow-auto px-6 py-3 space-y-3">
          <p id="guide-agents-copy" className="text-text-secondary leading-relaxed">
            {scanning ? t('正在检测安装和登录状态，不会发送模型请求。') :
              empty ? t('安装并登录智能体后，可重新扫描。也可以用 API Key 配置主会话。') :
              t('要关联哪些智能体？CalCode 只读取所选智能体的本地会话，不会自动发送消息或启动任务。')}
          </p>
          {scanning && <Loader2 size={18} className="animate-spin text-primary" />}
          {error && <p role="alert" className="text-red-600">{error}</p>}
          {!empty && !scanning && (
            <div className="divide-y divide-[#EBEDF0] border border-border rounded-xl overflow-hidden">
              {agents.map(({ tool, login }) => (
                <label key={tool} className="flex items-center flex-wrap gap-2.5 px-3 py-3.5 cursor-pointer hover:bg-canvas">
                  <input type="checkbox" checked={checked.includes(tool)} disabled={saving}
                    onChange={e => setChecked(e.target.checked ? [...checked, tool] : checked.filter(k => k !== tool))}
                    className="size-4 accent-primary" />
                  <Terminal size={16} className="text-text-secondary" />
                  <span className="font-medium">{TOOL_LABELS[tool]}</span>
                  {tool === main && <span className="bg-[#EBF2FF] text-primary px-1.5 rounded text-[11px]">{t('主会话')}</span>}
                  <span className={`ml-auto text-xs flex items-center gap-1 ${login === 'signed-in' ? 'text-[#16815D]' : 'text-text-secondary'}`}>
                    {login === 'signed-in' && <Check size={13} />}{loginLabel(login)}
                  </span>
                </label>
              ))}
            </div>
          )}
          {!scanning && (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
              <button className="flex items-center gap-1 text-text-secondary" type="button" aria-expanded={help}
                onClick={() => setHelp(!help)}>{t('安装与登录说明')} <ChevronDown size={13} /></button>
              <button className="text-primary" disabled={saving} onClick={() => onOpenSettings('providers')}>{t('使用 API Key')}</button>
            </div>
          )}
          {help && <div className="rounded-lg bg-canvas p-3 text-xs leading-relaxed space-y-2">
            <p>{t('在终端安装并登录，然后重新扫描。其他 CLI 请按官方说明安装，在设置中填写可执行文件路径。')}</p>
            <code className="block select-text">npm install -g @openai/codex<br/>codex login</code>
            <code className="block select-text">npm install -g @anthropic-ai/claude-code<br/>claude auth login</code>
            <code className="block select-text">npm install -g opencode-ai<br/>opencode auth login</code>
            <button disabled={saving} onClick={() => onOpenSettings('agents')} className="text-primary">{t('设置 CLI 路径')}</button>
          </div>}
        </div>
        <div className="flex flex-wrap items-center gap-2 px-6 pt-1 pb-5">
          <button type="button" disabled={scanning || saving} className="flex items-center gap-1.5 mr-auto text-xs text-text-secondary disabled:opacity-50" onClick={() => setScan(n => n + 1)}>
            <RefreshCw size={13} />{t('重新扫描')}
          </button>
          <button ref={skip} type="button" disabled={saving} className="px-2 py-2 rounded-lg hover:bg-canvas"
            onClick={onContinue}>{replay ? t('保留现有配置') : empty && !scanning ? t('先看看') : t('暂不关联')}</button>
          {!empty && !scanning && <button type="button" disabled={!checked.length || saving} onClick={() => void save()}
            className="px-3.5 py-2 rounded-lg text-white bg-primary hover:bg-primary-bright disabled:opacity-45">
            {saving ? t('正在关联…') : t('关联所选 ({0})', checked.length)}
          </button>}
        </div>
      </div>
    </div>
  )
}
