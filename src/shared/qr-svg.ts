/**
 * Zero-dependency ISO/IEC 18004 QR Code (Byte mode, ECC Level M, Versions 1..10) SVG generator.
 * Used on the desktop Remote Access settings screen to render scannable pairing QR codes
 * without adding third-party dependencies.
 */

// ECC Level M parameters for Versions 1..10:
// [version, totalCodewords, ecCodewordsPerBlock, group1Blocks, group1DataCw, group2Blocks, group2DataCw]
const VERSION_M_SPECS: ReadonlyArray<readonly [number, number, number, number, number, number, number]> = [
  [1, 26, 10, 1, 16, 0, 0],
  [2, 44, 16, 1, 28, 0, 0],
  [3, 70, 26, 1, 44, 0, 0],
  [4, 100, 18, 2, 32, 0, 0],
  [5, 134, 24, 2, 43, 0, 0],
  [6, 172, 16, 4, 27, 0, 0],
  [7, 196, 18, 4, 31, 0, 0],
  [8, 242, 22, 2, 38, 2, 39],
  [9, 292, 22, 3, 36, 2, 37],
  [10, 346, 26, 4, 43, 1, 44]
]

const ALIGNMENT_CENTERS: Readonly<Record<number, readonly number[]>> = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50]
}

// GF(256) with primitive polynomial 0x11d
const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255]
  }
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return GF_EXP[GF_LOG[a] + GF_LOG[b]]
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1])
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1)
    const factor = GF_EXP[i]
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]
      next[j + 1] ^= gfMul(poly[j], factor)
    }
    poly = next
  }
  return poly
}

function rsComputeEcc(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount)
  const rem = new Uint8Array(ecCount)
  for (const b of data) {
    const factor = b ^ rem[0]
    rem.copyWithin(0, 1)
    rem[ecCount - 1] = 0
    for (let i = 0; i < ecCount; i++) {
      rem[i] ^= gfMul(gen[i + 1], factor)
    }
  }
  return rem
}

function encodeFormatBits(mask: number): number {
  // ECC Level M = 00 (2 bits), mask = 3 bits
  const data = (0b00 << 3) | (mask & 0x7)
  let rem = data
  for (let i = 0; i < 10; i++) {
    rem = (rem << 1) ^ (((rem >> 9) & 1) * 0x537)
  }
  return ((data << 10) | rem) ^ 0x5412
}

function encodeVersionBits(version: number): number {
  let rem = version
  for (let i = 0; i < 12; i++) {
    rem = (rem << 1) ^ (((rem >> 11) & 1) * 0x1f25)
  }
  return (version << 12) | rem
}

function selectSpec(byteLength: number) {
  for (const spec of VERSION_M_SPECS) {
    const [version, , , g1b, g1d, g2b, g2d] = spec
    const dataCap = g1b * g1d + g2b * g2d
    const charCountBits = version <= 9 ? 8 : 16
    const headerBits = 4 + charCountBits
    const neededBytes = Math.ceil((headerBits + byteLength * 8) / 8)
    if (neededBytes <= dataCap) return spec
  }
  throw new Error('QR payload exceeds supported Version 10 capacity (213 bytes).')
}

export interface QrMatrix {
  version: number
  size: number
  modules: boolean[][]
}

