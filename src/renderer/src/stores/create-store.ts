import { useSyncExternalStore } from 'react'
import { createStore, type StateCreator, type StoreApi } from 'zustand/vanilla'
import type { ElectronAPI } from '../../../shared/types'

export type BoundStore<T> = {
  (): T
  <U>(selector: (state: T) => U): U
} & StoreApi<T>

const identity = <T>(state: T): T => state

export function resolveWindowApi<T extends Partial<ElectronAPI>>(override?: T): T | undefined {
  if (override) return override
  if (typeof globalThis !== 'undefined' && 'window' in globalThis) {
    return (globalThis as { window?: { api?: ElectronAPI } }).window?.api as T | undefined
  }
  return undefined
}

/**
 * Thin React 19 wrapper around `zustand/vanilla` that binds directly to `useSyncExternalStore`
 * from `react` so both live renders, SSR tests, and mocked-React unit harnesses share the same
 * React dispatcher and live store snapshot.
 */
export function createBoundStore<T>(initializer: StateCreator<T, [], []>): BoundStore<T> {
  const api = createStore<T>(initializer)
  const useBoundStore = (<U = T>(selector: (state: T) => U = identity as (state: T) => U): U =>
    useSyncExternalStore(
      api.subscribe,
      () => selector(api.getState()),
      () => selector(api.getState())
    )) as BoundStore<T>
  Object.assign(useBoundStore, api)
  return useBoundStore
}
