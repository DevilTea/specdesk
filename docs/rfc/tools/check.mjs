#!/usr/bin/env node
// RFC 文件檢查：狀態標記、問題紀錄、決定編號、相對連結。
// 用法：node docs/rfc/tools/check.mjs [--list 草案,待討論] [--update-frozen]
// 規則見 README.md 的「狀態標記」；另外檢查標題結構（一個 H1、H2 編號不重複，scripts/rfc-headings.mjs），
// 以及已轉移章節的凍結（D456 (1)，scripts/rfc-migrated.mjs）：標〔已轉移〕的章節內容要和 migrated-frozen.json 記的 sha256 相同。
// --update-frozen 照目前標〔已轉移〕的章節重寫 migrated-frozen.json，只在確定要凍結或改凍結的章節時用，清單的改變要在 review 看得到。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { headingProblems } from '../../../scripts/rfc-headings.mjs'
import { FROZEN, frozenEntries, frozenProblems, PENDING } from '../../../scripts/rfc-migrated.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const STATUSES = ['共識', '推得', '已接受', '實作', '背景', '未來', '草案', '待討論', '推論', '時機已定', FROZEN, PENDING]
const NEEDS_NOTE = new Set(['共識', '推得', '未來', '時機已定'])
const NEEDS_DECISION = new Set(['推得', '未來', '時機已定'])
const OPEN = new Set(['草案', '待討論', '推論'])
const PER_ITEM = '見各條'
// 已轉移的兩種標記不是內容的狀態：不算章節的狀態標記，也不影響「見各條」（格式和位置由 scripts/rfc-migrated.mjs 檢查）
const MIGRATED = new Set([FROZEN, PENDING])

const listArg = process.argv.indexOf('--list')
const listed = new Set(listArg > 0 ? process.argv[listArg + 1].split(',') : [...OPEN])

const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const p = path.join(dir, e.name)
  return e.isDirectory() ? walk(p) : e.name.endsWith('.md') ? [p] : []
})
const rel = (p) => path.relative(root, p)
const allFiles = walk(root)
const designFiles = allFiles.filter((f) => /^(0\d-|domains\/|cross-cutting\/)/.test(rel(f)))

const decisions = new Set()
for (const m of fs.readFileSync(path.join(root, 'decisions.md'), 'utf8').matchAll(/^\| (D\d+) \|/gm)) decisions.add(m[1])

const errors = []
const counts = {}
const openItems = []
const err = (f, i, msg) => errors.push(`${rel(f)}:${i + 1} ${msg}`)

function decisionRefs(text) {
  const refs = []
  for (const m of text.matchAll(/D(\d+)(?:–D(\d+))?/g)) {
    const a = Number(m[1]), b = m[2] ? Number(m[2]) : a
    for (let n = a; n <= b; n++) refs.push(`D${n}`)
  }
  return refs
}

function parseMarkers(line) {
  const visible = line.replace(/~~.*?~~/g, '').replace(/`[^`]*`/g, '')
  return [...visible.matchAll(/〔([^〕]*)〕/g)].map((m) => m[1])
}

function checkMarker(f, i, body) {
  const m = body.match(/^([^：]+)(?:：(.+))?$/)
  const status = m?.[1]
  if (!m || !STATUSES.includes(status)) return err(f, i, `無效的標記〔${body}〕`), null
  const note = m[2] ?? ''
  if (NEEDS_NOTE.has(status) && !note) err(f, i, `〔${status}〕要寫依據`)
  const refs = decisionRefs(note)
  if (NEEDS_DECISION.has(status) && refs.length === 0) err(f, i, `〔${status}〕要引用決定編號`)
  for (const r of refs) if (!decisions.has(r)) err(f, i, `引用了不存在的 ${r}`)
  counts[status] = (counts[status] ?? 0) + 1
  return { status, note }
}

for (const f of designFiles) {
  const lines = fs.readFileSync(f, 'utf8').split('\n')
  let fence = false
  let section = null // { kind: 'status' | 'log', perItem }
  lines.forEach((line, i) => {
    if (/^```/.test(line)) { fence = !fence; return }
    if (fence) return
    const allMarkers = parseMarkers(line).map((b) => checkMarker(f, i, b)).filter(Boolean)
    const markers = allMarkers.filter((mk) => !MIGRATED.has(mk.status))
    for (const mk of markers) if (listed.has(mk.status)) openItems.push(`${rel(f)}:${i + 1} 〔${mk.status}${mk.note ? '：' + mk.note : ''}〕 ${line.replace(/〔[^〕]*〕/g, '').trim().slice(0, 50)}`)
    const h = line.match(/^(#{2,3}) (.*)$/)
    if (h) {
      const title = h[2]
      if (/問題紀錄$/.test(title)) { section = { kind: 'log' }; return }
      if (h[1] === '##') {
        if (markers.length === 0) err(f, i, `章節沒有狀態標記：${title}`)
        section = { kind: 'status', perItem: markers[0]?.note === PER_ITEM }
      } else if (section) {
        section = { ...section, paragraphMarked: false, ...(markers.length && { perItem: markers[0].note === PER_ITEM }) }
      }
      return
    }
    const item = /^(- |\d+\. )/.test(line)
    if (!item && section && markers.length && line.trim()) section.paragraphMarked = true
    if (!item || !section) return
    if (section.kind === 'log') {
      const ok = /~~/.test(line) || markers.some((mk) => mk.status === '待討論' || mk.status === '時機已定')
      if (!ok) err(f, i, '問題紀錄的項目要劃掉並附結論，或標〔待討論〕、〔時機已定：Dn〕')
    } else if (section.perItem && !section.paragraphMarked && markers.length === 0 && !/^\s*- ~~/.test(line)) {
      err(f, i, '這一節標「見各條」，但這一條沒有狀態標記')
    }
  })
}

