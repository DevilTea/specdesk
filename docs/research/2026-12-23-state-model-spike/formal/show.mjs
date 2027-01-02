// 看一份：show.mjs <組編號>。換完的規格和兩邊的答案；GIVE=1 交範圍。
import { make } from '../compare/gen-subjects.mjs'
import { both } from './both.mjs'
import { KINDS, makeCompares, makeMissed, makeSets, makeWrong } from './gen-formal.mjs'
import { to4a } from './spec.mjs'
for (const id of process.argv[2].split(',')) {
	const s = +id.slice(1), { batch } = id[0] === 'g' ? make(s, KINDS[s % 4]) : ({ s: makeSets, d: makeCompares, x: makeWrong, m: makeMissed })[id[0]](s), b = to4a(batch), { product, oracle, ...r } = await both(b, { give: process.env.GIVE ? process.env.GIVE === '1' : Math.floor(s / 4) % 2 === 1 })
	console.log(`\n=== ${id} ${r.class} ${r.level ?? ''} ${r.why ?? ''} 交了 ${r.given}`)
	for (const x of b) console.log(x.kind, JSON.stringify(x.data))
	const { constructs, trace, ...p } = product ?? {}
	console.log('引擎', JSON.stringify({ ...p, trace: trace?.steps.map(t => `${t.label.operation ?? JSON.stringify(t.label)}.${t.label.outcome ?? ''}(${JSON.stringify(t.label.params ?? {})}${JSON.stringify(t.label.picked ?? {})}) → ${JSON.stringify(t.state?.nouns)}`) }))
	console.log('驗算', JSON.stringify({ ...oracle, cex: undefined }))
}
process.exit(0)
