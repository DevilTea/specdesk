import { isRecord } from '../../domain/validation'
import { columnSourceKind, columnSourceTarget, type StoredColumnSource } from './decision-table'
import { definedByOf } from './defined-by'
import { definitionGraph } from './definition-graph'
import { closureOf, type Closure } from './expression-compile'
import type { ExpressionReference } from './expression-format'
import { worldOutputs, type ExpressionWorld } from './expression-world'

/** 決策表的輸出（D468）沿依賴讀到什麼：證明的前提（`operation-conclusions.ts`）和例子列（`examples-check.ts`，D531）共用。 */

/**
 * 讀到的名詞裡由決策表輸出算出的（`definedBy: { output }`，D468；名詞 → 輸出）：編譯時不能代換，留在閉包的名詞裡（`definition-graph.ts`），它的值就是那個輸出。
 * 只當型別的名詞不算。讀到的名詞的 `definedBy` 解析不到（目標、型別不對或在循環上，validate 另外報）時，它的值算不出來，`problem` 是原因。
 */
export function computedNouns(world: ExpressionWorld, closure: Closure): Readonly<{ outputs: ReadonlyMap<string, string>; problem?: string }> {
	const graph = definitionGraph(world)
	const outputs = new Map<string, string>()
	let problem: string | undefined
	for (const noun of [...closure.nouns].sort()) {
		if (closure.typeOnly.has(noun) || definedByOf(world.noun(noun)?.data) === undefined) continue
		const computed = graph.computed(noun)
		if (computed?.kind === 'output') outputs.set(noun, computed.target)
		else if (!computed) problem ??= `the definition of the noun ${world.keyOf(noun) ?? noun} does not resolve (validate reports it)`
	}
	return { outputs, ...(problem === undefined ? {} : { problem }) }
}

/** 輸出的顯示名稱（`表.輸出`）。 */
export function outputName(world: ExpressionWorld, outputId: string): string {
	const output = worldOutputs(world).get(outputId)
	return output ? `${output.table.key}.${output.key}` : outputId
}

/**
 * 決策表輸出讀的名詞、Lifecycle 和輸出（含給的這些；遞移：表讀的名詞、定義讀的名詞和狀態、表讀另一張表的輸出、由輸出算出的名詞）。表的欄、名詞的定義讀不出來時回傳原因。操作欄不算
 * （受測的操作不是名詞值）。
 */
export function outputReads(world: ExpressionWorld, outputIds: Iterable<string>): Readonly<{ nouns: ReadonlySet<string>; lifecycles: ReadonlySet<string>; outputs: ReadonlySet<string> }> | Readonly<{ reason: string }> {
	const nouns = new Set<string>()
	const lifecycleIds = new Set<string>()
	const seen = new Set<string>()
	const queue = [...outputIds]
	while (queue.length > 0) {
		const id = queue.pop()!
		if (seen.has(id)) continue
		seen.add(id)
		const inputs = worldOutputs(world).get(id)?.table.table.inputs
		if (!Array.isArray(inputs)) return { reason: `the decision table of ${outputName(world, id)} does not resolve` }
		const sources: { kind: string; target: string }[] = []
		for (const column of inputs) {
			const source = isRecord(column) && isRecord(column.source) ? column.source as StoredColumnSource : undefined
			if (!source) return { reason: `a column of the decision table of ${outputName(world, id)} cannot be read` }
			const kind = columnSourceKind(source)
			const target = columnSourceTarget(source)
			if (kind === 'lifecycle') lifecycleIds.add(target)
			else if (kind !== 'operation') sources.push({ kind, target })
		}
		const closure = closureOf(world, [], columnReferences(sources, id))
		// 由定義算出的名詞的值照定義（D468），看定義讀什麼，不看它自己在不在 `changes` 裡。
		for (const noun of closure.nouns) if (!closure.typeOnly.has(noun) && definedByOf(world.noun(noun)?.data) === undefined) nouns.add(noun)
		for (const output of closure.outputs) queue.push(output)
		const computed = computedNouns(world, closure)
		if (computed.problem !== undefined) return { reason: computed.problem }
		for (const output of computed.outputs.values()) queue.push(output)
		for (const variable of closure.states.values()) lifecycleIds.add(variable.lifecycleId)
	}
	return { nouns, lifecycles: lifecycleIds, outputs: seen }
}

/** 一組引用讀到的決策表輸出（遞移，{@link outputReads}）；有名詞的定義算不出來、表的欄讀不出來時是原因。 */
export function outputsRead(world: ExpressionWorld, references: readonly ExpressionReference[]): ReturnType<typeof outputReads> {
	const closure = closureOf(world, [], references)
	const computed = computedNouns(world, closure)
	return computed.problem === undefined ? outputReads(world, [...closure.outputs, ...computed.outputs.values()]) : { reason: computed.problem }
}

/** 表的欄讀到的定義、名詞和輸出的引用（Lifecycle 欄的狀態不會求不出，不在裡面）。 */
export function columnReferences(sources: readonly Readonly<{ kind: string; target: string }>[], definition: string): readonly ExpressionReference[] {
	return sources.flatMap(({ kind, target }, at) => kind === 'noun' || kind === 'formula' || kind === 'predicate' || kind === 'output' ? [{ path: `/inputs/${at}`, kind, target, definition }] : [])
}
