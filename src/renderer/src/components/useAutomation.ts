import { getLocale, t } from '../../../shared/i18n'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { GithubAutomationSnapshot } from '../../../shared/types'
import { watchAutomationSnapshot } from '../utils/automation-snapshot'

export type AutomationToast = (message: string, type?: 'info' | 'success' | 'error') => void

/** The main process owns snapshot data. The renderer only stores draft edits and busy keys. */
export function useAutomation(onToast: AutomationToast) {
  const locale = getLocale()
  const [snapshot, setSnapshot] = useState<GithubAutomationSnapshot | null>()
  const watcher = useRef<ReturnType<typeof watchAutomationSnapshot> | null>(null)
  useEffect(() => {
    const subscription = watchAutomationSnapshot(window.api, setSnapshot, error => {
      setSnapshot(prev => prev ?? null)
      onToast(t('加载自动化数据失败：{0}', error instanceof Error ? error.message : String(error)), 'error')
    })
    watcher.current = subscription
    return () => {
      subscription.stop()
      watcher.current = null
    }
  }, [onToast, locale])

  const inFlight = useRef(new Set<string>())
  const [pendingActions, setPendingActions] = useState(new Set<string>())

  async function runAction(key: string, action: () => Promise<void | false>): Promise<boolean> {
    if (inFlight.current.has(key)) return false
    inFlight.current.add(key)
    setPendingActions(new Set(inFlight.current))
    try {
      if (await action() === false) return false
      await watcher.current?.refresh()
      return true
    } catch (err) {
      onToast(t('操作失败：{0}', err instanceof Error ? err.message : String(err)), 'error')
      return false
    } finally {
      inFlight.current.delete(key)
      setPendingActions(new Set(inFlight.current))
    }
  }

  const refresh = useCallback(() => {
    void watcher.current?.refresh()
  }, [])

  const retry = useCallback(() => {
    setSnapshot(undefined)
    void watcher.current?.refresh()
  }, [])

  return {
    snapshot,
    loading: snapshot === undefined,
    pendingActions,
    runAction,
    refresh,
    retry
  }
}

export type AutomationActions = Pick<ReturnType<typeof useAutomation>, 'runAction' | 'pendingActions'>
