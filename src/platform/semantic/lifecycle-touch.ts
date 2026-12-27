import type { LifecycleCompositionElement, LifecycleFsmElement, LifecycleMemberPath } from './lifecycle-elements'
import type { LifecycleModel } from './lifecycle-model'

/**
 * 一個公開事件送得到哪些 member（D503 (3)）：操作的條件只能讀這個操作不會改到的 member。
 *
 * 只看格式，不跑狀態圖：事件送到了、但在那個狀態不會換狀態的，也算送得到。合成沿 `dispatch` 一層一層往下；member 收到事件時可能發出的 signal 經過 `routes` 再送到別的 member，
 * 那些 member 一樣會被改到，也算〔推得：D503 (3)〕。signal 可不可能發出照它的 `select`：要有一條這個事件的轉換符合來源、事件和目標；轉發最終狀態的 signal（`{ final: true }`）一律當成可能。
 * 根是 FSM 時沒有 member，整份是一個（空的路徑）。
 */
export function membersReached(model: LifecycleModel, event: string): readonly LifecycleMemberPath[] {
	const { doc } = model
	type Reached = Readonly<{ members: readonly LifecycleMemberPath[]; signals: ReadonlySet<string> }>
	const memo = new Map<string, Reached>()
	const visit = (machineId: string, eventId: string): Reached => {
		const key = `${machineId}\u0000${eventId}`
		const known = memo.get(key)
		if (known) return known
		// 機器的包含關係不能循環（格式檢查），這裡只防手改的內容。
		memo.set(key, { members: [], signals: new Set() })
		const machine = doc.machines[machineId]
		let found: Reached = { members: [], signals: new Set() }
		if (machine?.kind === 'fsm') found = { members: [[]], signals: fsmSignals(machine as LifecycleFsmElement, eventId) }
		else if (machine?.kind === 'composition') {
			const composition = machine as LifecycleCompositionElement
			const members = new Map<string, LifecycleMemberPath>()
			/** 已經發出的（member、signal）和已經送到的（member、事件）。 */
			const emitted = new Set<string>()
			const delivered = new Set<string>()
			const queue = [...composition.events[eventId]?.dispatch ?? []]
			for (const item of queue) {
				const at = `${item.member}\u0000${item.event}`
				const inner = composition.members[item.member]?.machine
				if (delivered.has(at) || inner === undefined) continue
				delivered.add(at)
				const reached = visit(inner, item.event)
				for (const path of reached.members) members.set([item.member, ...path].join('.'), [item.member, ...path])
				for (const signal of reached.signals) {
					emitted.add(`${item.member}\u0000${signal}`)
					for (const route of composition.routes ?? []) if (route.from.member === item.member && route.from.signal === signal) queue.push(...route.to)
				}
			}
			const signals = Object.entries(composition.signals ?? {}).filter(([, { forward }]) => forward === undefined || !('member' in forward) || emitted.has(`${forward.member}\u0000${forward.signal}`))
			found = { members: [...members.values()], signals: new Set(signals.map(([id]) => id)) }
		}
		memo.set(key, found)
		return found
	}
	return visit(doc.root, event).members
}

/** 一台 FSM 收到這個事件時可能發出的 signal。 */
function fsmSignals(machine: LifecycleFsmElement, event: string): ReadonlySet<string> {
	const moves = Object.entries(machine.states).flatMap(([source, state]) => state.on?.[event] === undefined ? [] : [{ source, target: state.on[event] }])
	return new Set(Object.entries(machine.signals ?? {}).filter(([, { select }]) => select === undefined || ((select.event === undefined || select.event === event)
		&& moves.some(move => (select.source === undefined || select.source === move.source) && (select.target === undefined || select.target === move.target)))).map(([id]) => id))
}
