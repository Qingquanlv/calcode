const RECOMMENDATIONS_HEADING_RE =
  /^(#{1,4})\s*(?:\d+[.、]\s*)?(?:提效改进实验|改进实验|提效改进建议|改进建议|参考建议|行动建议|改进与排期建议|排期校准与避坑建议|下一步建议|Action\s*Items|Recommendations|Next\s*Actions|Efficiency\s*Improvements|Improvement\s*Experiments)(?:[\s（(：:·—-].*)?$/i

/**
 * Extracts only the actionable recommendations section from a review report Markdown,
 * avoiding dumping full progress tables into Main Chat or previous-retro check-ins.
 */
export function extractReviewRecommendations(markdown: string): string {
  const normalized = markdown.replace(/\r\n/g, '\n').trim()
  if (!normalized) return ''

  const lines = normalized.split('\n')
  let startIdx = -1
  let headingLevel = 0

  for (let i = 0; i < lines.length; i += 1) {
    const match = RECOMMENDATIONS_HEADING_RE.exec(lines[i].trim())
    if (match) {
      startIdx = i + 1
      headingLevel = match[1].length
      break
    }
  }

  if (startIdx === -1) return ''

  const collected: string[] = []
  for (let i = startIdx; i < lines.length; i += 1) {
    const line = lines[i]
    const nextHeading = /^(#{1,6})\s+/.exec(line.trim())
    if (nextHeading && nextHeading[1].length <= headingLevel) {
      break
    }
    collected.push(line)
  }

  return collected.join('\n').trim()
}
