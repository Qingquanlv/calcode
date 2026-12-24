import { ConnectionTest } from './ConnectionTest'
import type { Dispatch, SetStateAction } from 'react'
import {
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  KeyRound,
  Loader2,
  Pencil,
  Plus,
  Sparkles,
  Trash2,
  X
} from 'lucide-react'
import { t } from '../../../../shared/i18n'
import {
  LLM_PROVIDER_PRESETS,
  type LlmProviderPreset
} from '../../../../shared/llm-provider-presets'
import type {
  AppSettings,
  LlmProviderAuthMode,
  LlmProviderConfig
} from '../../../../shared/types'
import { ProviderBrandIcon } from '../ProviderBrandIcon'

export interface ProviderEditorState {
  id?: string
  presetId: string
  name: string
  authMode: LlmProviderAuthMode
  baseUrl: string
  apiKeyInput: string
  models: string[]
  modelDraft: string
  enabled: boolean
}

export function parseModelIds(text: string): string[] {
  return text.split(/[,，;；\s]+/).filter(Boolean)
}

interface ProvidersSettingsSectionProps {
  initial: AppSettings
  llmProviders: LlmProviderConfig[]
  defaultModel: { providerId: string; model: string } | null
  onSetDefaultModel: (model: { providerId: string; model: string } | null) => void
  pickingPreset: boolean
  onSetPickingPreset: Dispatch<SetStateAction<boolean>>
  editor: ProviderEditorState | null
  onSetEditor: Dispatch<SetStateAction<ProviderEditorState | null>>
  editingProvider: boolean
  originChanged: boolean
  canReuseKey: boolean
  needsNewKey: boolean
  discoveringModels: boolean
  discoveredModels: string[]
  modelFilter: string
  onSetModelFilter: (value: string) => void
  customPrompt: string
  onSetCustomPrompt: (value: string) => void
  showCustomPrompt: boolean
  onSetShowCustomPrompt: Dispatch<SetStateAction<boolean>>
  onClearDiscovery: () => void
  onClearError: () => void
  onSetProviderNotice: (notice: Parameters<typeof t> | null) => void
  onStartEditing: (draft: ProviderEditorState) => void
  onDiscoverModels: () => void
  onToggleProviderEnabled: (prov: LlmProviderConfig) => void
  onDeleteProvider: (prov: LlmProviderConfig) => void
}

