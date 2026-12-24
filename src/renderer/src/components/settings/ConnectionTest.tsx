import { useEffect, useRef, useState } from 'react'
import { t } from '../../../../shared/i18n'
import type { ConnectionResult } from '../../../../shared/onboarding'
import type { ToolType } from '../../../../shared/types'
import type { ProviderEditorState } from './ProvidersSettingsSection'

type ProbeProps = { editor: ProviderEditorState; model?: string } | { tool: ToolType; disabled?: boolean; inTip?: boolean }

export function ConnectionTest(props: ProbeProps) {
  const [running, setRunning] = useState(false)
  const [result, setResult] = useState<ConnectionResult>()
  const request = useRef(0)
  const editor = 'editor' in props ? props.editor : undefined
  const disabled = 'disabled' in props && props.disabled
  const model = 'editor' in props ? props.model : undefined
  const inTip = 'inTip' in props && props.inTip
  useEffect(() => {
    setResult(undefined)
    setRunning(false)
    return () => { request.current++ }
  }, [editor, disabled])

  const run = async () => {
    const round = ++request.current
    setRunning(true)
    setResult(undefined)
    try {
      const outcome = 'editor' in props
        ? await window.api.testModel({
            providerId: props.editor.id, baseUrl: props.editor.baseUrl,
            apiKey: props.editor.apiKeyInput.trim() || undefined, model: model ?? ''
          })
        : await window.api.verifyAgent(props.tool)
      if (round === request.current) setResult(outcome)
    } catch {
      if (round === request.current) setResult({ ok: false, error: t('验证失败，请检查登录状态、模型及网络后重试') })
    } finally {
      if (round === request.current) setRunning(false)
    }
  }

  return (
    <div className={`text-[11px] leading-relaxed flex flex-wrap gap-x-2 gap-y-1 items-center ${inTip ? 'mt-2' : ''}`}>
      <button type="button" onClick={() => void run()} disabled={running || disabled}
        className={inTip ? 'text-primary hover:underline disabled:opacity-50'
          : 'px-2 py-1 bg-white text-primary border border-[#CCDDFF] rounded-md hover:bg-[#EBF2FF] disabled:opacity-50'}>
        {running ? t('验证中…') : t('验证连接')}
      </button>
      <span className="text-text-secondary">
        {disabled ? t('请先保存路径并启用该 CLI')
          : t('发送一条测试消息，可能消耗模型用量。')}{model && ` (${model})`}
      </span>
      {result && <span role="status" className={`w-full ${result.ok ? 'text-[#16815D]' : 'text-[#B42318]'}`}>
        {result.ok ? t('连接成功') : result.error}
      </span>}
    </div>
  )
}
