export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

export interface PersistedWindowState {
  x?: number
  y?: number
  width: number
  height: number
  isMaximized?: boolean
}

const DEFAULT_WIDTH = 1440
const DEFAULT_HEIGHT = 860
const MIN_WIDTH = 1024
const MIN_HEIGHT = 640
const MIN_VISIBLE_OVERLAP = 80

export function parsePersistedWindowState(raw: string | null | undefined): PersistedWindowState | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const width = typeof parsed.width === 'number' && Number.isFinite(parsed.width) ? Math.round(parsed.width) : 0
    const height = typeof parsed.height === 'number' && Number.isFinite(parsed.height) ? Math.round(parsed.height) : 0
    if (width < MIN_WIDTH || height < MIN_HEIGHT) return null
    const x = typeof parsed.x === 'number' && Number.isFinite(parsed.x) ? Math.round(parsed.x) : undefined
    const y = typeof parsed.y === 'number' && Number.isFinite(parsed.y) ? Math.round(parsed.y) : undefined
    return {
      ...(x !== undefined && y !== undefined ? { x, y } : {}),
      width,
      height,
      isMaximized: parsed.isMaximized === true
    }
  } catch {
    return null
  }
}

function intersectionArea(a: Rect, b: Rect): { width: number; height: number } {
  const left = Math.max(a.x, b.x)
  const right = Math.min(a.x + a.width, b.x + b.width)
  const top = Math.max(a.y, b.y)
  const bottom = Math.min(a.y + a.height, b.y + b.height)
  return {
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top)
  }
}

/**
 * Resolves a restored window state against the currently attached display work areas.
 * Prevents off-screen windows after disconnecting monitors or changing 125%/150% DPI scaling on Windows.
 */
export function resolveRestoredWindowBounds(
  saved: PersistedWindowState | null,
  workAreas: readonly Rect[],
  primaryWorkArea?: Rect
): PersistedWindowState {
  const fallbackArea = primaryWorkArea ?? workAreas[0]
  const baseWidth = Math.max(MIN_WIDTH, saved?.width ?? DEFAULT_WIDTH)
  const baseHeight = Math.max(MIN_HEIGHT, saved?.height ?? DEFAULT_HEIGHT)

  if (!fallbackArea) {
    return {
      width: baseWidth,
      height: baseHeight,
      ...(saved?.x !== undefined && saved?.y !== undefined ? { x: saved.x, y: saved.y } : {}),
      isMaximized: saved?.isMaximized === true
    }
  }

  const clampToArea = (area: Rect, x?: number, y?: number): PersistedWindowState => {
    const width = Math.min(baseWidth, Math.max(MIN_WIDTH, area.width))
    const height = Math.min(baseHeight, Math.max(MIN_HEIGHT, area.height))
    const clampedX =
      x === undefined
        ? area.x + Math.max(0, Math.round((area.width - width) / 2))
        : Math.max(area.x, Math.min(x, area.x + Math.max(0, area.width - width)))
    const clampedY =
      y === undefined
        ? area.y + Math.max(0, Math.round((area.height - height) / 2))
        : Math.max(area.y, Math.min(y, area.y + Math.max(0, area.height - height)))
    return {
      x: clampedX,
      y: clampedY,
      width,
      height,
      isMaximized: saved?.isMaximized === true
    }
  }

  if (!saved || saved.x === undefined || saved.y === undefined) {
    return clampToArea(fallbackArea)
  }

  const candidate: Rect = { x: saved.x, y: saved.y, width: baseWidth, height: baseHeight }
  let bestArea: Rect | null = null
  let bestScore = 0
  for (const area of workAreas) {
    const overlap = intersectionArea(candidate, area)
    if (overlap.width >= MIN_VISIBLE_OVERLAP && overlap.height >= MIN_VISIBLE_OVERLAP) {
      const score = overlap.width * overlap.height
      if (score > bestScore) {
        bestScore = score
        bestArea = area
      }
    }
  }

  if (bestArea) {
    return clampToArea(bestArea, saved.x, saved.y)
  }
  return clampToArea(fallbackArea)
}