export function ProvidersSettingsSection({
  initial,
  llmProviders,
  defaultModel,
  onSetDefaultModel,
  pickingPreset,
  onSetPickingPreset,
  editor,
  onSetEditor,
  editingProvider,
  originChanged,
  canReuseKey,
  needsNewKey,
  discoveringModels,
  discoveredModels,
  modelFilter,
  onSetModelFilter,
  customPrompt,
  onSetCustomPrompt,
  showCustomPrompt,
  onSetShowCustomPrompt,
  onClearDiscovery,
  onClearError,
  onSetProviderNotice,
  onStartEditing,
  onDiscoverModels,
  onToggleProviderEnabled,
  onDeleteProvider
}: ProvidersSettingsSectionProps) {
  const openPresetEditor = (preset: LlmProviderPreset) => {
    onStartEditing({
      presetId: preset.id,
      name: preset.id === 'custom' ? '' : preset.name,
      authMode: preset.authMode,
      baseUrl: preset.baseUrl,
      apiKeyInput: '',
      models: [...preset.defaultModels],
      modelDraft: '',
      enabled: true
    })
  }

  const openEditExistingProvider = (prov: LlmProviderConfig) => {
    onStartEditing({
      id: prov.id,
      presetId: prov.presetId,
      name: prov.name,
      authMode: prov.authMode,
      baseUrl: prov.baseUrl,
      apiKeyInput: '',
      models: [...prov.models],
      modelDraft: '',
      enabled: prov.enabled
    })
  }

  const handleAddDraftModel = () => {
    if (!editor) return
    const ids = parseModelIds(editor.modelDraft)
    if (!ids.length) return
    onSetEditor((prev) => {
      if (!prev) return prev
      return {
        ...prev,
        models: [...new Set([...prev.models, ...ids])],
        modelDraft: ''
      }
    })
  }

  const handleToggleModel = (modelId: string) => {
    onSetEditor((prev) => {
      if (!prev) return prev
      const exists = prev.models.includes(modelId)
      return {
        ...prev,
        models: exists ? prev.models.filter((m) => m !== modelId) : [...prev.models, modelId]
      }
    })
  }

  const matchingModels = discoveredModels.filter(model =>
    model.toLowerCase().includes(modelFilter.trim().toLowerCase()))
  const codingPlanPresets = LLM_PROVIDER_PRESETS.filter((p) => p.authMode === 'coding-plan')
  const apiKeyPresets = LLM_PROVIDER_PRESETS.filter((p) => p.authMode === 'api-key')

  return (
    <section className="space-y-4">
      <div className="flex items-start justify-between gap-2">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <span className="text-[13px] font-semibold text-[#1F2329]">
              {t('AI 提供商账户')}
            </span>
            {llmProviders.length > 0 && (
              <span className="text-xs text-text-secondary tabular-nums">
                {t('已就绪 {0} 个', llmProviders.filter(p => p.enabled && p.hasApiKey).length)}
              </span>
            )}
          </div>
          <p className="text-xs text-text-secondary">
            {t('通过 API Key 或 Coding Plan 为主会话和会话总结配置模型。')}
          </p>
        </div>
        <button
          type="button"
          hidden={editingProvider}
          aria-expanded={pickingPreset}
          onClick={() => {
            onClearError()
            onSetProviderNotice(null)
            onSetPickingPreset((prev) => !prev)
          }}
          className="shrink-0 h-7 px-2.5 inline-flex items-center gap-1 text-[11px] font-medium text-white bg-[#245BDB] hover:bg-[#3370FF] rounded-md transition-colors cursor-pointer"
        >
          <Plus className="w-3.5 h-3.5" />
          <span>{t('添加提供商')}</span>
        </button>
      </div>

      {/* Preset Picker Panel (OpenChamber style: Coding Plan + API Key) */}
      {pickingPreset && !editor && (
        <div className="p-3.5 rounded-xl border border-[#C9DCFF] bg-[#F8FAFF] space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-[12px] font-semibold text-[#1F2329]">
              {t('选择要接入的 AI 提供商')}
            </span>
            <button
              type="button"
              onClick={() => onSetPickingPreset(false)}
              className="text-[11px] text-[#8F959E] hover:text-[#1F2329] cursor-pointer"
            >
              {t('收起')}
            </button>
          </div>

          <div className="space-y-1.5">
            <div className="text-[10.5px] font-medium text-[#245BDB] flex items-center gap-1">
              <Sparkles className="w-3 h-3" />
              <span>{t('Coding Plan 订阅计划')}</span>
            </div>
            <div className="grid grid-cols-2 gap-2">
              {codingPlanPresets.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => openPresetEditor(preset)}
                  className="p-2.5 rounded-lg bg-white hover:bg-[#EBF2FF]/60 border border-[#E5E7EB] hover:border-[#C9DCFF] text-left flex items-start gap-2.5 transition-colors cursor-pointer"
                >
                  <span className="w-7 h-7 rounded-lg bg-[#F5F6F7] text-[#1F2329] flex items-center justify-center shrink-0">
                    <ProviderBrandIcon presetId={preset.id} className="w-4 h-4" />
                  </span>
                  <div className="min-w-0">
                    <div className="text-[12px] font-semibold text-[#1F2329] truncate">
                      {preset.name}
                    </div>
                    <div className="text-[10px] text-[#8F959E] truncate mt-0.5">
                      {preset.description}
                    </div>
                  </div>
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="text-[10.5px] font-medium text-[#646A73] flex items-center gap-1">
              <KeyRound className="w-3 h-3" />
              <span>{t('API Key 接口 / 自定义兼容端点')}</span>
            </div>
            <div className="grid grid-cols-2 gap-2">
              {apiKeyPresets.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => openPresetEditor(preset)}
                  className="p-2.5 rounded-lg bg-white hover:bg-[#F5F6F7] border border-[#E5E7EB] hover:border-[#C9DCFF] text-left flex items-start gap-2.5 transition-colors cursor-pointer"
                >
                  <span className="w-7 h-7 rounded-lg bg-[#F5F6F7] text-[#1F2329] flex items-center justify-center shrink-0">
                    <ProviderBrandIcon presetId={preset.id} className="w-4 h-4" />
                  </span>
                  <div className="min-w-0">
                    <div className="text-[12px] font-semibold text-[#1F2329] truncate">
                      {preset.name}
                    </div>
                    <div className="text-[10px] text-[#8F959E] truncate mt-0.5">
                      {preset.description}
                    </div>
                  </div>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Inline Provider Add/Edit Form */}
      {editor && (
        <div className="p-4 rounded-xl border border-[#C9DCFF] bg-[#FAFBFD] space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="w-6 h-6 rounded-md bg-white border border-[#EBEDF0] flex items-center justify-center text-[#1F2329]">
                <ProviderBrandIcon presetId={editor.presetId} className="w-3.5 h-3.5" />
              </span>
              <span className="text-[12.5px] font-semibold text-[#1F2329]">
                {editor.id ? t('编辑提供商 · {0}', editor.name) : t('配置新提供商')}
              </span>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <div className="space-y-1">
              <label htmlFor="provider-name" className="block text-[11px] font-medium text-[#646A73]">
                {t('提供商名称')}
              </label>
              <input
                id="provider-name"
                type="text"
                value={editor.name}
                onChange={(e) =>
                  onSetEditor((prev) => (prev ? { ...prev, name: e.target.value } : prev))
                }
                placeholder={t('例如：OpenCode Go / 公司中转')}
                className="w-full h-8 px-2.5 bg-white border border-[#DEE0E3] rounded-md text-xs outline-none focus:border-[#3370FF]"
              />
            </div>

            <div className="space-y-1">
              <label className="block text-[11px] font-medium text-[#646A73]">
                {t('计费 / 接入方式')}
              </label>
              <div className="grid grid-cols-2 gap-1 p-0.5 rounded-md bg-[#EAECEF] h-8">
                {(
                  [
                    { id: 'coding-plan', label: 'Coding Plan' },
                    { id: 'api-key', label: 'API Key' }
                  ] as const
                ).map((mode) => (
                  <button
                    key={mode.id}
                    type="button"
                    onClick={() =>
                      onSetEditor((prev) =>
                        prev ? { ...prev, authMode: mode.id } : prev
                      )
                    }
                    className={`rounded text-[11px] font-medium transition-colors cursor-pointer ${
                      editor.authMode === mode.id
                        ? 'bg-white text-[#245BDB] shadow-2xs'
                        : 'text-[#646A73] hover:text-[#1F2329]'
                    }`}
                  >
                    {mode.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="space-y-1">
            <label htmlFor="provider-url" className="block text-[11px] font-medium text-[#646A73]">
              {t('Base URL（OpenAI 兼容接口地址）')}
            </label>
            <input
              id="provider-url"
              type="text"
              value={editor.baseUrl}
              onChange={(e) => {
                onClearDiscovery()
                onClearError()
                const baseUrl = e.target.value
                const changedOrigin = URL.parse(editor.baseUrl)?.origin !== URL.parse(baseUrl)?.origin
                if (changedOrigin && editor.apiKeyInput) {
                  onSetEditor({ ...editor, baseUrl, apiKeyInput: '' })
                  onSetProviderNotice(['接口地址已变更，请重新填写该地址的密钥。'])
                } else {
                  onSetEditor({ ...editor, baseUrl })
                }
              }}
              placeholder="https://api.openai.com/v1"
              className="w-full h-8 px-2.5 bg-white border border-[#DEE0E3] rounded-md font-mono text-xs outline-none focus:border-[#3370FF]"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="provider-key" className="block text-[11px] font-medium text-[#646A73]">
              {editor.authMode === 'coding-plan'
                ? t('Coding Plan 密钥（本地加密保存）')
                : t('API Key（本地加密保存）')}
            </label>
            <div className="relative">
              <input
                id="provider-key"
                aria-describedby={originChanged ? 'provider-key-hint' : undefined}
                autoComplete="off"
                type="password"
                spellCheck={false}
                value={editor.apiKeyInput}
                onChange={e => {
                  onClearDiscovery()
                  onClearError()
                  onSetEditor({ ...editor, apiKeyInput: e.target.value })
                }}
                placeholder={
                  canReuseKey
                    ? t('••••••••••••（已加密保存，留空则保持不变）')
                    : t('粘贴你的 API Key 或 Coding Plan 密钥')
                }
                className="w-full h-8 pl-2.5 pr-8 bg-white border border-[#DEE0E3] rounded-md text-xs outline-none focus:border-[#3370FF]"
              />
            </div>
            {originChanged && (
              <p id="provider-key-hint" role="status" className="text-[11px] text-[#925400]">
                {t('接口地址的协议、域名或端口已变更，请重新填写对应密钥。')}
              </p>
            )}
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label className="text-[11px] font-medium text-[#646A73]">
                {t('可用模型列表（{0} 个）', editor.models.length)}
              </label>
              <button
                type="button"
                disabled={discoveringModels || needsNewKey}
                onClick={() => void onDiscoverModels()}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium text-[#245BDB] bg-white hover:bg-[#EBF2FF] border border-[#C9DCFF] transition-colors cursor-pointer disabled:opacity-50"
              >
                {discoveringModels ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : (
                  <Download className="w-3 h-3" />
                )}
                <span>{t('自动拉取模型')}</span>
              </button>
            </div>

            <div className="flex items-center gap-1.5">
              <input
                type="text"
                value={editor.modelDraft}
                onChange={(e) =>
                  onSetEditor((prev) =>
                    prev ? { ...prev, modelDraft: e.target.value } : prev
                  )
                }
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    handleAddDraftModel()
                  }
                }}
                aria-label={t('添加模型 ID')}
                onPaste={e => {
                  const value = e.clipboardData.getData('text')
                  if (!/[\r\n]/.test(value)) return
                  e.preventDefault()
                  const input = e.currentTarget
                  input.setRangeText(value.replace(/[\r\n]+/g, ', '), input.selectionStart ?? 0, input.selectionEnd ?? 0, 'end')
                  onSetEditor({ ...editor, modelDraft: input.value })
                }}
                placeholder={t('输入或粘贴模型 ID，逗号或换行分隔，回车添加')}
                className="flex-1 h-8 px-2.5 bg-white border border-[#DEE0E3] rounded-md font-mono text-xs outline-none focus:border-[#3370FF]"
              />
              <button
                type="button"
                onClick={handleAddDraftModel}
                className="h-8 px-2.5 rounded-md text-[11px] font-medium bg-white hover:bg-[#F2F3F5] border border-[#DEE0E3] text-[#1F2329] cursor-pointer"
              >
                {t('添加')}
              </button>
            </div>

            <ConnectionTest editor={editor} model={parseModelIds(editor.modelDraft)[0] || editor.models[0]} />
            {editor.models.length > 0 && (
              <div className="flex flex-wrap gap-1.5 pt-0.5">
                {editor.models.map((m) => (
                  <span
                    key={m}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-white border border-[#DEE0E3] text-[11px] font-mono text-[#1F2329]"
                  >
                    <span>{m}</span>
                    <button
                      type="button"
                      aria-label={t('移除模型 {0}', m)}
                      onClick={() => handleToggleModel(m)}
                      className="text-[#8F959E] hover:text-[#B42318] cursor-pointer"
                    >
                      <X className="w-2.5 h-2.5" />
                    </button>
                  </span>
                ))}
              </div>
            )}

            {discoveredModels.length > 0 && (
              <div data-discovered-models className="p-2 rounded-lg bg-white border border-[#EBEDF0] space-y-1.5">
                <div className="text-[10.5px] text-[#8F959E]">
                  {t('接口返回 {0} 个模型（点击切换加入）', discoveredModels.length)}
                  {discoveredModels.length > 10 && (
                    <input
                      type="search"
                      aria-label={t('筛选接口返回的模型')}
                      value={modelFilter}
                      onChange={e => onSetModelFilter(e.target.value)}
                      onKeyDown={e => { if (e.key === 'Enter') e.preventDefault() }}
                      placeholder={t('搜索模型')}
                      className="ml-2 rounded-md border border-[#DEE0E3] px-2 py-1 text-xs outline-none focus:border-[#3370FF]"
                    />
                  )}
                </div>
                <div className="flex flex-wrap gap-1 max-h-[110px] overflow-y-auto">
                  {!matchingModels.length && <span className="text-[#8F959E]">{t('未找到匹配的模型')}</span>}
                  {matchingModels.map((m) => {
                    const picked = editor.models.includes(m)
                    return (
                      <button
                        key={`disc-${m}`}
                        type="button"
                        onClick={() => handleToggleModel(m)}
                        className={`px-1.5 py-0.5 rounded text-[10.5px] font-mono border transition-colors cursor-pointer ${
                          picked
                            ? 'bg-[#EBF2FF] border-[#C9DCFF] text-[#245BDB]'
                            : 'bg-[#F5F6F7] border-transparent text-[#4E5969] hover:border-[#DEE0E3]'
                        }`}
                      >
                        {picked ? '✓ ' : '+ '}
                        {m}
                      </button>
                    )
                  })}
                </div>
              </div>
            )}
          </div>

        </div>
      )}

      {/* Configured Providers List */}
      {editor ? null : llmProviders.length === 0 ? (
        !pickingPreset && <p className="py-6 text-center text-text-secondary">{t('尚未配置 AI 提供商')}</p>
      ) : (
        <div className="border border-[#EBEDF0] rounded-xl divide-y divide-[#F0F1F4] overflow-hidden bg-white">
          {llmProviders.map((prov) => (
            <div
              key={prov.id}
              className="px-3.5 py-3 flex items-center justify-between gap-3 hover:bg-[#FAFBFD]"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <span className="w-8 h-8 rounded-lg bg-[#F5F6F7] text-[#1F2329] flex items-center justify-center shrink-0">
                  <ProviderBrandIcon presetId={prov.presetId} className="w-4 h-4" />
                </span>
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="font-semibold text-[#1F2329] truncate">
                      {prov.name}
                    </span>
                    <span
                      className={`px-1.5 py-0.2 rounded text-[10px] font-medium ${
                        prov.authMode === 'coding-plan'
                          ? 'bg-[#EBF2FF] text-[#245BDB]'
                          : 'bg-[#F2F3F5] text-[#646A73]'
                      }`}
                    >
                      {prov.authMode === 'coding-plan' ? 'Coding Plan' : 'API Key'}
                    </span>
                    <span
                      className={`px-1.5 py-0.2 rounded text-[10px] font-medium ${
                        prov.hasApiKey
                          ? 'bg-[#E6F4EA] text-[#16794C]'
                          : 'bg-[#FEF3F2] text-[#B42318]'
                      }`}
                    >
                      {prov.hasApiKey ? (
                        <span className="inline-flex items-center gap-0.5">
                          <Check className="w-2.5 h-2.5" />
                          {t('已配置密钥')}
                        </span>
                      ) : (
                        t('缺少密钥')
                      )}
                    </span>
                  </div>
                  <div className="flex items-center gap-1 min-w-0 text-[11px] text-[#8F959E] font-mono mt-0.5">
                    <span className="truncate" title={prov.baseUrl}>{prov.baseUrl}</span> ·
                    {prov.enabled && prov.hasApiKey && prov.models.length ? (
                      <select
                        aria-label={t('将 {0} 的模型设为默认', prov.name)}
                        title={t('选择主会话与总结的默认模型，保存设置后生效')}
                        className="max-w-[170px] truncate cursor-pointer hover:text-[#245BDB] focus:text-[#245BDB]"
                        value={(defaultModel?.providerId ?? initial.activeLlmProviderId) === prov.id
                          ? defaultModel?.model ?? initial.activeLlmModel ?? '' : ''}
                        onChange={e => onSetDefaultModel({ providerId: prov.id, model: e.target.value })}
                      >
                        <option value="" disabled>{t('{0} 个模型 · 设为默认', prov.models.length)}</option>
                        {prov.models.map(model => (
                          <option key={model} value={model}>
                            {(defaultModel?.providerId ?? initial.activeLlmProviderId) === prov.id &&
                              (defaultModel?.model ?? initial.activeLlmModel) === model ? t('默认 · ') : ''}{model}
                          </option>
                        ))}
                      </select>
                    ) : <span className="shrink-0">{t('{0} 个模型', prov.models.length)}</span>}
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  role="switch"
                  aria-label={t('启用 {0}', prov.name)}
                  aria-checked={prov.enabled}
                  title={prov.enabled ? t('已启用（点击停用）') : t('已停用（点击启用）')}
                  onClick={() => void onToggleProviderEnabled(prov)}
                  className={`w-8 h-4.5 rounded-full transition-colors p-0.5 cursor-pointer ${
                    prov.enabled ? 'bg-[#1F2329]' : 'bg-[#D0D3D8]'
                  }`}
                >
                  <span
                    className={`block w-3.5 h-3.5 rounded-full bg-white shadow-xs transition-transform ${
                      prov.enabled ? 'translate-x-3.5' : 'translate-x-0'
                    }`}
                  />
                </button>

                <button
                  type="button"
                  onClick={() => openEditExistingProvider(prov)}
                  aria-label={t('编辑 {0}', prov.name)}
                  title={t('编辑提供商与模型')}
                  className="p-1.5 rounded-md text-[#646A73] hover:text-[#1F2329] hover:bg-[#F2F3F5] cursor-pointer"
                >
                  <Pencil className="w-3.5 h-3.5" />
                </button>

                <button
                  type="button"
                  onClick={() => void onDeleteProvider(prov)}
                  aria-label={t('删除 {0}', prov.name)}
                  title={t('删除提供商')}
                  className="p-1.5 rounded-md text-[#8F959E] hover:text-[#B42318] hover:bg-[#FEF3F2] cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Collapsible Global Custom Prompt */}
      <div hidden={editingProvider} className="pt-1 border-t border-[#F0F1F4]">
        <button
          type="button"
          onClick={() => onSetShowCustomPrompt((prev) => !prev)}
          className="inline-flex items-center gap-1 text-[11px] font-medium text-[#646A73] hover:text-[#1F2329] cursor-pointer"
        >
          {showCustomPrompt ? (
            <ChevronDown className="w-3.5 h-3.5" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5" />
          )}
          <span>{t('全局补充 Prompt（可选，用于会话 AI 总结）')}</span>
        </button>
        {showCustomPrompt && (
          <textarea
            rows={3}
            value={customPrompt}
            onChange={(e) => onSetCustomPrompt(e.target.value)}
            placeholder={t('例如：复盘重点关注架构演进与阻塞风险，语气简洁...')}
            className="mt-2 w-full p-2.5 bg-white border border-[#DEE0E3] rounded-lg outline-none focus:border-[#3370FF] text-[#1F2329] resize-y"
          />
        )}
      </div>
    </section>
  )
}
