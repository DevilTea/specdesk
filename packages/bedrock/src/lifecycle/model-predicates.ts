import type { TransitionPredicate } from './config'
import type { EngineBudget } from './model-budget'
import type { CompiledModel } from './model-compiler'
import type { LifecycleSnapshot, TransitionResult } from './model-engine'
import { enabledEvents, isFinalSnapshot, snapshotKey } from './model-engine'

interface Context { readonly snapshot: LifecycleSnapshot, readonly edge?: TransitionResult }
type PredicateMemo = Map<CompiledModel, Map<string | LifecycleSnapshot, Map<string, boolean>>>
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

/** 快照 atom 在 when 裡看來源，在 transition assertion 裡看目標。 */
export function testPredicate(model: CompiledModel, p: TransitionPredicate, ctx: Context, budget: EngineBudget, depth = 0, memo: PredicateMemo = new Map()): boolean {
	budget.checkDepth(depth)
	budget.consume()
	const child = (p: TransitionPredicate) => testPredicate(model, p, ctx, budget, depth + 1, memo)
	switch (p.kind) {
		case 'not': return !child(p.of)
		case 'all': return p.of.every(child)
		case 'any': return p.of.some(child)
		case 'implies': return !child(p.if) || child(p.then)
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
					let bySnapshot = memo.get(observed)
					if (!bySnapshot) {
						bySnapshot = new Map()
						memo.set(observed, bySnapshot)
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
					const value = testPredicate(observed, observed.observables![p.name]!, { snapshot }, budget, depth + 1, memo)
					values.set(p.name, value)
					return value
				}
				case 'state': return snapshot[observed.id] === p.is
				case 'final': return isFinalSnapshot(observed, snapshot, budget)
				case 'enabled': return enabledEvents(observed, snapshot, budget)
					.includes(p.event)
				case 'deadEnd': return !isFinalSnapshot(observed, snapshot, budget) && enabledEvents(observed, snapshot, budget).length === 0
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
