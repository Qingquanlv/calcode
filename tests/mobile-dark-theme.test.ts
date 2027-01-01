// @vitest-environment happy-dom
import type { HTMLButtonElement, Window } from 'happy-dom'
import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, expect, it } from 'vitest'

declare const window: Window
const { document } = window
const style = document.createElement('style')
beforeAll(() => {
  // The mobile import precedes the shared desktop Markdown rules in index.css.
  style.textContent = ['components/mobile/mobile-workspace.css', 'index.css']
    .map((file) => readFileSync('src/renderer/src/' + file, 'utf8').replace(/^@import.*$/gm, ''))
    .join('\n')
  document.head.append(style)
  document.documentElement.dataset.theme = 'dark'
})
afterAll(() => {
  style.remove()
  document.body.replaceChildren()
  delete document.documentElement.dataset.theme
})

function luminance(hex: string) {
  expect(hex).toMatch(/^#[\da-f]{6}$/i)
  const [r, g, b] = [1, 3, 5].map((start) => {
    const channel = parseInt(hex.slice(start, start + 2), 16) / 255
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  })
  return r * 0.2126 + g * 0.7152 + b * 0.0722
}

function checkText(selector: string, surface = selector) {
  const fg = window.getComputedStyle(document.querySelector(selector)!).color
  const bg = window.getComputedStyle(document.querySelector(surface)!).backgroundColor
  const foreground = luminance(fg)
  const background = luminance(bg)
  const ratio = (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05)
  expect(ratio, selector).toBeGreaterThanOrEqual(4.5)
}

it.each(['main', 'task'])('keeps %s chat prose, headings and tables readable in dark mode', (kind) => {
  document.body.innerHTML = `
    <div class="mobile-root" data-mobile-shell>
      <div class="mobile-chat-surface"><div class="chat-viewport"><div class="chat-response">
        <div class="${kind === 'task' ? 'markdown-body' : ''}">
          <div class="chat-markdown">
            <h2>Title</h2><p>Message</p>
            <table><thead><tr><th>Time</th></tr></thead><tbody><tr><td>12:00</td></tr></tbody></table>
          </div>
        </div>
      </div></div></div>
    </div>`
  checkText('h2', '.chat-response')
  checkText('p', '.chat-response')
  checkText('th')
  checkText('td')
})

it.each(['light', 'dark'])('inherits readable text through the task question wrapper in %s mode', (theme) => {
  document.documentElement.dataset.theme = theme
  try {
    document.body.innerHTML = `
      <div class="mobile-root" data-mobile-shell>
        <div class="mobile-chat-surface"><div class="chat-viewport"><div class="chat-question">
          <div>Question</div>
          <div><div class="markdown-body"><div class="chat-markdown"><p>Message</p></div></div></div>
        </div></div></div>
      </div>`
    const bubble = window.getComputedStyle(document.querySelector('.chat-question')!)
    const text = window.getComputedStyle(document.querySelector('.chat-question p')!)
    expect(text.color).toBe(bubble.color)
    checkText('.chat-question p', '.chat-question')
  } finally {
    document.documentElement.dataset.theme = 'dark'
  }
})

it.each(['light', 'dark'])('keeps the briefing prompt and high usage readable in %s mode', (theme) => {
  document.documentElement.dataset.theme = theme
  try {
    document.body.innerHTML = `
      <div class="mobile-root" data-mobile-shell>
        <div class="mw mobile-home">
          <div class="home-tools">
            <button class="quota-entry"><span class="quota-preview" data-high>89%</span></button>
          </div>
          <aside class="sectionwrap briefing-notice">
            <button class="briefing-link">Briefing <span>View</span></button>
            <button class="briefing-dismiss">×</button>
          </aside>
        </div>
      </div>`
    checkText('.briefing-link span', '.briefing-notice')
    checkText('.briefing-dismiss', '.briefing-notice')
    checkText('.quota-preview', '.mobile-root')
  } finally {
    document.documentElement.dataset.theme = 'dark'
  }
})

it('keeps sheet actions and the selected task view readable', () => {
  document.body.innerHTML = `
    <div class="mobile-root" data-mobile-shell>
      <div class="mobile-sheet">
        <div class="mw detail-jump"><div class="views"><button aria-pressed="true">List</button></div></div>
        <div class="sheet-actions"><button disabled class="solid">Save</button></div>
      </div>
    </div>`
  checkText('.views button')
  checkText('.solid')
  const save = document.querySelector<HTMLButtonElement>('.solid')!
  const disabledFill = window.getComputedStyle(save).backgroundColor
  save.disabled = false
  expect(window.getComputedStyle(save).backgroundColor).not.toBe(disabledFill)
  checkText('.solid')
})

it('keeps mobile dashboard review markdown, handoff, and custom range controls readable in dark mode', () => {
  document.body.innerHTML = `
    <div class="mobile-root" data-mobile-shell>
      <div class="mw mobile-dashboard">
        <button class="md-custom-pill"><span>2026/12/26 – 2026/12/30</span></button>
        <section class="md-review-card">
          <div class="md-decisions">
            <div class="md-decision-top">
              <div class="md-decision-head">
                <span class="md-decision-head-title"><strong>Priority</strong></span>
                <button class="md-decision-link">Open 2</button>
              </div>
              <div class="md-decision-main">
                <div class="md-decision-title">Fix layout</div>
                <button class="md-decision-cta">Inspect</button>
              </div>
              <div class="md-decision-filters">
                <button data-tone="coral"><span>Error</span><b>1</b></button>
              </div>
            </div>
            <div class="md-decision-delivery">
              <div class="md-decision-delivery-head"><span>Delivery</span><b>2 / 5</b></div>
              <div class="md-decision-stat-row"><span>Token</span><b>400K</b></div>
            </div>
          </div>
          <div class="md-review-body">
            <div class="md-review-markdown markdown-body">
              <div class="chat-markdown">
                <h2>Review</h2><p>Summary</p>
                <table><thead><tr><th>Task</th></tr></thead><tbody><tr><td>Done</td></tr></tbody></table>
              </div>
            </div>
            <button class="md-review-gen-btn">Generate</button>
            <button class="md-review-handoff-btn">Send</button>
          </div>
        </section>
      </div>
    </div>`
  checkText('.md-custom-pill')
  expect(window.getComputedStyle(document.querySelector('.md-custom-pill')!).display).toBe('flex')
  checkText('.md-decision-title', '.md-review-card')
  checkText('.md-decision-link', '.md-review-card')
  checkText('.md-decision-cta')
  checkText('.md-decision-filters button')
  checkText('.md-decision-delivery-head b', '.md-review-card')
  checkText('.md-review-markdown h2', '.md-review-markdown')
  checkText('.md-review-markdown p', '.md-review-markdown')
  checkText('.md-review-markdown th')
  checkText('.md-review-markdown td')
  checkText('.md-review-gen-btn')
  checkText('.md-review-handoff-btn')
})
