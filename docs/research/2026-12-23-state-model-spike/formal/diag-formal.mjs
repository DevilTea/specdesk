// 看 s、d 兩組的一份為什麼規格有錯
import { makeCompares, makeSets } from './gen-formal.mjs'
import { to4a } from './spec.mjs'
import { world } from './product.mjs'
for (const id of process.argv[2].split(',')) { const s = +id.slice(1), { batch } = (id[0] === 's' ? makeSets : makeCompares)(s), w = await world(to4a(batch)); console.log(id, w.refused ?? [...new Set([...w.errors.of(w.rule, w.claims.get('c').id).values()].flat().map(d => `${d.code} ${d.message.slice(0, 300)}`))].join('\n   ')) }
process.exit(0)
