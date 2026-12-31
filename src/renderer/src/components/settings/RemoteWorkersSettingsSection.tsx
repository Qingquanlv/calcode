import { useCallback, useEffect, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Loader2,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  Server,
  Terminal,
  Trash2,
  Unplug,
  XCircle
} from 'lucide-react'
import { TOOL_LABELS } from '../../../../shared/agents'
import { t } from '../../../../shared/i18n'
import type {
  RemoteWorkerConnectionStatus,
  RemoteWorkerInput,
  RemoteWorkerSummary,
  RemoteWorkerTestResult,
  SshConfigHostCandidate
} from '../../../../shared/types'

interface WorkerFormState {
  id?: string
  name: string
  note: string
  sshHost: string
  sshUser: string
  sshPort: string
  identityFile: string
  enabled: boolean
}

const EMPTY_FORM: WorkerFormState = {
  name: '',
  note: '',
  sshHost: '',
  sshUser: '',
  sshPort: '',
  identityFile: '',
  enabled: true
}

function statusMeta(status: RemoteWorkerConnectionStatus): {
  label: string
  bg: string
  text: string
  border: string
} {
  switch (status) {
    case 'connected':
      return { label: t('在线'), bg: '#ECFDF5', text: '#047857', border: '#A7F3D0' }
    case 'bootstrapping':
      return { label: t('自动部署中'), bg: '#EFF6FF', text: '#1D4ED8', border: '#BFDBFE' }
    case 'connecting':
      return { label: t('连接中'), bg: '#EFF6FF', text: '#1D4ED8', border: '#BFDBFE' }
    case 'auth_failed':
      return { label: t('认证失败'), bg: '#FEF2F2', text: '#B91C1C', border: '#FECACA' }
    case 'timeout':
      return { label: t('连接超时'), bg: '#FFF7ED', text: '#C2410C', border: '#FED7AA' }
    case 'error':
      return { label: t('异常'), bg: '#FEF2F2', text: '#B91C1C', border: '#FECACA' }
    case 'disconnected':
      return { label: t('未连接'), bg: '#F2F3F5', text: '#646A73', border: '#DEE0E3' }
    case 'offline':
    default:
      return { label: t('离线'), bg: '#F2F3F5', text: '#646A73', border: '#DEE0E3' }
  }
}

function formatEndpoint(worker: Pick<RemoteWorkerSummary, 'sshUser' | 'sshHost' | 'sshPort'>): string {
  const userPrefix = worker.sshUser ? `${worker.sshUser}@` : ''
  const portSuffix = worker.sshPort && worker.sshPort !== 22 ? `:${worker.sshPort}` : ''
  return `${userPrefix}${worker.sshHost}${portSuffix}`
}

function formatPlatform(platform: string | null | undefined): string {
  if (!platform) return ''
  if (platform === 'macos') return 'macOS'
  if (platform === 'windows') return 'Windows'
  if (platform === 'linux') return 'Linux'
  return platform
}

