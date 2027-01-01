import { canonicalJsonBytes } from '../../domain/canonical-json'
import { isRecord } from '../../domain/validation'
import type { DerivedIndex, IndexedResource } from '../derived-index/index'
import { sha256Digest } from '../derived-index/snapshot'
import { anchorsOf, isOperationAnchor } from './anchors'
import { claimReferences } from './claim-format'
import { decisionTableReferences } from './decision-table'
import { exampleColumnKind, exampleColumnTarget, examplesOf } from './examples'
import { worldOutputs } from './examples-columns'
import { guardsOfLifecycle, invariantRowScope, operationLifecycles } from './examples-check'
import { eventPathOf } from './event-path'
import { effectResultSubjects } from './effect-results'
import { effectReferences } from './expression-format'
import { anchorAssumeDependencies, directDependencies, exampleRowDependencies, nounDependencies, propertyDependencies, tableDependencies } from './expression-impact'
import { indexExampleLifecycles, indexInvariantAnchors, indexWorld } from './index-contributors'
import { listSourceOrigin } from './noun-type'
import { operationTestDependencies, operationUnderTest } from './operation-under-test'
import { lifecycleTriggers } from './operation-lifecycle'
import { stateClaimsOf } from './state-claim'
import { relevantTo, type Relevant } from './state-model/relevant'

/**
 * 一個已知矛盾牽涉哪些節點（W-03h2；11 §7.4〔共識：D329〕：豁免的 Decision 綁定「每個牽涉節點」的 digest）。
 *
 * 〔共識：D410，owner 2026-12-14 選定〕牽涉的節點 = 回報矛盾的那個單位，加上它的檢查讀到的全部節點，和 Impact 的依賴圖同一個範圍
 * （21 §5，`expression-impact.ts`）：依賴圖上任何一個節點改了，這個單位的檢查結果都可能跟著變，所以它們的 digest 都要綁（研究文件
 * §3.6：「綁定的就是互相衝突的權威本身，值的變化一定伴隨 digest 的變化，不需要另外記值」，只有綁到整個依賴範圍時成立）。拿不準時
 * 寧可多綁（豁免比較容易失效），不少綁（值變了豁免還在）。
 *
 * - **例子列的預期欄**（位置是 `/examples/rows/<列 ID>/expect/<欄 ID>`：預期值和算出來的值不一致、結果超出範圍）：那一列、它的
 *   Scenario（欄、`eventPath`、`demonstrates` 是列共用的部分）和 `eventPath` 的 Lifecycle、那一欄指向的公式、Predicate 或決策表的依賴、
 *   列引用的範例資料。同一列的其他欄和其他決策表（D380：輸入給齊的表都會拿這一列來算）不在裡面：它們決定不了這一欄的結果。結果欄、after 欄（D464）是受測的操作、
 *   錨在它上面的 Rule 和它們的錨點的 Predicate、決策表和 `effect` 引用的值的依賴（after 欄另外加上那個名詞）。
 * - **例子列的其他位置**（落在不可能的組合、`eventPath` 上的 guard、invariant 錨點）：位置看不出是哪一張表或哪個錨點，所以是整列的依賴
 *   （{@link exampleRowDependencies}：名詞、公式、Predicate、決策表、Lifecycle）、列在範圍內的 invariant 錨點（持有錨點的 Rule、
 *   Lifecycle、Predicate）和列引用的範例資料。
 * - **Scenario 的其他位置**（`eventPath` 走不通）：Scenario 和 `eventPath` 的 Lifecycle。
 * - **Rule**（決策表的矛盾、公式超出範圍、性質和錨點的反例）：Rule、它的公式和 Predicate、決策表、性質和錨點（Lifecycle、Predicate、
 *   `assume`）的依賴。
 * - **錨在操作上的 invariant 的錨點**（位置是那個錨點，`effect` 之後不成立，D464 (2)、D495）：上一點，加上操作、錨在它上面的 Rule 和它們的依賴（同結果欄），和
 *   結果觸發、建立的 Lifecycle。同一條 Rule 其他位置的矛盾（決策表、公式）照上一點。
 * - **操作**（同一個結果的兩個 `effect` 不一致，D464 (2)、D495；操作後的值不合型別，D519）：操作、錨在它上面的 Rule 和它們的依賴，結果觸發、建立的 Lifecycle，和有 ref 指到它
 *   改的清單的名詞（操作和 Rule 都不一定寫到它們）。位置分不出是哪一種矛盾，照「拿不準時寧可多綁」都算。
 * - **狀態模型的主張**（位置是 `/expression/claims/<ID>`，17 §5.4）：Rule、主張讀到的，和走狀態時相關的全部（17 §6）：名詞、操作、Lifecycle，和錨在這些操作、Lifecycle 上的 Rule。走得到的
 *   不合型別報在操作上，位置看不出是哪一條主張找到的，所以操作另外加上每一條和它有關的主張的範圍；沒有主張時不變。
 * - **Lifecycle**（必要斷言失敗）：Lifecycle 自己，加上當它 guard 的每一張決策表的依賴（W-05，11 §7.4〔共識：D405〕：guard 抽象的結論讀這些
 *   表；矛盾是不是只在 guard 之下才有，位置看不出來，照「拿不準時寧可多綁」一律算進去）。
 * - **其他節點**：那個節點自己。
 *
 * 依賴沿公式、Predicate 和決策表遞移：定義算到持有它的 Rule（定義不是節點），決策表算到持有它的 Rule 和它引用的 Lifecycle。
 */

