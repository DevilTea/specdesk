// 數值比較的切換點（邊界值）：對一個 `eq`、`neq`、`gt`、`gte`、`lt`、`lte`，找一組合法輸入，讓直接求它所在的公式（或 Predicate）
// 求得出值、求值時算到這個比較，而且兩邊的差（左邊減右邊）剛好是 `step × 10^-scale`。`scale` 是 `getExpressionComparisons`
// 列的那個：兩邊靜態 scale 較細的一個，`10^-scale` 是差的最小間距。
//
// 作法和 `if` 分支走不走得到相同（branches.ts）：先抽樣，用求值器記下算到的比較和兩邊的值；沒碰到的再問證明層，把「走到
// 這個比較，而且差是這個值」寫成同一份定義裡多出來的一個 Predicate，證明它永遠不成立就是沒有這樣的輸入；證明層找到的輸入
// 用求值器確認才回報。回報的輸入縮到局部最小。
import type { SourcePath } from '../core/types'
import type { ExpressionBranchOptions, Route } from './branches'
import type { CompiledExpression, ValidatedExpressionDefinition } from './definition'
import type { StepBudget } from './pattern'
import type { ExpressionProofIncompleteReason, ExpressionProofMethod } from './proof'
import type { Core } from './record-map'
import type { ExpressionSamplingOptions } from './sampling'
import type { ExpressionDiagnostic, ExpressionInputs, ExpressionLiteral, ExpressionNode, ExpressionPredicate } from './types'
import { canonicalDecimal } from '../core/lattice'
import { exact, format, subtract } from './arithmetic'
import { candidateInputs, reachGoal, routesIn } from './branches'
import { diagnostic, getCompiled } from './definition'
import { evaluateExpression } from './evaluation'
import { spend } from './pattern'
import { readProofLimits, solveGoal } from './proof'
import { coreOf } from './record-map'
import { inputStream, MAX_SAMPLE_STEPS, shrinkInputs } from './sampling'
import { formatDuration } from './time'

/** 一個切換點：`path` 是公式或 Predicate 裡一個數值比較的位置，`step` 是兩邊的差除以 `10^-scale`。 */
export interface ExpressionBoundaryPoint {
	path: SourcePath
	step: -1 | 0 | 1
}

/** 抽樣的種子、樣本數、另外給的門檻和縮小的步數（意思和抽樣檢查的相同），以及證明的預算。 */
export type ExpressionBoundaryOptions = ExpressionBranchOptions & Pick<ExpressionSamplingOptions, 'shrinkSteps'>

/**
 * 一個切換點的結果：
 * - `found`：`inputs` 是落在切換點上的一組輸入（比較所在的公式或 Predicate 用到的名詞），縮到局部最小時 `minimal` 是 true；
 *   `found` 是抽樣找到的還是證明層找到的。
 * - `unreachable`：證明沒有輸入落在這個切換點上，`method` 是證明的方法。
 * - `unknown`：抽樣沒碰到，也證不出沒有；`reason` 和 `diagnostics` 是證明沒有完成的原因。
 */
export type ExpressionBoundaryInputs
	= | { status: 'found', found: 'sample' | 'proof', inputs: ExpressionInputs, minimal: boolean }
		| { status: 'unreachable', method: ExpressionProofMethod }
		| { status: 'unknown', reason: Exclude<ExpressionProofIncompleteReason, 'invalid'>, diagnostics: readonly ExpressionDiagnostic[] }

/** `points` 的順序和要求的相同。 */
export type ExpressionBoundaryInputsResult
	= | { success: true, points: readonly ExpressionBoundaryInputs[] }
		| { success: false, diagnostics: readonly ExpressionDiagnostic[] }

interface Wanted {
	readonly index: number
	readonly path: SourcePath
	readonly key: string
	readonly step: -1 | 0 | 1
	/** 差要等於的值。 */
	readonly difference: string
}

/** `step × 10^-scale` 的十進位字串。 */
function differenceOf(step: -1 | 0 | 1, scale: number): string {
	if (step === 0)
		return '0'
	return `${step < 0 ? '-' : ''}${scale === 0 ? '1' : `0.${'0'.repeat(scale - 1)}1`}`
}

/** 一個比較在分析的定義裡的一份：位置和走到那裡要成立的條件。 */
interface Copy { readonly path: SourcePath, readonly route: Route }