export function RemoteWorkersSettingsSection() {
  const [workers, setWorkers] = useState<RemoteWorkerSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const [form, setForm] = useState<WorkerFormState | null>(null)
  const [saving, setSaving] = useState(false)
  const [testingForm, setTestingForm] = useState(false)
  const [formTestResult, setFormTestResult] = useState<RemoteWorkerTestResult | null>(null)

  const [busyWorkerId, setBusyWorkerId] = useState<string | null>(null)
  const [workerTestResults, setWorkerTestResults] = useState<Record<string, RemoteWorkerTestResult>>({})

  const [sshHosts, setSshHosts] = useState<SshConfigHostCandidate[]>([])
  const [showSshImport, setShowSshImport] = useState(false)
  const [loadingSshHosts, setLoadingSshHosts] = useState(false)

  const loadWorkers = useCallback(async () => {
    if (!window.api?.listRemoteWorkers) {
      setLoading(false)
      return
    }
    try {
      const list = await window.api.listRemoteWorkers()
      setWorkers(list)
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadWorkers()
    const unsub = window.api?.onRemoteWorkersUpdated?.((next) => {
      setWorkers(next)
    })
    return () => {
      unsub?.()
    }
  }, [loadWorkers])

  const buildInputFromForm = (draft: WorkerFormState): RemoteWorkerInput => {
    const trimmedPort = draft.sshPort.trim()
    const parsedPort = trimmedPort ? Number.parseInt(trimmedPort, 10) : null
    return {
      ...(draft.id ? { id: draft.id } : {}),
      name: draft.name.trim() || draft.sshHost.trim(),
      note: draft.note.trim() || null,
      sshHost: draft.sshHost.trim(),
      sshUser: draft.sshUser.trim() || null,
      sshPort: parsedPort !== null && Number.isFinite(parsedPort) ? parsedPort : null,
      identityFile: draft.identityFile.trim() || null,
      enabled: draft.enabled
    }
  }

  const handleOpenImportSsh = async () => {
    if (showSshImport) {
      setShowSshImport(false)
      return
    }
    if (!window.api?.listSshConfigHosts) return
    setLoadingSshHosts(true)
    setError(null)
    try {
      const list = await window.api.listSshConfigHosts()
      setSshHosts(list)
      setShowSshImport(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoadingSshHosts(false)
    }
  }

  const handlePickSshCandidate = (candidate: SshConfigHostCandidate) => {
    setFormTestResult(null)
    setShowSshImport(false)
    setForm({
      name: candidate.alias,
      note: candidate.hostName ? `SSH: ${candidate.hostName}` : '',
      sshHost: candidate.alias,
      sshUser: candidate.user ?? '',
      sshPort: candidate.port ? String(candidate.port) : '',
      identityFile: candidate.identityFile ?? '',
      enabled: true
    })
  }

  const handleStartEdit = (worker: RemoteWorkerSummary) => {
    setError(null)
    setNotice(null)
    setFormTestResult(null)
    setShowSshImport(false)
    setForm({
      id: worker.id,
      name: worker.name,
      note: worker.note ?? '',
      sshHost: worker.sshHost,
      sshUser: worker.sshUser ?? '',
      sshPort: worker.sshPort ? String(worker.sshPort) : '',
      identityFile: worker.identityFile ?? '',
      enabled: worker.enabled
    })
  }

  const handleTestForm = async () => {
    if (!form || !window.api?.testRemoteWorkerConnection) return
    if (!form.sshHost.trim()) {
      setError(t('请输入 SSH 主机地址或别名'))
      return
    }
    setTestingForm(true)
    setError(null)
    setFormTestResult(null)
    try {
      const res = await window.api.testRemoteWorkerConnection(buildInputFromForm(form))
      setFormTestResult(res)
    } catch (err) {
      setFormTestResult({
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setTestingForm(false)
    }
  }

  const handleSaveForm = async () => {
    if (!form || !window.api?.saveRemoteWorker) return
    if (!form.sshHost.trim()) {
      setError(t('请输入 SSH 主机地址或别名'))
      return
    }
    setSaving(true)
    setError(null)
    setNotice(null)
    try {
      const saved = await window.api.saveRemoteWorker(buildInputFromForm(form))
      setWorkers((prev) => {
        const idx = prev.findIndex((item) => item.id === saved.id)
        if (idx >= 0) {
          const next = [...prev]
          next[idx] = saved
          return next
        }
        return [saved, ...prev]
      })
      setForm(null)
      setFormTestResult(null)
      setNotice(t('已保存远程工作机「{0}」', saved.name))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleTestExisting = async (worker: RemoteWorkerSummary) => {
    if (!window.api?.testRemoteWorkerConnection) return
    setBusyWorkerId(worker.id)
    setError(null)
    try {
      const res = await window.api.testRemoteWorkerConnection({ workerId: worker.id })
      setWorkerTestResults((prev) => ({ ...prev, [worker.id]: res }))
    } catch (err) {
      setWorkerTestResults((prev) => ({
        ...prev,
        [worker.id]: { ok: false, error: err instanceof Error ? err.message : String(err) }
      }))
    } finally {
      setBusyWorkerId(null)
    }
  }

  const handleToggleConnection = async (worker: RemoteWorkerSummary) => {
    setBusyWorkerId(worker.id)
    setError(null)
    try {
      const updated =
        worker.runtime.status === 'connected'
          ? await window.api?.disconnectRemoteWorker?.(worker.id)
          : await window.api?.connectRemoteWorker?.(worker.id)
      if (updated) {
        setWorkers((prev) => prev.map((item) => (item.id === updated.id ? updated : item)))
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyWorkerId(null)
    }
  }

  const handleDeleteWorker = async (worker: RemoteWorkerSummary) => {
    if (
      !window.confirm(
        t('删除远程工作机「{0}」？已关联该工作机的项目将切回本机主控，不会删除远端机器上的任何文件。', worker.name)
      )
    ) {
      return
    }
    setBusyWorkerId(worker.id)
    setError(null)
    try {
      const res = await window.api?.deleteRemoteWorker?.(worker.id)
      if (res?.ok) {
        setWorkers((prev) => prev.filter((item) => item.id !== worker.id))
        setNotice(t('已移除远程工作机「{0}」', worker.name))
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyWorkerId(null)
    }
  }

  if (loading) {
    return (
      <div className="py-10 flex items-center justify-center text-[#8F959E] gap-2">
        <Loader2 className="w-4 h-4 animate-spin" />
        <span>{t('加载远程工作机列表...')}</span>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-1 min-w-0 flex-1">
          <h3 className="text-[14px] font-semibold text-[#1F2329] flex items-center gap-1.5">
            <Server className="w-4 h-4 text-[#245BDB]" />
            <span>{t('远程工作机（SSH Workers）')}</span>
          </h3>
          <p className="text-[12px] text-[#646A73] leading-relaxed">
            {t('当前电脑作为唯一主控，通过 SSH 直连多台远端工作机执行代码任务。远端无需安装 CalCode 客户端，首次连接时会自动部署单文件轻量 Worker（要求远端具备 Node.js >= 18 与免密 SSH 登录）。')}
          </p>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => void handleOpenImportSsh()}
            disabled={loadingSshHosts}
            className="h-8 px-2.5 rounded-md border border-[#DEE0E3] bg-white hover:bg-[#F5F6F7] text-[#4E5969] text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            {loadingSshHosts ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Download className="w-3.5 h-3.5" />
            )}
            <span>{t('从 SSH Config 导入')}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setError(null)
              setNotice(null)
              setFormTestResult(null)
              setShowSshImport(false)
              setForm({ ...EMPTY_FORM })
            }}
            className="h-8 px-3 rounded-md bg-[#245BDB] hover:bg-[#1E4EC2] text-white text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>{t('添加工作机')}</span>
          </button>
          <button
            type="button"
            onClick={() => void loadWorkers()}
            title={t('刷新状态')}
            aria-label={t('刷新状态')}
            className="h-8 w-8 rounded-md border border-[#DEE0E3] bg-white hover:bg-[#F5F6F7] text-[#646A73] inline-flex items-center justify-center cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {error && (
        <div role="alert" className="p-2.5 rounded-md bg-[#FEF3F2] border border-[#FECDCA] text-[#B42318] flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {notice && (
        <div role="status" className="p-2.5 rounded-md bg-[#EBF2FF] border border-[#C9DCFF] text-[#245BDB]">
          {notice}
        </div>
      )}

      {showSshImport && (
        <div className="rounded-lg border border-[#DEE0E3] bg-[#FAFBFC] p-3 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-[12px] font-semibold text-[#1F2329]">
              {t('选择本机 ~/.ssh/config 中的主机')}
            </span>
            <button
              type="button"
              onClick={() => setShowSshImport(false)}
              className="text-[11px] text-[#646A73] hover:text-[#1F2329] cursor-pointer"
            >
              {t('收起')}
            </button>
          </div>
          {sshHosts.length === 0 ? (
            <p className="text-[12px] text-[#8F959E]">{t('未在 ~/.ssh/config 中发现可用主机条目，请手动填写。')}</p>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-48 overflow-y-auto">
              {sshHosts.map((host) => (
                <button
                  key={host.alias}
                  type="button"
                  onClick={() => handlePickSshCandidate(host)}
                  className="text-left p-2 rounded-md border border-[#E5E7EB] bg-white hover:border-[#245BDB] hover:bg-[#F5F8FF] transition-colors cursor-pointer"
                >
                  <div className="font-medium text-[#1F2329] truncate">{host.alias}</div>
                  <div className="text-[11px] text-[#646A73] font-mono truncate">
                    {[host.user ? `${host.user}@` : '', host.hostName || host.alias, host.port ? `:${host.port}` : ''].join('')}
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {form && (
        <div className="rounded-lg border border-[#C9DCFF] bg-[#F8FAFF] p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h4 className="text-[13px] font-semibold text-[#1F2329]">
              {form.id ? t('编辑远程工作机') : t('新增远程工作机')}
            </h4>
            <label className="inline-flex items-center gap-1.5 text-[12px] text-[#4E5969] cursor-pointer">
              <input
                type="checkbox"
                checked={form.enabled}
                onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
              />
              <span>{t('启用并自动连接')}</span>
            </label>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="space-y-1">
              <span className="block text-[11px] font-medium text-[#4E5969]">{t('工作机名称')}</span>
              <input
                type="text"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder={t('例如：GPU 编译机 / 公司 Mac Studio')}
                className="w-full h-8 px-2.5 bg-white border border-[#DEE0E3] rounded-md text-[12px] text-[#1F2329] outline-none focus:border-[#245BDB]"
              />
            </label>
            <label className="space-y-1">
              <span className="block text-[11px] font-medium text-[#4E5969]">
                {t('SSH 主机地址或别名')}
                <span className="text-[#DC2626] ml-0.5">*</span>
              </span>
              <input
                type="text"
                value={form.sshHost}
                onChange={(e) => setForm({ ...form, sshHost: e.target.value })}
                placeholder={t('例如：dev-box 或 192.168.1.50')}
                className="w-full h-8 px-2.5 bg-white border border-[#DEE0E3] rounded-md text-[12px] font-mono text-[#1F2329] outline-none focus:border-[#245BDB]"
              />
            </label>
            <label className="space-y-1">
              <span className="block text-[11px] font-medium text-[#4E5969]">{t('SSH 用户名（可选）')}</span>
              <input
                type="text"
                value={form.sshUser}
                onChange={(e) => setForm({ ...form, sshUser: e.target.value })}
                placeholder={t('留空则使用 SSH Config 或默认用户')}
                className="w-full h-8 px-2.5 bg-white border border-[#DEE0E3] rounded-md text-[12px] font-mono text-[#1F2329] outline-none focus:border-[#245BDB]"
              />
            </label>
            <label className="space-y-1">
              <span className="block text-[11px] font-medium text-[#4E5969]">{t('SSH 端口（可选）')}</span>
              <input
                type="number"
                min={1}
                max={65535}
                value={form.sshPort}
                onChange={(e) => setForm({ ...form, sshPort: e.target.value })}
                placeholder="22"
                className="w-full h-8 px-2.5 bg-white border border-[#DEE0E3] rounded-md text-[12px] font-mono text-[#1F2329] outline-none focus:border-[#245BDB]"
              />
            </label>
            <label className="space-y-1 sm:col-span-2">
              <span className="block text-[11px] font-medium text-[#4E5969]">{t('SSH 私钥路径（可选）')}</span>
              <input
                type="text"
                value={form.identityFile}
                onChange={(e) => setForm({ ...form, identityFile: e.target.value })}
                placeholder="~/.ssh/id_ed25519"
                className="w-full h-8 px-2.5 bg-white border border-[#DEE0E3] rounded-md text-[12px] font-mono text-[#1F2329] outline-none focus:border-[#245BDB]"
              />
            </label>
            <label className="space-y-1 sm:col-span-2">
              <span className="block text-[11px] font-medium text-[#4E5969]">{t('备注（可选）')}</span>
              <input
                type="text"
                value={form.note}
                onChange={(e) => setForm({ ...form, note: e.target.value })}
                placeholder={t('例如：内网 Linux 构建节点、含 RTX 4090')}
                className="w-full h-8 px-2.5 bg-white border border-[#DEE0E3] rounded-md text-[12px] text-[#1F2329] outline-none focus:border-[#245BDB]"
              />
            </label>
          </div>

          {formTestResult && (
            <div
              className={`p-2.5 rounded-md border flex items-start gap-2 text-[12px] ${
                formTestResult.ok
                  ? 'bg-[#ECFDF5] border-[#A7F3D0] text-[#047857]'
                  : 'bg-[#FEF3F2] border-[#FECDCA] text-[#B42318]'
              }`}
            >
              {formTestResult.ok ? (
                <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
              ) : (
                <XCircle className="w-4 h-4 shrink-0 mt-0.5" />
              )}
              <div className="min-w-0 space-y-0.5">
                {formTestResult.ok ? (
                  <>
                    <div className="font-medium">
                      {t(
                        '连接成功 · {0}ms · {1} · Node {2}',
                        formTestResult.latencyMs ?? 0,
                        formatPlatform(formTestResult.platform) || 'Remote',
                        formTestResult.nodeVersion ?? '—'
                      )}
                      {formTestResult.bootstrapped ? ` · ${t('已自动部署轻量 Worker')}` : ''}
                    </div>
                    {formTestResult.detectedTools && formTestResult.detectedTools.length > 0 && (
                      <div className="text-[11px] opacity-90">
                        {t(
                          '已检测到 CLI：{0}',
                          formTestResult.detectedTools.map((tool) => TOOL_LABELS[tool] ?? tool).join(' / ')
                        )}
                      </div>
                    )}
                  </>
                ) : (
                  <div>{formTestResult.error}</div>
                )}
              </div>
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={() => void handleTestForm()}
              disabled={testingForm || saving || !form.sshHost.trim()}
              className="h-8 px-3 rounded-md border border-[#DEE0E3] bg-white hover:bg-[#F5F6F7] text-[#1F2329] text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              {testingForm ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Terminal className="w-3.5 h-3.5" />}
              <span>{testingForm ? t('测试与部署中...') : t('测试连接并自动部署')}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setForm(null)
                setFormTestResult(null)
              }}
              disabled={saving}
              className="h-8 px-3 rounded-md border border-[#DEE0E3] bg-white hover:bg-[#F5F6F7] text-[#646A73] text-[12px] cursor-pointer"
            >
              {t('取消')}
            </button>
            <button
              type="button"
              onClick={() => void handleSaveForm()}
              disabled={saving || !form.sshHost.trim()}
              className="h-8 px-3.5 rounded-md bg-[#245BDB] hover:bg-[#1E4EC2] text-white text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>{t('保存工作机')}</span>
            </button>
          </div>
        </div>
      )}

      {workers.length === 0 ? (
        <div className="rounded-lg border border-dashed border-[#D0D3D8] bg-[#FAFBFC] py-8 px-4 text-center space-y-2">
          <Server className="w-7 h-7 text-[#C2C6CE] mx-auto" />
          <div className="text-[13px] font-medium text-[#1F2329]">{t('尚未配置远程工作机')}</div>
          <p className="text-[12px] text-[#8F959E] max-w-md mx-auto">
            {t('添加远程 Linux / macOS 工作机后，可在「自动化 → 项目配置」中将项目绑定到指定工作机，由主控统一调度与验收。')}
          </p>
        </div>
      ) : (
        <div className="space-y-2.5">
          {workers.map((worker) => {
            const meta = statusMeta(worker.runtime.status)
            const busy = busyWorkerId === worker.id
            const connected = worker.runtime.status === 'connected'
            const testRes = workerTestResults[worker.id]
            const platform = formatPlatform(worker.runtime.platform)
            const nodeVer = worker.runtime.nodeVersion
            const tools = worker.runtime.detectedTools
            return (
              <div
                key={worker.id}
                data-remote-worker-id={worker.id}
                className="rounded-lg border border-[#E5E7EB] bg-white p-3.5 space-y-2"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[13px] font-semibold text-[#1F2329] truncate">{worker.name}</span>
                      <span
                        style={{ backgroundColor: meta.bg, color: meta.text, borderColor: meta.border }}
                        className="px-1.5 py-[1px] text-[10.5px] font-medium rounded border"
                      >
                        {meta.label}
                      </span>
                      {connected && worker.runtime.latencyMs !== null && (
                        <span className="text-[11px] text-[#646A73] tabular-nums">{worker.runtime.latencyMs}ms</span>
                      )}
                      {worker.runtime.activeRuns > 0 && (
                        <span className="px-1.5 py-[1px] text-[10.5px] rounded bg-[#EFF6FF] text-[#1D4ED8] border border-[#BFDBFE]">
                          {t('{0} 项运行中', worker.runtime.activeRuns)}
                        </span>
                      )}
                    </div>
                    <div className="text-[11.5px] text-[#646A73] font-mono truncate">
                      {formatEndpoint(worker)}
                      {worker.identityFile ? ` · -i ${worker.identityFile}` : ''}
                    </div>
                    {worker.note && (
                      <div className="text-[11.5px] text-[#8F959E]">{worker.note}</div>
                    )}
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleTestExisting(worker)}
                      className="h-7 px-2 rounded border border-[#DEE0E3] bg-white hover:bg-[#F5F6F7] text-[#4E5969] text-[11.5px] cursor-pointer disabled:opacity-50"
                    >
                      {t('测试')}
                    </button>
                    <button
                      type="button"
                      disabled={busy || !worker.enabled}
                      onClick={() => void handleToggleConnection(worker)}
                      className="h-7 px-2 rounded border border-[#DEE0E3] bg-white hover:bg-[#F5F6F7] text-[#4E5969] text-[11.5px] inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                    >
                      {busy ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : connected ? (
                        <Unplug className="w-3 h-3" />
                      ) : (
                        <Plug className="w-3 h-3" />
                      )}
                      <span>{connected ? t('断开') : t('连接')}</span>
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleStartEdit(worker)}
                      title={t('编辑')}
                      aria-label={t('编辑')}
                      className="h-7 w-7 rounded border border-[#DEE0E3] bg-white hover:bg-[#F5F6F7] text-[#646A73] inline-flex items-center justify-center cursor-pointer disabled:opacity-50"
                    >
                      <Pencil className="w-3 h-3" />
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleDeleteWorker(worker)}
                      title={t('删除')}
                      aria-label={t('删除')}
                      className="h-7 w-7 rounded border border-[#DEE0E3] bg-white hover:bg-[#FEF2F2] hover:text-[#B91C1C] text-[#646A73] inline-flex items-center justify-center cursor-pointer disabled:opacity-50"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                </div>

                {(platform || nodeVer || tools.length > 0) && (
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[#646A73] pt-1 border-t border-[#F2F3F5]">
                    {platform && <span>{platform}</span>}
                    {nodeVer && <span>Node {nodeVer}</span>}
                    {worker.runtime.workerVersion && (
                      <span className="font-mono">worker:{worker.runtime.workerVersion.slice(0, 8)}</span>
                    )}
                    {tools.length > 0 && (
                      <span>
                        {t('可用智能体：{0}', tools.map((tool) => TOOL_LABELS[tool] ?? tool).join(' / '))}
                      </span>
                    )}
                  </div>
                )}

                {worker.runtime.lastError && !connected && (
                  <div className="text-[11.5px] text-[#B42318] bg-[#FEF3F2] border border-[#FECDCA] rounded px-2.5 py-1.5">
                    {worker.runtime.lastError}
                  </div>
                )}

                {testRes && (
                  <div
                    className={`text-[11.5px] rounded px-2.5 py-1.5 border ${
                      testRes.ok
                        ? 'bg-[#ECFDF5] border-[#A7F3D0] text-[#047857]'
                        : 'bg-[#FEF3F2] border-[#FECDCA] text-[#B42318]'
                    }`}
                  >
                    {testRes.ok
                      ? t(
                          '连通性正常 · {0}ms · {1} · Node {2}',
                          testRes.latencyMs ?? 0,
                          formatPlatform(testRes.platform) || 'Remote',
                          testRes.nodeVersion ?? '—'
                        )
                      : testRes.error}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
