import { useCallback, useRef, useState, type RefObject } from 'react'
import { t } from '../../../shared/i18n'
import type { TaskChatImageAttachment, TaskChatImageBatchResult } from '../../../shared/types'
import {
  collectQueuedStorageNames,
  MAIN_QUEUE_KEY,
  type ChatQueuesMap
} from '../utils/chat-queue'
import { isImageFileCandidate, MAX_STAGED_IMAGES } from './TaskChatComposer'

const MAX_CLIENT_IMAGE_BYTES = 10 * 1024 * 1024

export function isRemoteRendererMode(): boolean {
  return typeof window !== 'undefined' && Boolean(window.__calcodeRemoteController)
}

export function pickBrowserImageFiles(doc?: Document): Promise<File[]> {
  const targetDoc = doc ?? (typeof document !== 'undefined' ? document : undefined)
  if (!targetDoc) return Promise.resolve([])

  return new Promise<File[]>((resolve) => {
    const input = targetDoc.createElement('input')
    input.type = 'file'
    input.accept = 'image/*'
    input.multiple = true
    if (input.style) {
      input.style.display = 'none'
    }

    let settled = false
    let focusTimer: ReturnType<typeof setTimeout> | null = null
    const win = targetDoc.defaultView ?? (typeof window !== 'undefined' ? window : undefined)

    const cleanup = () => {
      if (focusTimer !== null) {
        clearTimeout(focusTimer)
        focusTimer = null
      }
      input.removeEventListener('change', onChange)
      input.removeEventListener('cancel', onCancel)
      win?.removeEventListener?.('focus', onWindowFocus)
      if (typeof input.remove === 'function') {
        input.remove()
      } else {
        input.parentNode?.removeChild?.(input)
      }
    }

    const finish = (files: File[]) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(files)
    }

    const onChange = () => finish(Array.from(input.files ?? []))
    const onCancel = () => finish([])
    const onWindowFocus = () => {
      if (focusTimer !== null) clearTimeout(focusTimer)
      focusTimer = setTimeout(() => finish(Array.from(input.files ?? [])), 400)
    }

    input.addEventListener('change', onChange)
    input.addEventListener('cancel', onCancel)
    win?.addEventListener?.('focus', onWindowFocus)
    targetDoc.body?.appendChild?.(input)

    try {
      input.click()
    } catch {
      finish([])
    }
  })
}

export async function fileToBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  const chunkSize = 0x8000
  let binary = ''
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary)
}

interface UseTaskChatImagesOptions {
  currentQueueKey: string
  queuesRef: RefObject<ChatQueuesMap>
  onToast?: (message: string, type?: 'info' | 'success' | 'error') => void
  onError: (message: string) => void
}