/**
 * 比較所在的公式或 Predicate 裡，走到每個比較要成立的條件，key 是作者寫的 path 的 JSON。用到 `record` 的定義展開之後，同一個比較可能有好幾份；條件完全相同的只留一份。
 */
function copiesOf(core: Core, kind: 'formulas' | 'predicates', owner: string): Map<string, Copy[]> {
	const { definition } = core.compiled
	const copies = new Map<string, Copy[]>()
	const visit = { comparison: (path: SourcePath, route: Route): void => {
		const origin = core.origin(path)
		if (!origin)
			return
		const key = JSON.stringify(origin)
		const known = copies.get(key) ?? []
		copies.set(key, known)
		if (!known.some(item => JSON.stringify([item.route, nodeAt(core.compiled, item.path)]) === JSON.stringify([route, nodeAt(core.compiled, path)])))
			known.push({ path, route })
	} }
	for (const name of core.parts(kind, owner)) {
		if (kind === 'formulas')
			routesIn(definition.formulas![name]!.expression as ExpressionNode, ['formulas', name, 'expression'], false, visit)
		else
			routesIn(definition.predicates![name]!.predicate as ExpressionPredicate, ['predicates', name, 'predicate'], true, visit)
	}
	return copies
}

function nodeAt(compiled: CompiledExpression, path: SourcePath): unknown {
	return path.reduce<unknown>((value, segment) => (value as Record<string | number, unknown>)[segment], compiled.definition)
}

/**
 * 每個切換點各找一組落在上面的輸入（見檔頭）。`points` 的 `path` 要是公式或 Predicate 裡的數值比較（`getExpressionComparisons`
 * 列的、`operand` 是 `number` 的位置；性質裡的不算），不是的話整個要求不成立。同一份定義、要求和設定，結果一定相同。
 */
