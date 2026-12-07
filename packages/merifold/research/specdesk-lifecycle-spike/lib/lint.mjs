// 用法：node lib/lint.mjs <model.json>
// 整合層的示範 lint（merifold 沒有）：列出「只有一種結果的步驟」——非 final、只有一個離開事件的狀態。
// 對流程型的子模型（例如 merge 的步驟）來說，這種狀態等於宣稱「這一步不會失敗」，要人確認。
import { readFileSync } from 'node:fs'
const config = JSON.parse(readFileSync(process.argv[2], 'utf8'))
// --transient：只看標了 transient 的狀態；--ignore a,b：不算離開事件（例如 crashed）
const onlyTransient = process.argv.includes('--transient')
const ignore = (process.argv.find(a => a.startsWith('--ignore='))?.slice(9) ?? '').split(',')
const walk = (c, path) => {
	if (c.kind === 'fsm') {
		for (const [name, s] of Object.entries(c.states)) {
			if (s.type === 'final' || (onlyTransient && !s.transient)) continue
			const exits = Object.entries(s.on ?? {}).filter(([e, t]) => t !== name && !ignore.includes(e))
			if (exits.length === 1) console.log(`single-exit  ${path}/${name}  只能經由 ${exits[0][0]} 離開 → ${exits[0][1]}`)
			if (exits.length === 0) console.log(`no-exit      ${path}/${name}  沒有離開的事件`)
		}
	}
	for (const [k, d] of Object.entries(c.defs ?? {})) walk(d, `${path}/defs/${k}`)
}
walk(config, config.id)
