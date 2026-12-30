import { clipboard } from 'electron'
import { t } from '../../shared/i18n'
import type { TaskChatImageAttachment } from '../../shared/types'
import {
  MAX_CHAT_IMAGE_BYTES,
  MAX_CHAT_IMAGES_PER_MESSAGE,
  parseMacOsClipboardFilePaths,
  parseWindowsClipboardFileNameW
} from '../services/chat-attachment-store'
import type { IpcRegistrar } from './context'

const IMAGE_FILE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i
const MAX_BASE64_IMAGE_LENGTH = Math.ceil((MAX_CHAT_IMAGE_BYTES * 4) / 3) + 4
const CLIPBOARD_FILE_MIME_TYPES = [
  'text/uri-list',
  'electron application/osclipboard;format="NSFilenamesPboardType"',
  'electron application/osclipboard;format="public.file-url"'
] as const
const CLIPBOARD_IMAGE_MIME_TYPES = [
  { mimeType: 'image/png', ext: 'png' },
  { mimeType: 'image/jpeg', ext: 'jpg' },
  { mimeType: 'image/webp', ext: 'webp' },
  { mimeType: 'image/gif', ext: 'gif' }
] as const

export const registerChatIpc: IpcRegistrar = ({ deps, handle }) => {
  const {
    orchestrator,
    cache,
    taskChatService,
    sessionChatService,
    calendarSessionScheduler,
    attachmentStore,
    pickTaskChatImagePaths
  } = deps

  handle('sendSessionMessage', input => orchestrator.isCompleting(input.tool, input.sessionId)
    ? { ok: false, error: t('正在更新会话完成状态，请稍后再发') }
    : sessionChatService.sendMessage({ ...input, origin: 'manual_chat' }))
  handle('cancelSessionMessage', input => {
    const chatRes = sessionChatService.cancelMessage(input.tool, input.sessionId)
    if (chatRes.ok) return chatRes
    const launchRes = calendarSessionScheduler?.cancelStartingSession?.(input.tool, input.sessionId)
    return { ok: Boolean(launchRes?.ok) }
  })

  handle('getTaskChatHistory', query => taskChatService.getHistory(query))
  handle('getTaskChatStates', () => taskChatService.getChatStates())
  handle('sendTaskChatMessage', input => taskChatService.sendMessage(input))
  handle('pickTaskChatImages', async () => {
    if (!attachmentStore || !pickTaskChatImagePaths) {
      return { images: [], errors: [t('图片附件服务未初始化')] }
    }
    const filePaths = await pickTaskChatImagePaths()
    if (!filePaths || filePaths.length === 0) {
      return { images: [], errors: [] }
    }
    const images: TaskChatImageAttachment[] = []
    const errors: string[] = []
    for (const filePath of filePaths) {
      if (images.length >= MAX_CHAT_IMAGES_PER_MESSAGE) {
        errors.push(t('单条消息最多附带 {0} 张图片', MAX_CHAT_IMAGES_PER_MESSAGE))
        break
      }
      try {
        images.push(attachmentStore.saveFromFilePath(filePath))
      } catch (err) {
        errors.push(err instanceof Error ? err.message : t('图片文件不存在或无法读取'))
      }
    }
    return { images, errors }
  })
  handle('ingestTaskChatImages', input => {
    if (!attachmentStore) {
      return { images: [], errors: [t('图片附件服务未初始化')] }
    }
    const items = Array.isArray(input?.items) ? input.items : []
    const images: TaskChatImageAttachment[] = []
    const errors: string[] = []
    const limitMb = Math.round(MAX_CHAT_IMAGE_BYTES / (1024 * 1024))
    for (const item of items) {
      if (images.length >= MAX_CHAT_IMAGES_PER_MESSAGE) {
        errors.push(t('单条消息最多附带 {0} 张图片', MAX_CHAT_IMAGES_PER_MESSAGE))
        break
      }
      const rawBase64 = typeof item?.base64 === 'string' ? item.base64.trim() : ''
      const stripped = rawBase64.replace(/^data:[^;,]+;base64,/i, '').replace(/\s+/g, '')
      if (!stripped) {
        errors.push(t('图片文件为空，无法添加'))
        continue
      }
      if (stripped.length > MAX_BASE64_IMAGE_LENGTH) {
        errors.push(t('单张图片超过 {0} MB 上限，无法添加', limitMb))
        continue
      }
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(stripped) || stripped.length % 4 === 1) {
        errors.push(t('不支持的图片格式，仅支持 PNG、JPEG、WebP 或 GIF'))
        continue
      }
      try {
        const buffer = Buffer.from(stripped, 'base64')
        images.push(
          attachmentStore.saveFromBuffer(buffer, {
            name: item.name,
            mimeType: item.mimeType
          })
        )
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err))
      }
    }
    return { images, errors }
  })
  handle('readClipboardTaskChatImages', async () => {
    if (!attachmentStore) {
      return { images: [], errors: [t('图片附件服务未初始化')] }
    }
    let clipboardItems: Electron.ClipboardItem[]
    try {
      clipboardItems = await clipboard.read()
    } catch (err) {
      return {
        images: [],
        errors: [err instanceof Error ? err.message : String(err)]
      }
    }

    const filePaths: string[] = []
    const seen = new Set<string>()
    for (const item of clipboardItems) {
      for (const mimeType of CLIPBOARD_FILE_MIME_TYPES) {
        if (!item.types.includes(mimeType)) continue
        try {
          const payload = await item.getType(mimeType)
          if (!payload || typeof (payload as Blob).text !== 'function') continue
          const text = await (payload as Blob).text()
          for (const parsedPath of parseMacOsClipboardFilePaths(text)) {
            if (!seen.has(parsedPath)) {
              seen.add(parsedPath)
              filePaths.push(parsedPath)
            }
          }
        } catch {
          // Ignore unavailable clipboard formats.
        }
      }
    }
    if (filePaths.length === 0 && process.platform === 'win32') {
      const winFormat = 'electron application/osclipboard;format="FileNameW"'
      for (const item of clipboardItems) {
        if (!item.types.includes(winFormat)) continue
        try {
          const payload = await item.getType(winFormat)
          if (!payload || typeof (payload as Blob).arrayBuffer !== 'function') continue
          const buf = Buffer.from(await (payload as Blob).arrayBuffer())
          for (const parsedPath of parseWindowsClipboardFileNameW(buf)) {
            if (!seen.has(parsedPath)) {
              seen.add(parsedPath)
              filePaths.push(parsedPath)
            }
          }
        } catch {
          // Ignore unavailable Windows clipboard format.
        }
      }
      if (filePaths.length === 0) {
        try {
          const legacyClipboard = clipboard as unknown as { readBuffer?: (fmt: string) => Buffer }
          if (typeof legacyClipboard.readBuffer === 'function') {
            for (const parsedPath of parseWindowsClipboardFileNameW(legacyClipboard.readBuffer('FileNameW'))) {
              if (!seen.has(parsedPath)) {
                seen.add(parsedPath)
                filePaths.push(parsedPath)
              }
            }
          }
        } catch {
          // Ignore unavailable Windows clipboard format.
        }
      }
    }
    if (filePaths.length > 0) {
      const images: TaskChatImageAttachment[] = []
      const errors: string[] = []
      let nonImageCount = 0
      for (const filePath of filePaths) {
        if (!IMAGE_FILE_EXT_RE.test(filePath)) {
          nonImageCount += 1
          continue
        }
        if (images.length >= MAX_CHAT_IMAGES_PER_MESSAGE) {
          errors.push(t('单条消息最多附带 {0} 张图片', MAX_CHAT_IMAGES_PER_MESSAGE))
          break
        }
        try {
          images.push(attachmentStore.saveFromFilePath(filePath))
        } catch (err) {
          errors.push(err instanceof Error ? err.message : t('图片文件不存在或无法读取'))
        }
      }
      return {
        images,
        errors,
        ...(nonImageCount > 0 && images.length === 0 ? { hadNonImageFiles: true } : {})
      }
    }

    const images: TaskChatImageAttachment[] = []
    const errors: string[] = []
    const limitMb = Math.round(MAX_CHAT_IMAGE_BYTES / (1024 * 1024))
    for (const item of clipboardItems) {
      const preferred = CLIPBOARD_IMAGE_MIME_TYPES.find(({ mimeType }) =>
        item.types.includes(mimeType)
      )
      if (!preferred) continue
      if (images.length >= MAX_CHAT_IMAGES_PER_MESSAGE) {
        errors.push(t('单条消息最多附带 {0} 张图片', MAX_CHAT_IMAGES_PER_MESSAGE))
        break
      }
      try {
        const payload = await item.getType(preferred.mimeType)
        if (!payload || typeof (payload as Blob).arrayBuffer !== 'function') continue
        const blob = payload as Blob
        if (blob.size === 0) continue
        if (blob.size > MAX_CHAT_IMAGE_BYTES) {
          errors.push(t('单张图片超过 {0} MB 上限，无法添加', limitMb))
          continue
        }
        const buffer = Buffer.from(await blob.arrayBuffer())
        if (buffer.length === 0) continue
        images.push(
          attachmentStore.saveFromBuffer(buffer, {
            name: `clipboard.${preferred.ext}`,
            mimeType: preferred.mimeType
          })
        )
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err))
      }
    }
    return { images, errors }
  })
  handle('getTaskChatImageDataUrl', storageName =>
    attachmentStore && typeof storageName === 'string'
      ? attachmentStore.readImageDataUrl(storageName)
      : null
  )
  handle('deleteTaskChatDraftImage', storageName => ({
    ok:
      attachmentStore && typeof storageName === 'string'
        ? attachmentStore.deleteIfUnreferenced(storageName, name =>
            cache.isChatAttachmentReferenced(name)
          )
        : false
  }))
  handle('cancelTaskChatMessage', threadId => taskChatService.cancelActive(threadId))
  handle('discardTaskChatThread', threadId =>
    typeof threadId === 'string' ? taskChatService.discardEphemeralThread(threadId) : { ok: false }
  )
  handle('undoTaskChatMessage', messageId => taskChatService.undoMessage(messageId))
  handle('getTaskChatMemoryStatus', threadId => taskChatService.getMemoryStatus(threadId))
  handle('getTaskChatMemoryFiles', () => taskChatService.getMemoryFiles())
  handle('saveTaskChatMemoryFile', input => taskChatService.saveMemoryFile(input))
  handle('listMemoryEntriesMeta', filter => taskChatService.listMemoryEntriesMeta(filter))
  handle('approveCandidateMemory', entryId => taskChatService.approveCandidateMemory(entryId))
  handle('resolveMemoryConflict', input => taskChatService.resolveMemoryConflict(input.entryId, input.resolution))
  handle('deleteMemoryEntryMeta', entryId => taskChatService.deleteMemoryEntryMeta(entryId))
  handle('getChiefOfStaffBriefing', async input => {
    if (!deps.chiefOfStaffService) {
      return {
        kind: input.kind,
        dayBucket: '',
        generatedAt: Date.now(),
        headline: t('当前无阻塞待决项，可按计划专注推进'),
        metrics: {
          waitingCount: 0,
          windowUsedMin: 0,
          windowTotalMin: 0,
          flowEfficiencyPct: null,
          activeConcurrency: 0,
          pendingMemories: 0
        },
        topActions: [],
        degradedWithoutLlm: true
      }
    }
    return deps.chiefOfStaffService.buildDeterministicBriefing({ kind: input.kind, nowMs: Date.now() })
  })
  handle('evaluateChiefOfStaffTick', async input => {
    if (!deps.chiefOfStaffService) {
      return { action: 'NO_ACTION' as const, suppressedReason: 'silent_mode' as const }
    }
    return deps.chiefOfStaffService.evaluateProactiveTick({
      nowMs: Date.now(),
      proactivity: input.proactivity
    })
  })
  handle('sendSideChatMessage', input => taskChatService.sendSideChatMessage(input))
  handle('compactTaskChatNow', input => taskChatService.compactNow(input))
  handle('rotateTaskChatSession', () => taskChatService.rotateSession())
}
