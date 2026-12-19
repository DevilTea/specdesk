// RFC 已轉移章節的標示和凍結檢查（docs/rfc/tools/check.mjs 用，D456 (1)）。放在 scripts/，測試引用它時不讀 docs/（ci-scope 的 DOCS_READ_BY_CODE）。
//
// 標示寫在轉移單位的標題上：整章寫在 H1，一節寫在那一節的 H2、H3。
// - 〔已轉移：specdesk-spec <commit>〕：凍結。內容以規格為準，RFC 這一節不再改；內容的 sha256 記在清單（docs/rfc/migrated-frozen.json）。
// - 〔已轉移、待同步：specdesk-spec <commit>〕：已經轉移，但 RFC 之後又改了、規格還沒跟上（spec-migration-record §4.7），同步的變更集 merge 之前還能改，不比對清單。
// 範圍是這個標題到下一個同級或更高級的標題之前（H1 是整個檔案），包含標題那一行和底下的小節，不含結尾的空行；換行統一成 LF。
// 標記只收 H1–H3；凍結的範圍裡不能再有已轉移的標記（凍結的內容整段以規格為準，裡面不會有還能改的部分）。
import { createHash } from 'node:crypto'

export const FROZEN = '已轉移'
export const PENDING = '已轉移、待同步'
const KINDS = new Set([FROZEN, PENDING])
const NOTE = /^specdesk-spec ([0-9a-f]{7,40})$/

/** 一行裡看得到的〔…〕標記內文；劃掉的文字和行內程式碼不算（和 check.mjs 相同）。 */
function markersOf(line) {
  const visible = line.replace(/~~.*?~~/g, '').replace(/`[^`]*`/g, '')
  return [...visible.matchAll(/〔([^〕]*)〕/g)].map((m) => m[1])
}

/** 標記內文是不是已轉移的兩種之一；是的話回傳種類和說明。 */
function migratedMarker(body) {
  const i = body.indexOf('：')
  const kind = i < 0 ? body : body.slice(0, i)
  return KINDS.has(kind) ? { kind, note: i < 0 ? '' : body.slice(i + 1) } : null
}

/** 標題的識別文字：拿掉全部〔…〕標記之後的整行，例如 `### 1.2 token`。 */
export const headingKey = (line) => line.replace(/〔[^〕]*〕/g, '').trim()

export const sha256 = (text) => createHash('sha256').update(text).digest('hex')

/**
 * 一份 Markdown 文字裡標了已轉移的章節，以及標記本身的問題。`line` 是從 0 開始的行號。
 * 回傳 `{ sections: [{ line, kind, commit, heading, sha256 }], problems: [{ line, message }] }`。
 */
export function migratedSections(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const headings = [] // { line, level }
  const marked = [] // { line, level, kind, commit }
  const problems = []
  let fence = false
  lines.forEach((line, i) => {
    if (/^```/.test(line)) { fence = !fence; return }
    if (fence) return
    const h = line.match(/^(#{1,6}) /)
    if (h) headings.push({ line: i, level: h[1].length })
    const found = markersOf(line).map(migratedMarker).filter(Boolean)
    if (found.length === 0) return
    if (!h || h[1].length > 3) return problems.push({ line: i, message: `〔${found[0].kind}〕只能標在 H1–H3 的標題上` })
    if (found.length > 1) return problems.push({ line: i, message: '一個標題只能有一個〔已轉移〕標記' })
    const note = found[0].note.match(NOTE)
    if (!note) return problems.push({ line: i, message: `〔${found[0].kind}〕的說明要寫成「specdesk-spec <commit>」` })
    marked.push({ line: i, level: h[1].length, kind: found[0].kind, commit: note[1] })
  })
  const sections = marked.map((m) => {
    const next = headings.find((h) => h.line > m.line && h.level <= m.level)
    const end = next ? next.line : lines.length
    if (m.kind === FROZEN) {
      for (const inner of marked) if (inner.line > m.line && inner.line < end) problems.push({ line: inner.line, message: `凍結的章節（第 ${m.line + 1} 行）裡不能再標〔${inner.kind}〕` })
    }
    const body = lines.slice(m.line, end)
    while (body.length > 1 && body.at(-1).trim() === '') body.pop()
    return { line: m.line, kind: m.kind, commit: m.commit, heading: headingKey(lines[m.line]), sha256: sha256(body.join('\n')) }
  })
  return { sections, problems }
}

/** 凍結的章節在清單裡的樣子：`{ file, heading, commit, sha256 }`。`docs` 是 `[{ file, text }]`。 */
export function frozenEntries(docs) {
  return [...docs].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0)).flatMap(({ file, text }) => migratedSections(text).sections
    .filter((s) => s.kind === FROZEN)
    .map((s) => ({ file, heading: s.heading, commit: s.commit, sha256: s.sha256 })))
}

/**
 * 比對標記和清單（`{ sections: [{ file, heading, commit, sha256 }] }`）。回傳 `[{ file, line?, message }]`：
 * 標記本身的問題、標了凍結卻不在清單、內容或 commit 和清單不符、清單裡有但沒有標凍結（包括標成待同步）。
 */
export function frozenProblems(docs, manifest) {
  const problems = []
  const listed = new Map()
  for (const entry of manifest?.sections ?? []) {
    const key = `${entry.file}\n${entry.heading}`
    if (listed.has(key)) problems.push({ file: entry.file, message: `清單重複列了同一節：${entry.heading}` })
    listed.set(key, { entry, seen: false })
  }
  for (const { file, text } of docs) {
    const { sections, problems: markerProblems } = migratedSections(text)
    for (const p of markerProblems) problems.push({ file, ...p })
    for (const s of sections) {
      if (s.kind !== FROZEN) continue
      const hit = listed.get(`${file}\n${s.heading}`)
      if (!hit) { problems.push({ file, line: s.line, message: `標了〔${FROZEN}〕，但凍結清單沒有這一節：${s.heading}` }); continue }
      hit.seen = true
      if (hit.entry.commit !== s.commit) problems.push({ file, line: s.line, message: `標記的 commit ${s.commit} 和凍結清單的 ${hit.entry.commit} 不同：${s.heading}` })
      if (hit.entry.sha256 !== s.sha256) problems.push({ file, line: s.line, message: `已轉移的章節內容和凍結清單不符（內容以 specdesk-spec 為準，不改 RFC；真的要改，同時更新清單）：${s.heading}` })
    }
  }
  for (const { entry, seen } of listed.values()) {
    if (!seen) problems.push({ file: entry.file, message: `凍結清單有這一節，但 RFC 沒有標〔${FROZEN}〕：${entry.heading}` })
  }
  return problems
}
