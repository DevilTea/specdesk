// 把 38 條主張寫成驗算的輸入，一行一條：{ name, batch, claim }，格式見 oracle/format.md。
// 用法（repo root）：sh docs/research/2026-12-23-state-model-spike/run.sh product/claims38-batches.mjs <輸出的 .jsonl>
// 產品格式的 Lifecycle（編號當 key）轉成驗算的格式（名字當 key）。看不懂的寫法直接丟例外，不默默略過。
import { writeFileSync } from 'node:fs'
import { build, chapters } from './owners.mjs'

const output = process.argv[2]
if (!output) {
  console.error('用法：claims38-batches.mjs <輸出的 .jsonl>')
  process.exit(1)
}

const filled = value => value && Object.keys(value).length > 0

function convertFsm(machine) {
  if (machine.kind !== 'fsm') throw new Error(`member 不是單一狀態圖：${machine.key}`)
  if (filled(machine.emits)) throw new Error(`${machine.key} 的 emits 還沒轉`)
  const states = Object.values(machine.states).map(state => [state.key, {
    ...(state.final ? { type: 'final' } : {}),
    ...(state.on
      ? { on: Object.fromEntries(Object.entries(state.on).map(([event, target]) => [machine.events[event].key, machine.states[target].key])) }
      : {}),
  }])
  return { kind: 'fsm', initial: machine.states[machine.initial].key, states: Object.fromEntries(states) }
}

function convertLifecycle({ product, ...rest }) {
  const root = product.machines[product.root]
  if (root.kind === 'fsm') {
    const { kind, ...machine } = convertFsm(root)
    return { ...rest, ...machine }
  }
  if (filled(root.routes) || filled(root.emits)) throw new Error(`${rest.key} 的 routes、emits 還沒轉`)
  const members = root.members
  const machineOf = (id) => {
    const member = members[id]
    const machine = product.machines[member.machine ?? member.use ?? member.definition ?? member.def]
    if (!machine) throw new Error(`看不懂的 member：${JSON.stringify(member)}`)
    return machine
  }
  const ids = Object.keys(members)
  const finalMembers = (root.finalMembers ?? []).map(id => members[id].key)
  return {
    ...rest,
    kind: 'composition',
    defs: Object.fromEntries(ids.map(id => [machineOf(id).key, convertFsm(machineOf(id))])),
    members: Object.fromEntries(ids.map(id => [members[id].key, machineOf(id).key])),
    events: Object.fromEntries(Object.values(root.events).map(event => [
      event.key,
      event.dispatch.map(item => ({ member: members[item.member].key, event: machineOf(item.member).events[item.event].key })),
    ])),
    ...(finalMembers.length ? { finalMembers } : {}),
  }
}

const lines = []
let converted = 0
for (const chapter of chapters) {
  const batch = build(chapter).flat(Infinity).map((item) => {
    if (item.kind !== 'lifecycle' || !item.data.product) return item
    converted++
    return { ...item, data: convertLifecycle(item.data) }
  })
  for (const claim of Object.keys(chapter.text))
    lines.push(JSON.stringify({ name: `${chapter.real ? '真實' : '改寫'} ${chapter.name} ${claim}`, batch, claim }))
}
writeFileSync(output, `${lines.join('\n')}\n`)
console.log(`${lines.length} 條；轉了 ${converted} 份 Lifecycle`)
