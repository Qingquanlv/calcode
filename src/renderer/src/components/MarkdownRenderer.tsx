import { memo } from 'react'
import { Streamdown, defaultRehypePlugins, type StreamdownProps } from 'streamdown'

export const STREAMDOWN_LINK_SAFETY = { enabled: false } as const
export const STREAMDOWN_REMEND_OPTIONS = { linkMode: 'text-only' } as const

const STREAMDOWN_HARDEN_PLUGIN = Array.isArray(defaultRehypePlugins.harden)
  ? defaultRehypePlugins.harden[0]
  : defaultRehypePlugins.harden

export const STREAMDOWN_REHYPE_PLUGINS: NonNullable<StreamdownProps['rehypePlugins']> = [
  defaultRehypePlugins.sanitize,
  defaultRehypePlugins.undoubleClobberPrefix,
  typeof STREAMDOWN_HARDEN_PLUGIN === 'function'
    ? [
        STREAMDOWN_HARDEN_PLUGIN,
        {
          allowedImagePrefixes: [],
          allowedLinkPrefixes: ['*'],
          allowedProtocols: ['https:', 'http:', 'mailto:'],
          allowDataImages: false,
          allowBlob: false,
          imageBlockPolicy: 'remove'
        }
      ]
    : defaultRehypePlugins.harden
]

export const STREAMDOWN_CLASS_NAME =
  "min-w-0 max-w-full break-words [&_table]:block [&_table]:overflow-x-auto [&_table]:max-w-full [&_pre]:max-w-full [&_pre]:whitespace-pre [&_p]:[overflow-wrap:anywhere] text-[14px] leading-[1.6] space-y-1.5 [&_h1]:text-[16px] [&_h1]:font-semibold [&_h1]:mt-3 [&_h1]:mb-1.5 [&_h2]:text-[15px] [&_h2]:font-semibold [&_h2]:mt-2.5 [&_h2]:mb-1 [&_h3]:text-[14px] [&_h3]:font-semibold [&_h3]:mt-2 [&_h3]:mb-1 [&_p]:my-1.5 [&_p:first-child]:mt-0 [&_p:last-child]:mb-0 [&_ul]:my-1.5 [&_ul]:pl-4 [&_ul]:list-disc [&_ul]:list-outside [&_ol]:my-1.5 [&_ol]:pl-4 [&_ol]:list-decimal [&_ol]:list-outside [&_li]:my-0.5 [&_li]:py-0 [&_th]:px-3 [&_th]:text-[13px] [&_td]:px-3 [&_td]:text-[13px] [&_code[data-streamdown='inline-code']]:bg-[#EAECEF] [&_code[data-streamdown='inline-code']]:px-1 [&_code[data-streamdown='inline-code']]:py-0.5 [&_code[data-streamdown='inline-code']]:rounded [&_code[data-streamdown='inline-code']]:text-[12.5px] [&_pre]:my-2 [&_pre]:p-2.5 [&_pre]:rounded-md [&_pre]:bg-[#1F2329] [&_pre]:text-[#F5F6F7] [&_pre]:overflow-x-auto [&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_pre_code]:text-[12.5px] [&_strong]:font-semibold"

const COMPACT_MARKDOWN_CLASS_NAME =
  "max-w-none break-words space-y-1.5 [&_h1]:text-[14px] [&_h1]:font-semibold [&_h1]:mt-2.5 [&_h1]:mb-1 [&_h2]:text-[13px] [&_h2]:font-semibold [&_h2]:mt-2 [&_h2]:mb-1 [&_h3]:text-[12.5px] [&_h3]:font-semibold [&_h3]:mt-1.5 [&_h3]:mb-0.5 [&_p]:my-1 [&_p:first-child]:mt-0 [&_p:last-child]:mb-0 [&_ul]:my-1 [&_ul]:pl-4 [&_ul]:list-disc [&_ul]:list-outside [&_ol]:my-1 [&_ol]:pl-4 [&_ol]:list-decimal [&_ol]:list-outside [&_li]:my-0.5 [&_li]:py-0 [&_th]:px-2.5 [&_th]:text-[12px] [&_td]:px-2.5 [&_td]:text-[12px] [&_code[data-streamdown='inline-code']]:bg-[#EAECEF] [&_code[data-streamdown='inline-code']]:px-1 [&_code[data-streamdown='inline-code']]:py-0.5 [&_code[data-streamdown='inline-code']]:rounded [&_code[data-streamdown='inline-code']]:text-[11.5px] [&_pre]:my-1.5 [&_pre]:p-2.5 [&_pre]:rounded-md [&_pre]:bg-[#1F2329] [&_pre]:text-[#F5F6F7] [&_pre]:overflow-x-auto [&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_pre_code]:text-[11.5px] [&_strong]:font-semibold"

export interface MarkdownContentProps {
  children: string
  mode?: 'static' | 'streaming'
  isAnimating?: boolean
  className?: string
}

export const MarkdownContent = memo(function MarkdownContent({
  children,
  mode = 'static',
  isAnimating = false,
  className = COMPACT_MARKDOWN_CLASS_NAME
}: MarkdownContentProps) {
  return (
    <Streamdown
      mode={mode}
      isAnimating={mode === 'streaming' ? isAnimating : undefined}
      controls={false}
      rehypePlugins={STREAMDOWN_REHYPE_PLUGINS}
      remend={mode === 'streaming' ? STREAMDOWN_REMEND_OPTIONS : undefined}
      linkSafety={STREAMDOWN_LINK_SAFETY}
      className={`chat-markdown ${className}`}
    >
      {children}
    </Streamdown>
  )
})
