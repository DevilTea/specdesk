// 用法：node lib/diagram.mjs <model.json>  → 每個成員一張 mermaid stateDiagram（審查用）
import { readFileSync } from 'node:fs'
const c = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const one = (id, f) => { console.log(`### ${id}${f.title ? '：' + f.title : ''}\n\n\`\`\`mermaid\nstateDiagram-v2\n  [*] --> ${f.initial}`); for (const [s, st] of Object.entries(f.states)) { const g = new Map(); for (const [e, t] of Object.entries(st.on ?? {})) if (!(t === s && /^(require|allow|touch)/.test(e))) g.set(t, [...(g.get(t) ?? []), e]); for (const [t, es] of g) console.log(`  ${s} --> ${t}: ${es.join(' / ')}`); if (st.type === 'final') console.log(`  ${s} --> [*]`) } console.log('```\n') }
if (c.kind === 'fsm') one(c.id, c); else for (const [m, d] of Object.entries(c.members)) one(m, c.defs[d])
