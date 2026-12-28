import type { TransitionPredicate } from './config'
import type { EngineBudget } from './model-budget'
import type { CompiledModel } from './model-compiler'
import type { LifecycleSnapshot, TransitionResult } from './model-engine'
import { enabledEvents, isFinalSnapshot, snapshotKey } from './model-engine'

/**
 * `allow` 是分析的邊過濾（`LifecycleAssertionOptions.allowTransition`），只看分析的宣告本身（根）的事件：沒有 `member` 的 `enabled`、`deadEnd`
 * （包括根的 observable 裡的）照過濾之後的可用事件判斷；選了 member 的照 member 本身的模型判斷。
 *
 * `opposite` 是有不確定的邊時（`LifecycleAssertionOptions.uncertain`）的另一種過濾：問的是「可能成立」時 `allow` 算進不確定的邊、`opposite` 不算，問「一定成立」時相反。
 * `enabled` 看 `allow`；事件越多越不成立的 `deadEnd` 看 `opposite`；`not` 和 `implies` 的前件裡兩個對調。
 */
interface Context { readonly snapshot: LifecycleSnapshot, readonly edge?: TransitionResult, readonly allow?: Allow, readonly opposite?: Allow }
type Allow = (snapshot: LifecycleSnapshot, event: string) => boolean
/** `opposite` 對調前後的答案不同，分開記。 */
type PredicateMemo = Map<Allow | undefined, Map<CompiledModel, Map<string | LifecycleSnapshot, Map<string, boolean>>>>
export type Observables = Readonly<Record<string, boolean>>
const empty: Observables = Object.freeze({})

function selected(model: CompiledModel, snapshot: LifecycleSnapshot, member: string | undefined): [CompiledModel, LifecycleSnapshot] {
	if (member === undefined)
		return [model, snapshot]
	if (model.kind !== 'composition')
		throw new Error('Invalid compiled member selector.')
	const child = model.members.get(member)!
	return [child, child.kind === 'fsm' ? Object.freeze({ [child.id]: snapshot[member]! }) : snapshot[member] as LifecycleSnapshot]
}

function sameState(a: string | LifecycleSnapshot, b: string | LifecycleSnapshot, budget: EngineBudget): boolean {
	if (typeof a === 'string' || typeof b === 'string') {
		budget.consume()
		return a === b
	}
	return snapshotKey(a, budget) === snapshotKey(b, budget)
}

/** 沒有過濾時每個可用的事件都算；有過濾時照過濾，每問一次算一個工作量（和探索邊時一樣）。 */
function allowed(allow: Context['allow'], snapshot: LifecycleSnapshot, event: string, budget: EngineBudget): boolean {
	if (!allow)
		return true
	budget.consume()
	return allow(snapshot, event)
}

/** 快照 atom 在 when 裡看來源，在 transition assertion 裡看目標。 */
export function testPredicate(model: CompiledModel, p: TransitionPredicate, ctx: Context, budget: EngineBudget, depth = 0, memo: PredicateMemo = new Map()): boolean {
	budget.checkDepth(depth)
	budget.consume()
	const child = (p: TransitionPredicate) => testPredicate(model, p, ctx, budget, depth + 1, memo)
	const negated = (p: TransitionPredicate) => !testPredicate(model, p, ctx.opposite ? { ...ctx, allow: ctx.opposite, opposite: ctx.allow } : ctx, budget, depth + 1, memo)
	switch (p.kind) {
		case 'not': return negated(p.of)
		case 'all': return p.of.every(child)
		case 'any': return p.of.some(child)
		case 'implies': return negated(p.if) || child(p.then)
		case 'signal': {
			let count = 0
			for (const signal of ctx.edge!.signals) {
				budget.consume()
				if (signal === p.signal)
					count++
			}
			return p.count === undefined ? count > 0 : count === p.count
		}
		case 'unchanged': {
			const { source, target } = ctx.edge!.transition
			return sameState(p.member === undefined ? source : source[p.member]!, p.member === undefined ? target : target[p.member]!, budget)
		}
		default: {
			const [observed, snapshot] = selected(model, ctx.snapshot, p.member)
			switch (p.kind) {
				case 'observable': {
					let byModel = memo.get(ctx.allow)
					if (!byModel) {
						byModel = new Map()
						memo.set(ctx.allow, byModel)
					}
					let bySnapshot = byModel.get(observed)
					if (!bySnapshot) {
						bySnapshot = new Map()
						byModel.set(observed, bySnapshot)
					}
					const key = observed.kind === 'fsm' ? snapshot[observed.id]! : snapshot
					let values = bySnapshot.get(key)
					if (!values) {
						values = new Map()
						bySnapshot.set(key, values)
					}
					const known = values.get(p.name)
					if (known !== undefined)
						return known
					// 根的 observable 照樣看過濾；member 的 observable 在 member 自己的模型上，過濾不適用。
					const value = testPredicate(observed, observed.observables![p.name]!, observed === model && ctx.allow ? { snapshot, allow: ctx.allow, opposite: ctx.opposite } : { snapshot }, budget, depth + 1, memo)
					values.set(p.name, value)
					return value
				}
				case 'state': return snapshot[observed.id] === p.is
				case 'final': return isFinalSnapshot(observed, snapshot, budget)
				case 'enabled': {
					if (!enabledEvents(observed, snapshot, budget)
						.includes(p.event)) {
						return false
					}
					return allowed(observed === model ? ctx.allow : undefined, snapshot, p.event, budget)
				}
				case 'deadEnd': {
					if (isFinalSnapshot(observed, snapshot, budget))
						return false
					const allow = observed === model ? ctx.opposite ?? ctx.allow : undefined
					return enabledEvents(observed, snapshot, budget)
						.every(event => !allowed(allow, snapshot, event, budget))
				}
			}
		}
	}
}

export function readObservables(model: CompiledModel, snapshot: LifecycleSnapshot, budget: EngineBudget): Observables {
	if (!model.observables)
		return empty
	const memo: PredicateMemo = new Map()
	const result: [string, boolean][] = []
	for (const key of Object.keys(model.observables)
		.sort()) {
		budget.consume()
		result.push([key, testPredicate(model, model.observables[key]!, { snapshot }, budget, 0, memo)])
	}
	return Object.freeze(Object.fromEntries(result))
}

export function predicateDependencies(model: CompiledModel, predicates: readonly TransitionPredicate[], budget: EngineBudget) {
	const members = new Set<string>()
	const events = new Set<string>()
	let all = false
	function visit(p: TransitionPredicate, depth: number) {
		budget.checkDepth(depth)
		budget.consume()
		switch (p.kind) {
			case 'all':
			case 'any':
				p.of.forEach(child => visit(child, depth + 1))
				return
			case 'not':
				visit(p.of, depth + 1)
				return
			case 'implies':
				visit(p.if, depth + 1)
				visit(p.then, depth + 1)
				return
			case 'signal':
				return
		}
		if (p.member !== undefined)
			members.add(p.member)
		else if (p.kind === 'observable')
			visit(model.observables![p.name]!, depth + 1)
		else if (p.kind === 'enabled')
			events.add(p.event)
		else if (p.kind === 'deadEnd')
			all = true
	}
	for (const p of predicates)
		visit(p, 0)
	return { members, events, all }
}
