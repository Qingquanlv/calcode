import type { ReactNode } from 'react'

export function MobileMast({
  title,
  scene = 'plane',
  children,
  progress
}: {
  title: string
  scene?: 'plane' | 'flag' | 'house'
  children: ReactNode
  progress?: ReactNode
}) {
  return (
    <section className={progress ? 'mast' : 'mast smallmast'}>
      <svg className="art" aria-hidden="true" viewBox="0 0 268 112" preserveAspectRatio="none">
        <circle cx="167" cy="40" r="17" fill="var(--sun)" opacity=".8" />
        <path fill="var(--cloud)" d="M0 81 43 57 67 63 110 38 150 58 193 48 222 61 268 37V103H0Z" />
        <path fill="var(--brand)" opacity=".10" d="M8 92 83 57 103 65 138 46 194 78 228 54 268 69V99H8Z" />
        <path
          fill="var(--brand)"
          opacity=".19"
          d="M0 99 47 83 78 84 112 70 136 74 179 63 201 69 268 43V104Z"
        />
        <path fill="var(--paper)" d="M0 81Q74 101 125 85T268 73V112H0Z" />
        {scene === 'plane' && (
          <>
            <path
              d="M52 48Q105 11 125 28C153 58 90 55 134 28Q166 9 201 23"
              fill="none"
              stroke="var(--brand)"
              opacity=".65"
              strokeDasharray="3 4"
              strokeLinecap="round"
            />
            <path d="M195 20 236 8 219 39 211 26Z" fill="var(--solid)" />
            <path d="M211 26 236 8 214 30 210 35Z" fill="var(--paper)" />
            <path d="M210 35 214 30 217 35Z" fill="var(--brand)" />
          </>
        )}
        {scene === 'flag' && (
          <>
            <path
              fill="var(--solid)"
              opacity=".65"
              d="M112 87 157 52 166 57 202 26 261 75 268 78V91Q218 75 164 88Z"
            />
            <path fill="var(--paper)" d="M180 45 202 26 222 43 207 37 202 43 192 39Z" />
            <path d="M202 26V3" stroke="var(--ink)" strokeWidth="2" />
            <path d="M203 4Q218 0 231 8L225 12 231 17Q219 11 203 15Z" fill="var(--solid)" />
            <path
              d="M91 82Q161 101 179 75C199 55 157 70 203 43"
              fill="none"
              stroke="var(--paper)"
              strokeWidth="1.7"
              strokeDasharray="4 4"
            />
          </>
        )}
        {scene === 'house' && (
          <>
            <path fill="var(--paper)" d="M166 52 189 33 211 52V78H166Z" />
            <path fill="var(--brand)" d="M211 53H236V77H211ZM183 60H193V78H183Z" />
            <path fill="var(--solid)" d="M158 54 188 29H218L244 54H210L188 37 166 54Z" />
            <path fill="var(--cloud)" d="M217 58H229V68H217Z" />
            <path fill="var(--brand)" d="M153 77H126L139 50Z M160 77H141L151 58Z M259 76H235L247 44Z" />
            <path fill="var(--paper)" d="M0 85Q133 92 165 78T268 81V110H0Z" />
          </>
        )}
      </svg>
      <h1>{title}</h1>
      {children}
      {progress}
    </section>
  )
}
