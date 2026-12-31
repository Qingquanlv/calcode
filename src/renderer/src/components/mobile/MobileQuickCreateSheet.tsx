import { toLocalInput } from './mobile-tasks'
import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, ChevronDown, Info, Loader2, Mic, MicOff } from 'lucide-react'
import { TOOL_LABELS } from '../../../../shared/agents'
import { resolveEffectiveExecutionSkill, splitExecutionSkillsByEngine } from '../../../../shared/execution-skill'
import { getLocale, t } from '../../../../shared/i18n'
import type {
  AgentLauncherTool,
  AgentLaunchOption,
  CalendarLaunchMode,
  ProjectRecord,
  RemoteWorkerSummary,
  TagRecord,
  TaskPriority
} from '../../../../shared/types'
import { useExecutionSkills } from '../../hooks/useExecutionSkills'
import { MobileBottomSheet } from './MobileBottomSheet'

export interface MobileQuickCreateSheetProps {
  isOpen: boolean
  initialStartAt?: number | null
  projects: ProjectRecord[]
  tags: TagRecord[]
  agentOptions: AgentLaunchOption[]
  initialRemoteWorkers?: RemoteWorkerSummary[]
  onClose: () => void
  onCreated: (taskKey?: string) => void
  onToast: (message: string, type?: 'info' | 'success' | 'error') => void
}

