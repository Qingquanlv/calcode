import { CornerLeftUp, Folder, FolderGit2 } from 'lucide-react'
import { t } from '../../../shared/i18n'
import type { RemoteDirectoryListResult } from '../../../shared/types'

export interface RemoteDirectoryBrowserProps {
  listing: RemoteDirectoryListResult | null
  loading: boolean
  compact?: boolean
  onNavigate: (dirPath: string) => void
  onSelect: (selectedPath: string) => void
  onClose: () => void
}

export function RemoteDirectoryBrowser({
  listing,
  loading,
  compact = false,
  onNavigate,
  onSelect,
  onClose
}: RemoteDirectoryBrowserProps) {
  if (!listing) return null
  return (
    <div
      className={
        compact
          ? 'rounded-lg border border-[#DEE0E3] bg-[#FAFBFC] p-2.5 space-y-2 text-xs'
          : 'rounded-xl border border-[#DEE0E3] bg-[#FAFBFC] p-3 space-y-2 text-xs'
      }
    >
      <div className="flex items-center justify-between gap-2">
        <span
          className={`font-mono text-[#1F2329] truncate ${compact ? 'text-[11px]' : 'text-[11.5px]'}`}
          title={listing.currentPath}
        >
          {listing.currentPath || '~'}
        </span>
        <div className="flex items-center gap-1.5 shrink-0">
          {listing.parentPath && (
            <button
              type="button"
              disabled={loading}
              onClick={() => onNavigate(listing.parentPath!)}
              className="h-6 px-2 rounded border border-[#DEE0E3] bg-white hover:bg-[#F5F6F7] text-[#4E5969] inline-flex items-center gap-1 cursor-pointer"
            >
              <CornerLeftUp className="w-3 h-3" />
              <span>{t('上一级')}</span>
            </button>
          )}
          {listing.ok && listing.currentPath && (
            <button
              type="button"
              onClick={() => onSelect(listing.currentPath)}
              className="h-6 px-2.5 rounded bg-[#245BDB] hover:bg-[#1E4EC2] text-white font-medium cursor-pointer"
            >
              {t('选择当前目录')}
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="h-6 px-2 rounded text-[#646A73] hover:text-[#1F2329] cursor-pointer"
          >
            {t('关闭')}
          </button>
        </div>
      </div>
      {listing.error ? (
        <div className="text-[#B42318]">{listing.error}</div>
      ) : listing.entries.length === 0 ? (
        <div className={`text-[#8F959E] ${compact ? 'py-1.5' : 'py-2'}`}>{t('当前目录下没有子文件夹')}</div>
      ) : (
        <div
          className={`${compact ? 'max-h-40' : 'max-h-48'} overflow-y-auto divide-y divide-[#EBEDF0] rounded-lg border border-[#EBEDF0] bg-white`}
        >
          {listing.entries.map((entry) => (
            <div
              key={entry.path}
              className="flex items-center justify-between gap-2 px-2.5 py-1.5 hover:bg-[#F5F8FF]"
            >
              <button
                type="button"
                disabled={loading}
                onClick={() => onNavigate(entry.path)}
                className="min-w-0 flex-1 flex items-center gap-1.5 text-left text-[#1F2329] cursor-pointer"
              >
                {entry.isGitRepo ? (
                  <FolderGit2 className="w-3.5 h-3.5 text-[#245BDB] shrink-0" />
                ) : (
                  <Folder className="w-3.5 h-3.5 text-[#8F959E] shrink-0" />
                )}
                <span className={`truncate font-mono ${compact ? 'text-[11.5px]' : 'text-[12px]'}`}>
                  {entry.name}
                </span>
                {entry.isGitRepo && (
                  <span className="px-1 py-0 text-[10px] rounded bg-[#EFF6FF] text-[#1D4ED8] border border-[#BFDBFE] shrink-0">
                    Git
                  </span>
                )}
              </button>
              <button
                type="button"
                onClick={() => onSelect(entry.path)}
                className="text-[11px] text-[#245BDB] hover:underline shrink-0 cursor-pointer"
              >
                {t('选择')}
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