export function findExpressionBoundaryInputs(handle: ValidatedExpressionDefinition, points: readonly ExpressionBoundaryPoint[], options: ExpressionBoundaryOptions = {}): ExpressionBoundaryInputsResult {
	const { limits: proofLimits, ...sampling } = options
	const limits = readProofLimits(proofLimits)
	const compiled = getCompiled(handle)
	if (!compiled)
		return { success: false, diagnostics: [diagnostic('DEFINITION_NOT_VALIDATED', [], 'Finding boundary inputs requires a validated definition')] }
	const core = coreOf(handle, compiled)
	const sites = new Map(compiled.comparisons.map(site => [JSON.stringify(site.path), site]))
	const owners = new Map<string, { kind: 'formulas' | 'predicates', owner: string, wanted: Wanted[] }>()
	for (const [index, point] of points.entries()) {
		const key = JSON.stringify(point?.path)
		const site = sites.get(key)
		if (!site || site.operand !== 'number' || ![-1, 0, 1].includes(point.step))
			return { success: false, diagnostics: [diagnostic('QUERY_INVALID', [], `Point ${index} is not a step of -1, 0 or 1 on a numeric comparison of a formula or predicate`)] }
		// 列得出來的比較只在公式和 Predicate 裡（性質裡的不列），path 的前兩段就是所在的定義。
		const [kind, owner] = site.path as ['formulas' | 'predicates', string]
		const entry = owners.get(`${kind}:${owner}`) ?? { kind, owner, wanted: [] }
		owners.set(`${kind}:${owner}`, entry)
		entry.wanted.push({ index, path: site.path, key, step: point.step, difference: differenceOf(point.step, site.scale!) })
	}
	const results: ExpressionBoundaryInputs[] = []
	for (const { kind, owner, wanted } of owners.values()) {
		const whole = core.whole(kind, owner)
		const target = { kind: 'defined' as const, ...(kind === 'formulas' ? { formula: whole } : { predicate: whole }) }
		const asked = new Set(wanted.map(item => item.key))
		/** 這組輸入求得出值時，要找的比較裡算到的每一個和兩邊的差（`<path>\n<差>`，差是正規的十進位字串）；求不出值時是空的。 */
		const landed = (inputs: ExpressionInputs): Set<string> => {
			const result = evaluateExpression(core.handle, inputs, { formulas: kind === 'formulas' ? [whole] : [], predicates: kind === 'predicates' ? [whole] : [], comparisons: true })
			if (!result.success || result[kind][whole]!.status !== 'value')
				return new Set()
			const found = new Set<string>()
			for (const record of result.comparisons!) {
				// 同一個定義裡別的比較可能不是數值（列舉的兩邊也是字串），只看要找的。
				const key = JSON.stringify(core.origin(record.path) ?? null)
				if (!asked.has(key))
					continue
				const difference = subtract(exact(record.left as string), exact(record.right as string))
				found.add(`${key}\n${canonicalDecimal(format(difference, difference.scale))}`)
			}
			return found
		}
		const mark = (item: Wanted): string => `${item.key}\n${item.difference}`
		// 同一個公式或 Predicate 的切換點共用：抽樣一份，縮小一份。
		const [sampled, shrunk]: [StepBudget, StepBudget] = [{ left: MAX_SAMPLE_STEPS }, { left: MAX_SAMPLE_STEPS }]
		const report = (item: Wanted, found: 'sample' | 'proof', inputs: ExpressionInputs): void => {
			const least = shrinkInputs(core.compiled, target, inputs, candidate => landed(candidate)
				.has(mark(item)), sampling, shrunk)
			results[item.index] = { status: 'found', found, ...least, inputs: core.inputs(least.inputs) }
		}
		const open = new Map(wanted.map(item => [mark(item), [] as Wanted[]]))
		for (const item of wanted)
			open.get(mark(item))!.push(item)
		const stream = inputStream(core.compiled, target, sampling)
		for (let count = 0; count < stream.samples && open.size > 0; count++) {
			const inputs = stream.next()
			const hits = spend(sampled, () => landed(inputs))
			// 比對樣式的步數用完時不再抽樣，其餘的問證明層。
			if (!hits)
				break
			for (const hit of hits) {
				for (const item of open.get(hit) ?? [])
					report(item, 'sample', inputs)
				open.delete(hit)
			}
		}
		if (open.size === 0)
			continue
		const copies = copiesOf(core, kind, owner)
		for (const items of open.values()) {
			const [first] = items as [Wanted, ...Wanted[]]
			const { currency, unit } = compiled.dimensions.get(first.key)!
			// 時間的比較（duration 和 duration、instant 和 instant）相減是 duration，差寫成 ISO 8601 的期間。
			const value: ExpressionLiteral = sites.get(first.key)!.time
				? { type: 'duration', value: formatDuration(first.difference) }
				: {
						...(currency !== undefined ? { type: 'money', currency } : { type: first.difference.includes('.') ? 'decimal' : 'integer' }),
						value: first.difference,
						...(unit === undefined ? {} : { unit }),
					} as ExpressionLiteral
			// 有一份落在切換點上就是找到，每一份都證明沒有才是沒有。
			let method: ExpressionProofMethod = 'interval'
			let open: ExpressionBoundaryInputs | undefined
			let landing: ExpressionInputs | undefined
			for (const copy of copies.get(first.key) ?? []) {
				const comparison = nodeAt(core.compiled, copy.path) as { args: readonly [ExpressionNode, ExpressionNode] }
				const taken: ExpressionPredicate = { op: 'eq', args: [{ op: 'sub', args: comparison.args }, { literal: value }] }
				const solved = solveGoal(reachGoal(core.compiled, kind, whole, copy.path, copy.route, taken), limits)
				if (solved.status === 'proved') {
					if (solved.method === 'linear')
						method = 'linear'
					continue
				}
				if (solved.status === 'incomplete') {
					open ??= { status: 'unknown', reason: solved.reason as Exclude<ExpressionProofIncompleteReason, 'invalid'>, diagnostics: core.diagnostics(solved.diagnostics) }
					continue
				}
				const inputs = candidateInputs(core.compiled, target, solved.inputs)
				if (landed(inputs)
					.has(mark(first))) {
					landing = inputs
					break
				}
				open ??= { status: 'unknown', reason: 'unconfirmed', diagnostics: [diagnostic('PROOF_LIMIT', first.path, 'A candidate input for the boundary could not be confirmed by evaluation', 'incomplete')] }
			}
			for (const item of items) {
				if (landing)
					report(item, 'proof', landing)
				else
					results[item.index] = open ?? { status: 'unreachable', method }
			}
		}
	}
	return { success: true, points: results }
}