/** 牽涉的一個節點或例子列（`row` 是列 ID，`node` 是它的 Scenario）。 */
export type ContradictionUnit = Readonly<{ node: string; row?: string }>

const ROW_ID_POSITION = /^\/examples\/rows\/([^/]+)(?:\/expect\/([^/]+)$|\/|$)/u
/** 錨點的位置：順序，或不隨順序改變的寫法（錨點內容的 digest，`decision-binding.ts` 的 `stableFindingPath`）。 */
const ANCHOR_POSITION = /^\/anchors\/([^/]+)(?:\/|$)/u

/** 一條狀態模型的主張，或它裡面的位置。 */
const CLAIM_POSITION = /^\/expression\/claims\/([^/]+)/u

export type ContradictionScope = Readonly<{
	/**
	 * 位置在 `node` 的 `path` 上的已知矛盾牽涉的節點，依節點、列排序，不重複。`path` 是不隨列順序改變的寫法（列 ID，
	 * `decision-binding.ts` 的 `stableFindingPath`）。節點不在索引裡時是 undefined。
	 */
	of: (node: string, path: string) => readonly ContradictionUnit[] | undefined
}>

function compareCodeUnits(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0
}

/** 一份衍生索引的 {@link ContradictionScope}（純函式；每個單位只算一次）。 */
export function contradictionScope(index: DerivedIndex): ContradictionScope {
	const world = indexWorld(index)
	const anchors = indexInvariantAnchors(index)
	const lifecycles = indexExampleLifecycles(index)
	const resources = new Map<string, IndexedResource>()
	for (const resource of index.resources) if (!resources.has(resource.id)) resources.set(resource.id, resource)
	const cache = new Map<string, readonly ContradictionUnit[]>()

	/** 沿依賴圖展開：名詞、定義（算到它的 Rule）、決策表（算到它的 Rule 和 Lifecycle）或其他資源。 */
	const expand = (id: string, nodes: Set<string>, seen: Set<string>): void => {
		if (seen.has(id)) return
		seen.add(id)
		const definition = world.definition(id)
		if (definition) {
			nodes.add(definition.rule)
			for (const dependency of directDependencies(world, definition)) expand(dependency, nodes, seen)
			return
		}
		const table = world.decisionTable(id)
		if (table) {
			nodes.add(table.rule)
			for (const dependency of tableDependencies(world, table.table)) expand(dependency, nodes, seen)
			for (const reference of decisionTableReferences(table.table)) if (reference.kind === 'lifecycle') nodes.add(reference.target)
			return
		}
		if (world.noun(id)) {
			nodes.add(id)
			// 由定義算出的名詞（D468）和集合的 `of`：沿依賴圖往下（`expression-impact.ts` 的建模擴充的邊）。
			for (const dependency of nounDependencies(world, id)) expand(dependency, nodes, seen)
			return
		}
		if (resources.has(id)) nodes.add(id)
	}

	const ruleNodes = (ruleId: string, nodes: Set<string>, seen: Set<string>): void => {
		nodes.add(ruleId)
		for (const definition of world.definitionsOf(ruleId)) expand(definition.id, nodes, seen)
		const table = world.decisionTableOf(ruleId)
		if (table) expand(table.id, nodes, seen)
		for (const property of world.propertiesOf(ruleId)) for (const dependency of propertyDependencies(world, property)) expand(dependency, nodes, seen)
		for (const anchor of anchors.ofRule(ruleId)) {
			nodes.add(anchor.lifecycleId)
			expand(anchor.predicate, nodes, seen)
			for (const dependency of anchorAssumeDependencies(world, anchor)) expand(dependency, nodes, seen)
		}
	}

	/** 受測的操作（D464）：操作本身、錨在它上面的 Rule 和它們的錨點的 Predicate、決策表、`effect` 引用的值。 */
	const operationNodes = (operation: string, nodes: Set<string>, seen: Set<string>): void => {
		nodes.add(operation)
		const dependencies = operationTestDependencies(world, operation)
		for (const rule of dependencies.rules) nodes.add(rule)
		for (const id of [...dependencies.predicates, ...dependencies.tables]) expand(id, nodes, seen)
		for (const effect of dependencies.effects) for (const reference of effectReferences(effect)) expand(reference.kind === 'output' ? worldOutputs(world).get(reference.target)?.table.id ?? reference.target : reference.list ?? (reference.items ? listSourceOrigin(reference.items) : reference.target), nodes, seen)
	}

	/**
	 * 結論衝突的比對（D464 (2)、D495，`operation-conclusions.ts`）讀的範圍：受測的操作的依賴，加上結果觸發、建立的 Lifecycle（`whenUnavailable` 換成的結果的區域
	 * 讀它們的可達快照）。
	 */
	const conclusionNodes = (operation: string, nodes: Set<string>, seen: Set<string>): void => {
		operationNodes(operation, nodes, seen)
		for (const outcome of world.operation(operation)?.outcomes ?? []) {
			for (const event of outcome.events ?? []) if (resources.has(event.lifecycleId)) nodes.add(event.lifecycleId)
			if (outcome.creates !== undefined && resources.has(outcome.creates)) nodes.add(outcome.creates)
		}
	}

	const stateClaims = world.rules().flatMap(rule => stateClaimsOf(world, rule).map(claim => ({ rule: rule.id, claim })))
	/** 一條狀態模型的主張走狀態時讀得到的全部。 */
	const stateClaimNodes = ({ rule, claim }: (typeof stateClaims)[number], relevant: Relevant, nodes: Set<string>, seen: Set<string>): void => {
		nodes.add(rule)
		for (const { target } of claimReferences(claim)) expand(target, nodes, seen)
		for (const id of [...relevant.nouns.keys(), ...relevant.unplaced, ...relevant.subjects.keys(), ...relevant.lifecycles.keys()]) expand(id, nodes, seen)
		for (const id of relevant.operations.keys()) conclusionNodes(id, nodes, seen)
		for (const holder of world.rules()) {
			if (!world.ruleDeleted(holder.id) && anchorsOf(holder.data).some(anchor => isOperationAnchor(anchor) ? relevant.operations.has(anchor.operationId) : anchor.lifecycleId !== undefined && relevant.lifecycles.has(anchor.lifecycleId))) ruleNodes(holder.id, nodes, seen)
		}
	}

	/** Rule 上這個位置的錨點在 `anchors` 裡的順序（位置不是錨點、或找不到時是 undefined）。 */
	const anchorAt = (resource: IndexedResource, path: string): number | undefined => {
		const position = ANCHOR_POSITION.exec(path)?.[1]
		if (position === undefined) return undefined
		const anchors = Array.isArray(resource.data.anchors) ? resource.data.anchors : []
		if (/^\d+$/u.test(position)) return Number(position) < anchors.length ? Number(position) : undefined
		const found = anchors.findIndex(anchor => isRecord(anchor) && sha256Digest(canonicalJsonBytes(anchor)) === position)
		return found < 0 ? undefined : found
	}

	const compute = (resource: IndexedResource, rowId: string | undefined, columnId: string | undefined, anchorIndex: number | undefined, claimId: string | undefined): readonly ContradictionUnit[] => {
		const nodes = new Set<string>([resource.id])
		const seen = new Set<string>()
		let row: ContradictionUnit | undefined
		if (resource.kind === 'rule') {
			ruleNodes(resource.id, nodes, seen)
			// 錨在操作上的 invariant 在 `effect` 之後的反例（`anchor.effect_breaks_invariant`，位置是那個錨點）：讀錨在同一個操作上的 Rule 和它們的依賴。
			const anchor = anchorIndex === undefined ? undefined : anchorsOf(resource.data)[anchorIndex]
			if (anchor && isOperationAnchor(anchor) && anchor.kind === 'invariant' && world.operation(anchor.operationId)) conclusionNodes(anchor.operationId, nodes, seen)
			for (const item of stateClaims) if (item.rule === resource.id && item.claim.id === claimId) stateClaimNodes(item, relevantTo(world, item.claim), nodes, seen)
		}
		// `effect` 的矛盾（`effect.conflict`、`effect.result_out_of_range`、`effect.ref_target_missing`）和挑不到的（`operation.choice_impossible`）：操作和錨在它上面的 Rule 的依賴，和檢查讀到的名詞。
		else if (resource.kind === 'operation') {
			conclusionNodes(resource.id, nodes, seen)
			for (const { noun } of effectResultSubjects(world, resource.id)) expand(noun, nodes, seen)
			for (const item of stateClaims) {
				const relevant = relevantTo(world, item.claim)
				if (relevant.operations.has(resource.id)) stateClaimNodes(item, relevant, nodes, seen)
			}
		}
		else if (resource.kind === 'lifecycle') {
			for (const guard of guardsOfLifecycle(resource.id, world)) expand(guard.table.id, nodes, seen)
			// 由操作推出的 guard（D463 (4)）：觸發這份 Lifecycle 的事件的操作和錨在上面的 Rule。
			for (const operation of new Set([...lifecycleTriggers(world, resource.id).values()].flat().map(item => item.operation))) operationNodes(operation, nodes, seen)
		}
		else if (resource.kind === 'scenario') {
			const eventPath = eventPathOf(resource.data)
			if (eventPath) nodes.add(eventPath.lifecycleId)
			const operation = operationUnderTest(resource.data, id => world.operation(id)).id
			const examples = rowId === undefined ? undefined : examplesOf(resource.data)
			const stored = examples?.rows.find(item => item.id === rowId)
			if (examples && stored) {
				row = { node: resource.id, row: stored.id }
				const column = columnId === undefined ? undefined : examples.expects.find(item => item.id === columnId)
				const kind = column ? exampleColumnKind(column.source) : undefined
				if (column && (kind === 'outcome' || kind === 'after')) {
					// 結果欄、after 欄（D464）：受測的操作和錨在它上面的 Rule 的依賴。
					if (operation !== undefined) operationNodes(operation, nodes, seen)
					if (kind === 'after') expand(exampleColumnTarget(column.source), nodes, seen)
				}
				else if (column) {
					// 預期欄：只有這一欄指向的定義或決策表（輸出欄算到持有那個輸出的表）。
					const target = exampleColumnTarget(column.source)
					expand(kind === 'output' ? worldOutputs(world).get(target)?.table.id ?? target : target, nodes, seen)
				}
				else {
					for (const dependency of exampleRowDependencies(examples, [world], eventPath, operation)) expand(dependency, nodes, seen)
					if (operation !== undefined) operationNodes(operation, nodes, seen)
					for (const entry of invariantRowScope(resource.data, lifecycles, anchors, operationLifecycles([world], operation))(stored)) {
						nodes.add(entry.anchor.rule)
						nodes.add(entry.anchor.lifecycleId)
						expand(entry.anchor.predicate, nodes, seen)
					}
				}
				for (const value of Object.values(stored.values)) if (isRecord(value) && typeof value.fixture === 'string' && resources.has(value.fixture)) nodes.add(value.fixture)
			}
		}
		const units: ContradictionUnit[] = [...nodes].sort(compareCodeUnits).map(node => ({ node }))
		if (row) units.splice(units.findIndex(unit => unit.node === row.node) + 1, 0, row)
		return units
	}

	return {
		of: (node, path) => {
			const resource = resources.get(node)
			if (!resource) return undefined
			const position = resource.kind === 'scenario' ? ROW_ID_POSITION.exec(path) : null
			const rowId = position?.[1]
			const columnId = position?.[2]
			const anchorIndex = resource.kind === 'rule' ? anchorAt(resource, path) : undefined
			const claimId = resource.kind === 'rule' ? CLAIM_POSITION.exec(path)?.[1] : undefined
			const key = `${node}\u0000${rowId ?? ''}\u0000${columnId ?? ''}\u0000${anchorIndex ?? ''}\u0000${claimId ?? ''}`
			let units = cache.get(key)
			if (!units) {
				units = compute(resource, rowId, columnId, anchorIndex, claimId)
				cache.set(key, units)
			}
			return units
		},
	}
}
