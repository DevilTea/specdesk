// 看一份為什麼 spec_invalid
import { make } from '../compare/gen-subjects.mjs'
import { to4a } from './spec.mjs'
import { world } from './product.mjs'
for (const s of process.argv[2].split(',').map(Number)) { const w = await world(to4a(make(s, ['invariant', 'reachability', 'recoverability', 'absence'][s % 4]).batch)); console.log(s, w.refused ?? [...new Set([...w.errors.of(w.rule, w.claims.get('c').id).values()].flat().map(d => `${d.code} ${d.message.slice(0, 260)}`))].join('\n   ')) }
process.exit(0)
