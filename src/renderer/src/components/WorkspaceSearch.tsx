import { useRef, type RefObject } from 'react'
import { Search, X } from 'lucide-react'
import { t } from '../../../shared/i18n'

interface WorkspaceSearchProps {
  label: string
  placeholder?: string
  value: string
  onChange: (value: string) => void
  className: string
  inputRef?: RefObject<HTMLInputElement | null>
  onEscape?: () => void
}

export function WorkspaceSearch({
  label, placeholder = label, value, onChange, className, inputRef, onEscape
}: WorkspaceSearchProps) {
  const localRef = useRef<HTMLInputElement>(null)
  const input = inputRef ?? localRef
  return (
    <search className={className}>
      <div className="relative">
        <Search className="size-3.5 text-text-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
        <input
          ref={input}
          type="text"
          value={value}
          onChange={e => onChange(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Escape' && !e.nativeEvent.isComposing && (value || onEscape)) {
              e.preventDefault()
              e.stopPropagation()
              onChange('')
              onEscape?.()
            }
          }}
          aria-label={label}
          placeholder={placeholder}
          title={label}
          className="h-[30px] @max-[640px]:h-7 w-full pl-8 pr-2 [&:not(:placeholder-shown)]:pr-7 rounded-md bg-canvas border border-transparent text-xs text-text-primary placeholder:text-text-secondary outline-none focus:bg-white focus:border-primary-bright"
        />
        {value && (
          <button
            type="button"
            aria-label={t('清空搜索')}
            onClick={() => {
              onChange('')
              input.current?.focus()
            }}
            className="absolute right-1 top-1/2 -translate-y-1/2 size-5 grid place-items-center rounded text-text-secondary hover:bg-black/5 hover:text-text-primary cursor-pointer"
          >
            <X className="size-3.5" />
          </button>
        )}
      </div>
    </search>
  )
}