// 標題結構：一個 H1、H2 編號不重複（scripts/rfc-headings.mjs）
for (const f of allFiles) {
  for (const problem of headingProblems(fs.readFileSync(f, 'utf8'))) err(f, problem.line, problem.message)
}

// 已轉移章節的凍結（D456 (1)）：標〔已轉移〕的章節和 migrated-frozen.json 比對
const FROZEN_LIST = path.join(root, 'migrated-frozen.json')
const designDocs = designFiles.map((f) => ({ file: rel(f), text: fs.readFileSync(f, 'utf8') }))
if (process.argv.includes('--update-frozen')) {
  const manifest = JSON.parse(fs.readFileSync(FROZEN_LIST, 'utf8'))
  const key = (e) => `${e.file} ${e.heading}`
  const before = new Map(manifest.sections.map((e) => [key(e), e]))
  manifest.sections = frozenEntries(designDocs)
  const after = new Map(manifest.sections.map((e) => [key(e), e]))
  fs.writeFileSync(FROZEN_LIST, JSON.stringify(manifest, null, 2) + '\n')
  const changes = [
    ...[...after].filter(([k]) => !before.has(k)).map(([k]) => `  新增：${k}`),
    ...[...before].filter(([k]) => !after.has(k)).map(([k]) => `  移除：${k}`),
    ...[...after].filter(([k, e]) => before.has(k) && (before.get(k).sha256 !== e.sha256 || before.get(k).commit !== e.commit)).map(([k]) => `  改變：${k}`),
  ]
  console.log(`已重寫 ${rel(FROZEN_LIST)}：${manifest.sections.length} 節${changes.length ? '\n' + changes.join('\n') : '，沒有改變'}`)
}
for (const p of frozenProblems(designDocs, JSON.parse(fs.readFileSync(FROZEN_LIST, 'utf8')))) {
  errors.push(p.line === undefined ? `${p.file} ${p.message}` : `${p.file}:${p.line + 1} ${p.message}`)
}

// 相對連結
for (const f of allFiles) {
  const text = fs.readFileSync(f, 'utf8')
  for (const m of text.matchAll(/\]\(([^)#\s]+)(#[^)]*)?\)/g)) {
    if (/^[a-z]+:/.test(m[1])) continue
    if (!fs.existsSync(path.resolve(path.dirname(f), m[1]))) errors.push(`${rel(f)} 連結失效：${m[1]}`)
  }
}

console.log('標記數量：' + STATUSES.filter((s) => counts[s]).map((s) => `${s} ${counts[s]}`).join('、'))
if (openItems.length) console.log(`\n${[...listed].join('、')}（${openItems.length}）：\n` + openItems.join('\n'))
if (errors.length) {
  console.log(`\n錯誤（${errors.length}）：\n` + errors.join('\n'))
  process.exit(1)
}
console.log('\n沒有錯誤')