export function useTaskChatImages({
  currentQueueKey,
  queuesRef,
  onToast,
  onError
}: UseTaskChatImagesOptions) {
  const [stagedImagesByThread, setStagedImagesByThread] = useState<
    Record<string, TaskChatImageAttachment[]>
  >({})
  const stagedImagesByThreadRef = useRef<Record<string, TaskChatImageAttachment[]>>({})
  stagedImagesByThreadRef.current = stagedImagesByThread

  const [lightboxImage, setLightboxImage] = useState<TaskChatImageAttachment | null>(null)
  const inFlightStorageNamesRef = useRef<Set<string>>(new Set())

  const stagedImages = stagedImagesByThread[currentQueueKey] ?? []

  const setStagedImagesForThread = useCallback((
    key: string,
    nextImages: TaskChatImageAttachment[]
  ): Record<string, TaskChatImageAttachment[]> => {
    const nextMap = { ...stagedImagesByThreadRef.current }
    if (nextImages.length > 0) nextMap[key] = nextImages
    else delete nextMap[key]
    stagedImagesByThreadRef.current = nextMap
    setStagedImagesByThread(nextMap)
    return nextMap
  }, [])

  const clearStagedImagesForThread = useCallback((key: string): {
    removed: TaskChatImageAttachment[]
    nextMap: Record<string, TaskChatImageAttachment[]>
  } => {
    const removed = stagedImagesByThreadRef.current[key] ?? []
    let nextMap = stagedImagesByThreadRef.current
    if (removed.length > 0) {
      nextMap = { ...stagedImagesByThreadRef.current }
      delete nextMap[key]
      stagedImagesByThreadRef.current = nextMap
      setStagedImagesByThread(nextMap)
    }
    return { removed, nextMap }
  }, [])

  const cleanupUnreferencedDraftImages = useCallback((
    candidates: TaskChatImageAttachment[],
    nextQueues: ChatQueuesMap = queuesRef.current,
    nextStagedMap: Record<string, TaskChatImageAttachment[]> = stagedImagesByThreadRef.current
  ) => {
    if (candidates.length === 0) return
    const stillReferenced = collectQueuedStorageNames(nextQueues)
    for (const list of Object.values(nextStagedMap)) {
      for (const img of list) stillReferenced.add(img.storageName)
    }
    for (const name of inFlightStorageNamesRef.current) {
      stillReferenced.add(name)
    }
    const seen = new Set<string>()
    for (const img of candidates) {
      if (!img.storageName || seen.has(img.storageName) || stillReferenced.has(img.storageName)) {
        continue
      }
      seen.add(img.storageName)
      void window.api.deleteTaskChatDraftImage?.(img.storageName)
    }
  }, [queuesRef])

  const notifyImageError = useCallback((message: string) => {
    if (onToast) onToast(message, 'error')
    else onError(message)
  }, [onError, onToast])

  const appendStagedImages = useCallback((
    targetKey: string,
    result: TaskChatImageBatchResult,
    extraErrors: string[] = []
  ) => {
    const allErrors = [...result.errors, ...extraErrors]
    const existing = stagedImagesByThreadRef.current[targetKey] ?? []
    const existingNames = new Set(existing.map((img) => img.storageName))
    const remaining = Math.max(0, MAX_STAGED_IMAGES - existing.length)
    const accepted: TaskChatImageAttachment[] = []
    const overflow: TaskChatImageAttachment[] = []
    for (const img of result.images) {
      if (existingNames.has(img.storageName)) continue
      if (accepted.length < remaining) {
        accepted.push(img)
        existingNames.add(img.storageName)
      } else {
        overflow.push(img)
      }
    }
    if (accepted.length > 0) {
      setStagedImagesForThread(targetKey, [...existing, ...accepted])
    }
    if (overflow.length > 0) {
      cleanupUnreferencedDraftImages(overflow)
      allErrors.push(t('单条消息最多附带 {0} 张图片', MAX_STAGED_IMAGES))
    }
    for (const msg of Array.from(new Set(allErrors))) {
      notifyImageError(msg)
    }
  }, [cleanupUnreferencedDraftImages, notifyImageError, setStagedImagesForThread])

  const ingestImageFiles = useCallback(async (
    files: File[],
    targetKey: string,
    initialHadNonImageFiles = false
  ) => {
    const existingCount = stagedImagesByThreadRef.current[targetKey]?.length ?? 0
    const remaining = Math.max(0, MAX_STAGED_IMAGES - existingCount)
    const limitMb = Math.round(MAX_CLIENT_IMAGE_BYTES / (1024 * 1024))
    const imageFiles: File[] = []
    const localErrors: string[] = []
    let hadNonImageFiles = initialHadNonImageFiles
    let hitCap = false

    for (const file of files) {
      if (!isImageFileCandidate(file)) {
        hadNonImageFiles = true
        continue
      }
      if (file.size > MAX_CLIENT_IMAGE_BYTES) {
        localErrors.push(t('单张图片超过 {0} MB 上限，无法添加', limitMb))
        continue
      }
      if (imageFiles.length >= remaining) {
        if (!hitCap) {
          localErrors.push(t('单条消息最多附带 {0} 张图片', MAX_STAGED_IMAGES))
          hitCap = true
        }
        continue
      }
      imageFiles.push(file)
    }

    if (hadNonImageFiles) {
      localErrors.push(t('仅支持添加图片文件（PNG / JPEG / WebP / GIF）'))
    }
    if (imageFiles.length === 0) {
      for (const msg of Array.from(new Set(localErrors))) notifyImageError(msg)
      return
    }
    try {
      const items = await Promise.all(
        imageFiles.map(async (file) => ({
          base64: await fileToBase64(file),
          name: file.name || undefined,
          mimeType: file.type || undefined
        }))
      )
      const res = await window.api.ingestTaskChatImages?.({ items })
      if (res) {
        appendStagedImages(targetKey, res, localErrors)
      } else {
        for (const msg of Array.from(new Set(localErrors))) notifyImageError(msg)
      }
    } catch (err) {
      notifyImageError(err instanceof Error ? err.message : String(err))
    }
  }, [appendStagedImages, notifyImageError])

  const handlePickImages = useCallback(async () => {
    const targetKey = MAIN_QUEUE_KEY
    const existingCount = stagedImagesByThreadRef.current[targetKey]?.length ?? 0
    if (existingCount >= MAX_STAGED_IMAGES) {
      notifyImageError(t('单条消息最多附带 {0} 张图片', MAX_STAGED_IMAGES))
      return
    }
    try {
      if (isRemoteRendererMode()) {
        const files = await pickBrowserImageFiles()
        if (files.length > 0) {
          await ingestImageFiles(files, targetKey)
        }
        return
      }
      const res = await window.api.pickTaskChatImages?.()
      if (res) appendStagedImages(targetKey, res)
    } catch (err) {
      notifyImageError(err instanceof Error ? err.message : String(err))
    }
  }, [appendStagedImages, ingestImageFiles, notifyImageError])

  const handleRemoveStagedImage = useCallback((storageName: string) => {
    const key = MAIN_QUEUE_KEY
    const existing = stagedImagesByThreadRef.current[key] ?? []
    const removed = existing.find((img) => img.storageName === storageName)
    if (!removed) return
    const nextImages = existing.filter((img) => img.storageName !== storageName)
    const nextStagedMap = setStagedImagesForThread(key, nextImages)
    cleanupUnreferencedDraftImages([removed], queuesRef.current, nextStagedMap)
  }, [cleanupUnreferencedDraftImages, queuesRef, setStagedImagesForThread])

  const handleReadClipboardImages = useCallback(async (
    targetKey: string,
    hadNonImageFiles: boolean
  ): Promise<boolean> => {
    if (isRemoteRendererMode()) {
      if (hadNonImageFiles) {
        notifyImageError(t('仅支持添加图片文件（PNG / JPEG / WebP / GIF）'))
        return true
      }
      return false
    }
    try {
      const res = await window.api.readClipboardTaskChatImages?.()
      if (!res) {
        if (hadNonImageFiles) {
          notifyImageError(t('仅支持添加图片文件（PNG / JPEG / WebP / GIF）'))
          return true
        }
        return false
      }
      if (res.images.length > 0) {
        appendStagedImages(targetKey, res)
        return true
      }
      if (res.errors.length > 0) {
        for (const msg of Array.from(new Set(res.errors))) notifyImageError(msg)
        return true
      }
      if (res.hadNonImageFiles || hadNonImageFiles) {
        notifyImageError(t('仅支持添加图片文件（PNG / JPEG / WebP / GIF）'))
        return true
      }
      return false
    } catch {
      return false
    }
  }, [appendStagedImages, notifyImageError])

  const handleCloseLightbox = useCallback(() => setLightboxImage(null), [])

  return {
    stagedImages,
    stagedImagesByThreadRef,
    inFlightStorageNamesRef,
    lightboxImage,
    setLightboxImage,
    handleCloseLightbox,
    setStagedImagesForThread,
    clearStagedImagesForThread,
    cleanupUnreferencedDraftImages,
    notifyImageError,
    handlePickImages,
    ingestImageFiles,
    handleRemoveStagedImage,
    handleReadClipboardImages
  }
}