export function MobileQuickCreateSheet({
  isOpen,
  initialStartAt,
  projects,
  tags,
  agentOptions,
  initialRemoteWorkers,
  onClose,
  onCreated,
  onToast
}: MobileQuickCreateSheetProps) {
  const [title, setTitle] = useState('')
  const [notes, setNotes] = useState('')
  const [remoteWorkers, setRemoteWorkers] = useState<RemoteWorkerSummary[]>(initialRemoteWorkers ?? [])
  const [workerId, setWorkerId] = useState<string>('')
  const [remoteCwd, setRemoteCwd] = useState<string>('')
  const [projectId, setProjectId] = useState<string>('')
  const [tagId, setTagId] = useState<string>('')
  const [priority, setPriority] = useState<TaskPriority>('P1')
  const [agentTool, setAgentTool] = useState<AgentLauncherTool | ''>('')
  const [agentModel, setAgentModel] = useState('')
  const [executionSkill, setExecutionSkill] = useState<string>('')
  const { skills: availableSkills, loading: loadingSkills } = useExecutionSkills(projectId || null, isOpen)
  const [launchMode, setLaunchMode] = useState<CalendarLaunchMode | 'backlog'>('immediate')
  const [startAtStr, setStartAtStr] = useState(() => toLocalInput(Date.now() + 5 * 60_000))
  const [durationMin, setDurationMin] = useState(60)
  const [createWorktree, setCreateWorktree] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [recording, setRecording] = useState(false)
  const [voicePartial, setVoicePartial] = useState('')
  const submitGuardRef = useRef(false)
  const wasOpenRef = useRef(false)
  const recordingRef = useRef(false)
  recordingRef.current = recording

  useEffect(() => {
    if (!isOpen) {
      wasOpenRef.current = false
      return
    }
    if (wasOpenRef.current) return
    wasOpenRef.current = true
    submitGuardRef.current = false
    if (initialStartAt && Number.isFinite(initialStartAt)) {
      setLaunchMode('scheduled')
      setStartAtStr(toLocalInput(initialStartAt))
    } else {
      setLaunchMode('immediate')
      setStartAtStr(toLocalInput(Date.now() + 5 * 60_000))
    }
    setDurationMin(60)
    setExecutionSkill('')
    setWorkerId('')
    setRemoteCwd('')
    const defaultAgent = agentOptions.find((a) => a.enabled && a.detected) ?? agentOptions[0]
    if (defaultAgent) {
      setAgentTool(defaultAgent.tool)
      setAgentModel(defaultAgent.defaultModel || '')
    } else {
      setAgentTool('')
      setAgentModel('')
    }
  }, [isOpen, initialStartAt, agentOptions])

  useEffect(() => {
    if (!isOpen) return
    const unsub = window.api.onVoiceInputEvent?.((evt) => {
      if (evt.type === 'ready') {
        setRecording(true)
      } else if (evt.type === 'partial') {
        setVoicePartial(evt.text ?? '')
      } else if (evt.type === 'final') {
        setRecording(false)
        setVoicePartial('')
        const spoken = (evt.text ?? '').trim()
        if (spoken) {
          setTitle((prev) => (prev.trim() ? prev : spoken.slice(0, 60)))
          setNotes((prev) => (prev.trim() ? `${prev}\n${spoken}` : spoken))
        }
      } else if (evt.type === 'error') {
        setRecording(false)
        setVoicePartial('')
        onToast(evt.error || t('语音识别失败'), 'error')
      } else if (evt.type === 'stopped') {
        setRecording(false)
        setVoicePartial('')
      }
    })
    return () => {
      unsub?.()
      if (recordingRef.current) void window.api.stopVoiceInput().catch(() => undefined)
    }
  }, [isOpen, onToast])

  useEffect(() => {
    if (!isOpen || initialRemoteWorkers !== undefined || typeof window === 'undefined') return
    let cancelled = false
    void window.api?.listRemoteWorkers?.()
      .then((list) => {
        if (!cancelled) setRemoteWorkers(list)
      })
      .catch(() => undefined)
    const unsub = window.api?.onRemoteWorkersUpdated?.((list) => {
      if (!cancelled) setRemoteWorkers(list)
    })
    return () => {
      cancelled = true
      unsub?.()
    }
  }, [isOpen, initialRemoteWorkers])

  const selectedWorker = workerId ? remoteWorkers.find((w) => w.id === workerId) ?? null : null
  const visibleProjects =
    remoteWorkers.length > 0
      ? projects.filter((p) => (p.workerId ?? '') === workerId)
      : projects
  const selectedAgent = agentOptions.find((a) => a.tool === agentTool) ?? null
  const selectedProject = projects.find((p) => p.id === projectId) ?? null
  const { nativeSkills, fallbackSkills } = splitExecutionSkillsByEngine(
    availableSkills,
    agentTool || null
  )

  // Reconcile executionSkill when project changes or project-scoped skills reload
  useEffect(() => {
    if (!executionSkill) return
    if (executionSkill === '__none__') {
      if (!selectedProject?.executionSkill?.trim()) setExecutionSkill('')
      return
    }
    if (!loadingSkills && !availableSkills.some((s) => s.id === executionSkill)) {
      setExecutionSkill('')
    }
  }, [availableSkills, executionSkill, loadingSkills, selectedProject?.executionSkill])

  const effectiveSkillId = resolveEffectiveExecutionSkill({
    taskSkill: executionSkill === '__none__' ? null : executionSkill || undefined,
    projectSkill: selectedProject?.executionSkill
  })
  const selectedSkillObj = effectiveSkillId
    ? availableSkills.find((skill) => skill.id === effectiveSkillId) ?? null
    : null
  const showAgySubagentWarning = Boolean(agentTool === 'agy' && selectedSkillObj?.requiresSubagents)
  const showCrossEngineHint = Boolean(
    agentTool && selectedSkillObj && !selectedSkillObj.nativeTools.includes(agentTool)
  )

  const handleToggleVoice = async () => {
    if (recording) {
      await window.api.stopVoiceInput().catch(() => undefined)
      setRecording(false)
      setVoicePartial('')
      return
    }
    const voiceLocale = getLocale() === 'en' ? 'en-US' : 'zh-CN'
    const res = await window.api.startVoiceInput(voiceLocale).catch((err) => ({
      ok: false,
      error: err instanceof Error ? err.message : String(err)
    }))
    if (!res.ok) {
      onToast(res.error || t('当前设备不支持语音输入'), 'error')
    } else {
      setRecording(true)
    }
  }

  const handleSubmit = async () => {
    if (submitGuardRef.current || submitting) return
    const cleanTitle = title.trim()
    if (!cleanTitle) {
      onToast(t('请输入任务标题'), 'error')
      return
    }
    const startAt = launchMode === 'scheduled' ? new Date(startAtStr).getTime() : Date.now()
    if (!Number.isFinite(startAt)) {
      onToast(t('请选择有效的开始时间'), 'error')
      return
    }
    submitGuardRef.current = true
    setSubmitting(true)
    try {
      const endAt = startAt + Math.max(15, durationMin) * 60_000
      const project = projects.find((p) => p.id === projectId) ?? null
      const tag = tags.find((item) => item.id === tagId) ?? null

      if (launchMode === 'backlog') {
        const { taskKey } = await window.api.createUnscheduledTask({
          title: cleanTitle,
          projectId: project?.id
        })
        setTitle('')
        setNotes('')
        onToast(t('已创建未排期任务'), 'success')
        onCreated(taskKey)
        onClose()
        return
      }

      await window.api.createScheduledTask({
        title: cleanTitle,
        notes: notes.trim() || undefined,
        description: notes.trim() || undefined,
        projectId: project?.id ?? null,
        projectName: project?.name ?? null,
        ...(!project && workerId ? { projectPath: remoteCwd.trim() || null } : {}),
        workerId: project ? (project.workerId ?? null) : (workerId || null),
        tagId: tag?.id ?? null,
        tagName: tag?.name ?? null,
        priority,
        agentTool: agentTool || null,
        agentModel: agentModel || null,
        ...(executionSkill === '__none__'
          ? { executionSkill: null }
          : executionSkill
            ? { executionSkill }
            : {}),
        autoCreateSession: Boolean(agentTool),
        createWorktree: Boolean(project && createWorktree),
        launchMode,
        startAt,
        endAt,
        durationMin
      })
      setTitle('')
      setNotes('')
      onToast(
        !agentTool
          ? t('已创建日程')
          : launchMode === 'immediate'
            ? t('已创建并提交立即执行')
            : t('已创建定时任务'),
        'success'
      )
      onCreated()
      onClose()
    } catch (err) {
      onToast(err instanceof Error ? err.message : t('创建任务失败'), 'error')
    } finally {
      setSubmitting(false)
      submitGuardRef.current = false
    }
  }

  const backlog = launchMode === 'backlog'
  const submitLabel = backlog
    ? t('创建任务')
    : !agentTool
      ? t('创建日程')
      : launchMode === 'immediate'
        ? t('立即执行任务')
        : t('创建定时排期')

  return (
    <MobileBottomSheet
      isOpen={isOpen}
      title={t('新建任务')}
      onClose={onClose}
      footer={
        <div className="sheet-actions">
          <button type="button" onClick={onClose}>
            {t('取消')}
          </button>
          <button
            type="button"
            className="solid"
            disabled={submitting || !title.trim()}
            onClick={() => void handleSubmit()}
          >
            {submitting && <Loader2 size={17} className="animate-spin" />}
            <span>{submitLabel}</span>
          </button>
        </div>
      }
    >
      <div className="mobile-form create-form" data-timing={launchMode}>
        <div className="form-field">
          <label htmlFor="mobile-task-title">{t('任务名称')}</label>
          <div className="voice-field">
            <input
              id="mobile-task-title"
              required
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={t('请输入任务标题')}
            />
            <button
              type="button"
              aria-label={recording ? t('停止语音输入') : t('语音输入')}
              aria-pressed={recording}
              onClick={() => void handleToggleVoice()}
            >
              {recording ? <MicOff size={19} /> : <Mic size={19} />}
            </button>
          </div>
          {recording && (
            <p className="form-hint" role="status">
              {voicePartial || t('正在聆听语音输入，请说出任务需求...')}
            </p>
          )}
        </div>
        {remoteWorkers.length > 0 && (
          <label className="form-field">
            {t('执行主机')}
            <select
              data-mobile-task-worker-select=""
              value={workerId}
              onChange={(e) => {
                const nextWorkerId = e.target.value
                setWorkerId(nextWorkerId)
                setRemoteCwd('')
                const curProj = projects.find((p) => p.id === projectId)
                if (curProj && (curProj.workerId ?? '') !== nextWorkerId) {
                  setProjectId('')
                  setExecutionSkill('')
                }
                const nextWorker = nextWorkerId
                  ? remoteWorkers.find((w) => w.id === nextWorkerId) ?? null
                  : null
                if (
                  nextWorker &&
                  nextWorker.runtime.detectedTools.length > 0 &&
                  (!agentTool || !nextWorker.runtime.detectedTools.includes(agentTool))
                ) {
                  const firstMatch = agentOptions.find((a) =>
                    nextWorker.runtime.detectedTools.includes(a.tool)
                  )
                  if (firstMatch) {
                    setAgentTool(firstMatch.tool)
                    setAgentModel(firstMatch.defaultModel || '')
                  }
                }
              }}
            >
              <option value="">{t('本机（主控）')}</option>
              {remoteWorkers.map((worker) => (
                <option key={worker.id} value={worker.id}>
                  {worker.name} ({worker.runtime.status === 'connected' ? t('在线') : t('离线')})
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="form-field">
          {t('所属项目')}
          <select
            value={projectId}
            onChange={(e) => {
              const nextProjId = e.target.value
              setProjectId(nextProjId)
              setExecutionSkill('')
              const matched = projects.find((p) => p.id === nextProjId)
              if (matched) {
                setWorkerId(matched.workerId ?? '')
                setRemoteCwd('')
              }
            }}
          >
            <option value="">{t('不指定项目')}</option>
            {visibleProjects.map((proj) => (
              <option key={proj.id} value={proj.id}>
                {proj.name}
              </option>
            ))}
          </select>
        </label>
        {workerId && !projectId && !backlog && (
          <label className="form-field">
            {t('远端工作目录（可选）')}
            <input
              type="text"
              value={remoteCwd}
              onChange={(e) => setRemoteCwd(e.target.value)}
              placeholder={t('留空则默认在远端用户主目录执行（如 /workspace/repo）')}
            />
          </label>
        )}
        <div className="mobile-segments">
          {(
            [
              { id: 'immediate', label: agentTool ? t('立即执行') : t('现在开始') },
              { id: 'scheduled', label: agentTool ? t('定时执行') : t('指定时间') },
              { id: 'backlog', label: t('暂不排期') }
            ] as const
          ).map((m) => (
            <button
              key={m.id}
              type="button"
              onClick={() => setLaunchMode(m.id)}
              aria-pressed={launchMode === m.id}
            >
              {m.label}
            </button>
          ))}
        </div>
        {backlog ? (
          <p className="form-hint">{t('仅保存标题和项目，不启动智能体。')}</p>
        ) : (
          <>
            {launchMode === 'scheduled' && (
              <div className="form-pair schedule-time">
                <label className="form-field">
                  {t('开始时间')}
                  <input
                    type="datetime-local"
                    required
                    value={startAtStr}
                    onChange={(e) => setStartAtStr(e.target.value)}
                  />
                </label>
                <label className="form-field">
                  {t('预计时长')}
                  <select value={durationMin} onChange={(e) => setDurationMin(Number(e.target.value))}>
                    {[30, 60, 120].map((min) => (
                      <option key={min} value={min}>
                        {min % 60 === 0 ? min / 60 + ' h' : min + ' min'}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            )}
            <label className="form-field">
              {t('任务说明')}
              <textarea
                rows={2}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder={t('补充上下文、验收标准或期望修改范围...')}
              />
            </label>
            <div className="form-pair">
              <label className="form-field">
                {t('执行智能体')}
                <select
                  value={agentTool}
                  onChange={(e) => {
                    const nextTool = e.target.value as AgentLauncherTool | ''
                    setAgentTool(nextTool)
                    setAgentModel(agentOptions.find((a) => a.tool === nextTool)?.defaultModel || '')
                  }}
                >
                  <option value="">{t('仅创建日程（不启动）')}</option>
                  {agentOptions.map((opt) => (
                    <option key={opt.tool} value={opt.tool}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="form-field">
                {t('模型（可选）')}
                <select
                  value={agentModel}
                  disabled={!selectedAgent?.models.length}
                  onChange={(e) => setAgentModel(e.target.value)}
                >
                  <option value="">{t('默认模型')}</option>
                  {(selectedAgent?.models ?? []).map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            {selectedWorker && selectedWorker.runtime.detectedTools.length > 0 && (
              <p className="form-hint">
                {t(
                  '可用智能体：{0}',
                  selectedWorker.runtime.detectedTools.map((tool) => TOOL_LABELS[tool] ?? tool).join(' / ')
                )}
              </p>
            )}
            <details className="form-disclosure">
              <summary>
                {t('任务设置')}
                <span>
                  {[
                    priority,
                    tags.find((tag) => tag.id === tagId)?.name,
                    executionSkill === '__none__'
                      ? null
                      : executionSkill || selectedProject?.executionSkill,
                    projectId && createWorktree && 'Git Worktree'
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
                <ChevronDown size={16} />
              </summary>
              <div className="form-pair">
                <label className="form-field">
                  {t('优先级')}
                  <select value={priority} onChange={(e) => setPriority(e.target.value as TaskPriority)}>
                    <option value="P0">P0 · {t('高优先级')}</option>
                    <option value="P1">P1 · {t('普通优先级')}</option>
                    <option value="P2">P2 · {t('低优先级')}</option>
                  </select>
                </label>
                <label className="form-field">
                  {t('标签分组')}
                  <select value={tagId} onChange={(e) => setTagId(e.target.value)}>
                    <option value="">{t('无标签')}</option>
                    {tags.map((item) => (
                      <option key={item.id} value={item.id}>
                        #{item.name}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <label className="form-field">
                {t('执行技能')}
                <select value={executionSkill} onChange={(e) => setExecutionSkill(e.target.value)}>
                  <option value="">
                    {selectedProject?.executionSkill?.trim()
                      ? t('跟随项目默认（{0}）', selectedProject.executionSkill.trim())
                      : t('不使用技能（标准直跑）')}
                  </option>
                  {selectedProject?.executionSkill?.trim() && (
                    <option value="__none__">{t('不使用技能（标准直跑）')}</option>
                  )}
                  {nativeSkills.length > 0 && (
                    <optgroup label={t('可用技能')}>
                      {nativeSkills.map((skill) => (
                        <option key={skill.id} value={skill.id}>
                          {skill.id}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  {fallbackSkills.length > 0 && (
                    <optgroup label={t('其他引擎技能（将降级读取 SKILL.md）')}>
                      {fallbackSkills.map((skill) => (
                        <option key={skill.id} value={skill.id}>
                          {skill.id}
                        </option>
                      ))}
                    </optgroup>
                  )}
                </select>
                {showAgySubagentWarning && (
                  <p className="form-hint flex items-start gap-1.5 text-[#B45309]">
                    <AlertTriangle size={14} className="shrink-0 mt-0.5" />
                    <span>
                      {t('该技能依赖多子智能体编排，AGY CLI 无头模式可能无法展开子智能体，建议改用 AGY Client / Claude Code / Codex。')}
                    </span>
                  </p>
                )}
                {showCrossEngineHint && (
                  <p className="form-hint flex items-start gap-1.5">
                    <Info size={14} className="shrink-0 mt-0.5 text-[#245BDB]" />
                    <span>{t('该技能非当前引擎原生格式，启动时将自动降级为读取其 SKILL.md 执行。')}</span>
                  </p>
                )}
              </label>
              {projectId && (
                <label className="flex items-center gap-2 text-sm min-h-11">
                  <input
                    type="checkbox"
                    checked={createWorktree}
                    onChange={(e) => setCreateWorktree(e.target.checked)}
                    className="size-4 accent-[var(--m-primary)]"
                  />
                  {t('自动在桌面端创建独立 Git Worktree 隔离开发')}
                </label>
              )}
            </details>
          </>
        )}
      </div>
    </MobileBottomSheet>
  )
}
