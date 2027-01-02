// 看一份：node … formal/one.mjs <編號>
import { make } from '../compare/gen-subjects.mjs'
import { truth } from '../oracle/oracle.mjs'
import { to4a } from './spec.mjs'
import { ask, world } from './product.mjs'
const KINDS = ['invariant', 'reachability', 'recoverability', 'absence']
for (const s of process.argv[2].split(',').map(Number)) {
	const b = to4a(make(s, KINDS[s % 4]).batch), t = Date.now(), w = await world(b), t1 = Date.now(), a = w.refused ? { verdict: '寫不進去', why: w.refused } : ask(w), v = truth(b, 'c', {}, { maxMs: 5000, maxStates: 3000 })
	console.log(s, KINDS[s % 4], a.verdict, (a.why ?? JSON.stringify(a.reasons ?? a.limits ?? "")).slice(0, 300), '｜', v.verdict, v.reason?.slice(0, 120), JSON.stringify(v.limits)?.slice(0, 120), `${t1 - t}ms ${Date.now() - t1}ms`)
	if (process.env.V) { for (const x of b) console.log(x.kind, JSON.stringify(x.data)); console.log(JSON.stringify(a, null, 1)); console.log(JSON.stringify(v, null, 1)) }
}
process.exit(0)
