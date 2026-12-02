// 20 章 Clause 的可執行形式試作：property test 直接跑 repo 的實作（唯讀，透過 jiti 載入 TS）
// P1 D59 canonical JSON：round-trip、冪等、和 key 順序無關、檔案層級的 isCanonical
// P2 D196 slug：RFC 文字直接寫成 predicate，和 normalizeSlug 做差分測試
import fc from 'fast-check'
import { createJiti } from '/Users/deviltea/Documents/projects/specdesk/node_modules/.pnpm/jiti@2.7.0/node_modules/jiti/lib/jiti.mjs'
import { isDeepStrictEqual } from 'node:util'
const jiti = createJiti(import.meta.url)
const { resourceJsonBytes } = await jiti.import('/Users/deviltea/Documents/projects/specdesk/src/persistence/file-native.ts')
const { normalizeSlug } = await jiti.import('/Users/deviltea/Documents/projects/specdesk/src/platform/projects/service.ts')
const SEED = 20261202
const results = []
const run = (name, clause, prop, params = {}) => {
  const out = fc.check(prop, { seed: SEED, numRuns: 500, ...params })
  results.push({ name, clause, ok: !out.failed, numRuns: out.numRuns, counterexample: out.failed ? JSON.stringify(out.counterexample).slice(0, 300) : null })
  console.log(`${out.failed ? 'FAIL' : 'ok  '} ${name}（${clause}）${out.failed ? '\n     反例：' + JSON.stringify(out.counterexample).slice(0, 300) : ''}`)
}
// 產生 JSON 值；key 刻意包含 __proto__、constructor、astral 字元和只差大小寫的 key
const key = fc.oneof(fc.string(), fc.constantFrom('__proto__', 'constructor', 'a', 'A', '\u{1F600}', '｡', 'b-', 'b_'))
const json = fc.letrec(tie => ({
  v: fc.oneof({ depthSize: 'small' }, fc.constant(null), fc.boolean(), fc.double({ noNaN: true, noDefaultInfinity: true }), fc.string({ unit: 'grapheme' }), fc.array(tie('v'), { maxLength: 4 }), fc.dictionary(key, tie('v'), { maxKeys: 5 }).map(o => JSON.parse(JSON.stringify(o))))
})).v
const bytes = v => resourceJsonBytes(v).toString('utf8')
const shuffleKeys = (v, r) => Array.isArray(v) ? v.map(x => shuffleKeys(x, r)) : (v && typeof v === 'object') ? Object.fromEntries(Object.entries(v).sort(() => r() - 0.5).map(([k, x]) => [k, shuffleKeys(x, r)])) : v
// JSON 語意下的相等：-0 寫出去會變成 0，這是 JSON 本身的限制，比較前先正規化
const jsonEq = (a, b) => isDeepStrictEqual(JSON.parse(JSON.stringify(a)), b)
run('P1a round-trip：parse(bytes(v)) 等於 v', 'D59', fc.property(json, v => jsonEq(v, JSON.parse(bytes(v)))))
run('P1b 冪等：bytes(parse(bytes(v))) == bytes(v)', 'D59', fc.property(json, v => bytes(JSON.parse(bytes(v))) === bytes(v)))
run('P1c 和 key 的插入順序無關', 'D59「key 固定排序」', fc.property(json, fc.integer(), (v, s) => { let x = s; const r = () => ((x = (x * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff); return bytes(shuffleKeys(v, r)) === bytes(v) }))
run('P1d pretty-printed：除了最外層，每一行用兩個空白的倍數縮排、沒有行尾空白', 'D59', fc.property(json, v => bytes(v).split('\n').every(l => !/\s$/.test(l) && /^( {2})*\S|^$/.test(l))))
// 檔案層級的不變量：merge 時對每個資源檔執行，抓出不是服務寫的（手改、外部工具改）檔案
const isCanonical = text => { try { return bytes(JSON.parse(text)) === text } catch { return false } }
console.log('isCanonical：服務寫的', isCanonical(bytes({ b: 1, a: [1, { d: 2, c: 3 }] })), '；JSON.stringify(_, null, 2) 寫的', isCanonical(JSON.stringify({ b: 1, a: 2 }, null, 2) + '\n'), '；key 已排序但用 tab 縮排', isCanonical('{\n\t"a": 1\n}\n'))
// P2 D196：「1–40 個小寫英數字和 -，開頭和結尾是英數字；…不能長得像專案 ID」
const rfcSlug = s => s.length >= 1 && s.length <= 40 && /^[a-z0-9-]+$/.test(s) && /^[a-z0-9]/.test(s) && /[a-z0-9]$/.test(s) && !/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(s)
const implAccepts = s => { try { normalizeSlug(s); return true } catch { return false } }
const hex = n => fc.stringMatching(new RegExp(`^[0-9a-f]{${n}}$`))
const uuidLike = fc.tuple(hex(8), hex(4), fc.constantFrom('4', '7', '1', 'f'), hex(3), fc.constantFrom('8', 'a', 'c', '0'), hex(3), hex(12)).map(([a, b, v, c, w, d, e]) => `${a}-${b}-${v}${c}-${w}${d}-${e}`)
const slugish = fc.oneof(fc.stringMatching(/^[a-z0-9-]{0,42}$/), uuidLike, fc.string({ maxLength: 6 }).map(s => ` ${s}`), fc.constantFrom('-a', 'a-', 'A', 'a'.repeat(40), 'a'.repeat(41), 'a--b'))
run('P2a 實作接受 ⇔ RFC 文字的 predicate（原始字串）', 'D196', fc.property(slugish, s => implAccepts(s) === rfcSlug(s)), { numRuns: 2000 })
run('P2b 實作接受 ⇔ RFC predicate（先 trim）', 'D196', fc.property(slugish, s => implAccepts(s) === rfcSlug(s.trim())), { numRuns: 2000 })
run('P2c 正規化冪等：normalizeSlug(normalizeSlug(s)) == normalizeSlug(s)', 'D196', fc.property(slugish, s => !implAccepts(s) || normalizeSlug(normalizeSlug(s)) === normalizeSlug(s)), { numRuns: 2000 })
import { writeFileSync } from 'node:fs'
writeFileSync(new URL('../out/properties.json', import.meta.url), JSON.stringify({ seed: SEED, results }, null, 1))
// 讀法 B：「長得像專案 ID」＝任何 UUID 的樣子（不只 v7）
const rfcSlugB = s => s.length >= 1 && s.length <= 40 && /^[a-z0-9-]+$/.test(s) && /^[a-z0-9]/.test(s) && /[a-z0-9]$/.test(s) && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s)
run('P2d 實作接受 ⇔ 讀法 B（原始字串）', 'D196', fc.property(slugish, s => implAccepts(s) === rfcSlugB(s)), { numRuns: 2000 })
run('P2e 實作接受 ⇔ 讀法 B（先 trim）', 'D196', fc.property(slugish, s => implAccepts(s) === rfcSlugB(s.trim())), { numRuns: 2000 })
const proto = JSON.parse('{"__proto__":{"x":1},"a":1}')
console.log('__proto__ key round-trip：', bytes(JSON.parse(bytes(proto))) === bytes(proto) && JSON.stringify(JSON.parse(bytes(proto))) === JSON.stringify(proto))
writeFileSync(new URL('../out/properties.json', import.meta.url), JSON.stringify({ seed: SEED, results }, null, 1))