export function generateQrMatrix(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text)
  const [version, , ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data] = selectSpec(bytes.length)
  const totalDataCw = g1Blocks * g1Data + g2Blocks * g2Data
  const charCountBits = version <= 9 ? 8 : 16

  const bits: number[] = []
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) {
      bits.push((val >>> i) & 1)
    }
  }

  // Byte mode indicator 0100
  pushBits(0b0100, 4)
  pushBits(bytes.length, charCountBits)
  for (const b of bytes) pushBits(b, 8)

  // Terminator (up to 4 zero bits)
  const maxDataBits = totalDataCw * 8
  const termLen = Math.min(4, maxDataBits - bits.length)
  for (let i = 0; i < termLen; i++) bits.push(0)
  while (bits.length % 8 !== 0) bits.push(0)

  const dataCw = new Uint8Array(totalDataCw)
  let cwIdx = 0
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0
    for (let b = 0; b < 8; b++) val = (val << 1) | bits[i + b]
    dataCw[cwIdx++] = val
  }
  const padBytes = [0xec, 0x11]
  let padIdx = 0
  while (cwIdx < totalDataCw) {
    dataCw[cwIdx++] = padBytes[padIdx++ % 2]
  }

  // Split into blocks & compute Reed-Solomon ECC
  const dataBlocks: Uint8Array[] = []
  const eccBlocks: Uint8Array[] = []
  let offset = 0
  for (let i = 0; i < g1Blocks; i++) {
    const slice = dataCw.subarray(offset, offset + g1Data)
    dataBlocks.push(slice)
    eccBlocks.push(rsComputeEcc(slice, ecPerBlock))
    offset += g1Data
  }
  for (let i = 0; i < g2Blocks; i++) {
    const slice = dataCw.subarray(offset, offset + g2Data)
    dataBlocks.push(slice)
    eccBlocks.push(rsComputeEcc(slice, ecPerBlock))
    offset += g2Data
  }

  // Interleave codewords
  const interleaved: number[] = []
  const maxBlockData = Math.max(g1Data, g2Data)
  for (let i = 0; i < maxBlockData; i++) {
    for (const blk of dataBlocks) {
      if (i < blk.length) interleaved.push(blk[i])
    }
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const blk of eccBlocks) {
      interleaved.push(blk[i])
    }
  }

  const size = version * 4 + 17
  const modules: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false))
  const isFunction: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false))

  const setFunction = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return
    modules[r][c] = dark
    isFunction[r][c] = true
  }

  // Finder patterns + separators
  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr
        const c = left + dc
        if (r < 0 || r >= size || c < 0 || c >= size) continue
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6
        const dark =
          inOuter &&
          (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4))
        setFunction(r, c, dark)
      }
    }
  }
  drawFinder(0, 0)
  drawFinder(0, size - 7)
  drawFinder(size - 7, 0)

  // Timing patterns
  for (let i = 0; i < size; i++) {
    if (!isFunction[6][i]) setFunction(6, i, i % 2 === 0)
    if (!isFunction[i][6]) setFunction(i, 6, i % 2 === 0)
  }

  // Alignment patterns
  const centers = ALIGNMENT_CENTERS[version] ?? []
  for (const cr of centers) {
    for (const cc of centers) {
      if (isFunction[cr][cc]) continue
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc))
          setFunction(cr + dr, cc + dc, dist !== 1)
        }
      }
    }
  }

  // Reserve format info + dark module
  for (let i = 0; i < 9; i++) {
    if (!isFunction[8][i]) setFunction(8, i, false)
    if (!isFunction[i][8]) setFunction(i, 8, false)
  }
  for (let i = 0; i < 8; i++) {
    setFunction(8, size - 1 - i, false)
    setFunction(size - 1 - i, 8, false)
  }
  setFunction(size - 8, 8, true)

  // Version info for >= 7
  if (version >= 7) {
    const vBits = encodeVersionBits(version)
    for (let i = 0; i < 18; i++) {
      const dark = ((vBits >>> i) & 1) === 1
      const r = Math.floor(i / 3)
      const c = size - 11 + (i % 3)
      setFunction(r, c, dark)
      setFunction(c, r, dark)
    }
  }

  // Place data bits in zigzag columns
  const allBits: number[] = []
  for (const cw of interleaved) {
    for (let i = 7; i >= 0; i--) allBits.push((cw >>> i) & 1)
  }

  let bitIdx = 0
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    const upward = ((right + 1) & 2) === 0
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step
      for (let j = 0; j < 2; j++) {
        const c = right - j
        if (isFunction[r][c]) continue
        modules[r][c] = bitIdx < allBits.length ? allBits[bitIdx++] === 1 : false
      }
    }
  }

  // Mask pattern 0: (r + c) % 2 === 0 (also evaluate masks 0..7 for lowest penalty)
  const maskPredicates: Array<(r: number, c: number) => boolean> = [
    (r, c) => (r + c) % 2 === 0,
    (r) => r % 2 === 0,
    (_, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
    (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
    (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
    (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
  ]

  const applyFormat = (grid: boolean[][], maskIdx: number) => {
    const bitsVal = encodeFormatBits(maskIdx)
    for (let i = 0; i <= 5; i++) grid[8][i] = ((bitsVal >>> i) & 1) === 1
    grid[8][7] = ((bitsVal >>> 6) & 1) === 1
    grid[8][8] = ((bitsVal >>> 7) & 1) === 1
    grid[7][8] = ((bitsVal >>> 8) & 1) === 1
    for (let i = 9; i < 15; i++) grid[14 - i][8] = ((bitsVal >>> i) & 1) === 1
    for (let i = 0; i < 8; i++) grid[size - 1 - i][8] = ((bitsVal >>> i) & 1) === 1
    for (let i = 8; i < 15; i++) grid[8][size - 15 + i] = ((bitsVal >>> i) & 1) === 1
    grid[size - 8][8] = true
  }

  const penalty = (grid: boolean[][]): number => {
    let score = 0
    let darkCount = 0
    for (let r = 0; r < size; r++) {
      let runLen = 1
      for (let c = 0; c < size; c++) {
        if (grid[r][c]) darkCount++
        if (c > 0) {
          if (grid[r][c] === grid[r][c - 1]) {
            runLen++
            if (runLen === 5) score += 3
            else if (runLen > 5) score += 1
          } else {
            runLen = 1
          }
        }
      }
    }
    for (let c = 0; c < size; c++) {
      let runLen = 1
      for (let r = 1; r < size; r++) {
        if (grid[r][c] === grid[r - 1][c]) {
          runLen++
          if (runLen === 5) score += 3
          else if (runLen > 5) score += 1
        } else {
          runLen = 1
        }
      }
    }
    for (let r = 0; r < size - 1; r++) {
      for (let c = 0; c < size - 1; c++) {
        const v = grid[r][c]
        if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) {
          score += 3
        }
      }
    }
    const pct = (darkCount * 100) / (size * size)
    score += Math.floor(Math.abs(pct - 50) / 5) * 10
    return score
  }

  let bestGrid = modules
  let bestScore = Number.POSITIVE_INFINITY
  for (let m = 0; m < maskPredicates.length; m++) {
    const candidate = modules.map((row, r) =>
      row.map((val, c) => (!isFunction[r][c] && maskPredicates[m](r, c) ? !val : val))
    )
    applyFormat(candidate, m)
    const s = penalty(candidate)
    if (s < bestScore) {
      bestScore = s
      bestGrid = candidate
    }
  }

  return { version, size, modules: bestGrid }
}

export function generateQrSvg(text: string, options?: { quietZone?: number; darkColor?: string; lightColor?: string }): string {
  const quiet = options?.quietZone ?? 4
  const darkColor = options?.darkColor ?? '#1F2329'
  const lightColor = options?.lightColor ?? '#FFFFFF'
  const { size, modules } = generateQrMatrix(text)
  const total = size + quiet * 2
  const parts: string[] = []
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) {
        parts.push(`M${c + quiet},${r + quiet}h1v1h-1z`)
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="${lightColor}"/><path d="${parts.join('')}" fill="${darkColor}"/></svg>`
}
