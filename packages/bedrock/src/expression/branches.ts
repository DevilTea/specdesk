// `if` 分支走不走得到（W-03b3、D347 第 1 點 (b)、D360）：對每個公式和 Predicate 裡的每個 `if`，兩個分支各回答一次。
// 「走得到」的意思是：有一組合法輸入，直接求這個公式（或 Predicate）求得出值，而且求值時走過這個分支。
//
// 先抽樣（用求值器記下走過的分支）；沒走到的分支再問證明層。問法是把「走到這個分支」寫成同一份定義裡多出來的一個
// Predicate：從運算式的根到這個 `if` 一路上要成立的條件（外層 `if` 選了這一支、`all` 和 `any` 還沒短路、`in` 還沒比中），
// 加上這個 `if` 自己的條件成立（`then`）或不成立（`else`）。`if` 在 `sum` 裡時，是「有一筆明細通過篩選，而且在那一筆上
// 走到」。證明這個 Predicate 永遠不成立就是走不到；找到的輸入用求值器確認真的走到才回報。
import type { SourcePath } from '../core/types'
import type { CompiledExpression, ValidatedExpressionDefinition } from './definition'
import type { StepBudget } from './pattern'
import type { ClaimTarget, ExpressionProofIncompleteReason, ExpressionProofLimits, ExpressionProofMethod, Goal } from './proof'
import type { Core } from './record-map'
import type { ExpressionSamplingOptions } from './sampling'
import type { ExpressionDefinition, ExpressionDiagnostic, ExpressionInputs, ExpressionListSource, ExpressionNode, ExpressionPredicate, ExpressionPredicateDefinition, ExpressionWithinItem } from './types'
import { compileExpression, diagnostic, getCompiled } from './definition'
import { evaluateExpression } from './evaluation'
import { spend } from './pattern'
import { claimNouns, completed, readProofLimits, solveGoal } from './proof'
import { coreOf } from './record-map'
import { inputStream, MAX_SAMPLE_STEPS } from './sampling'

/** 抽樣的種子、樣本數和另外給的門檻（意思和抽樣檢查的相同），以及證明的預算。 */
export type ExpressionBranchOptions = Pick<ExpressionSamplingOptions, 'seed' | 'samples' | 'thresholds'> & { limits?: Partial<ExpressionProofLimits> }

/**
 * 一個 `if` 的一個分支：`path` 是那個 `if` 的位置。
 * - `reached`：`inputs` 是走得到的一組輸入（這個公式或 Predicate 用到的名詞）；`found` 是抽樣找到的還是證明層找到的。
 * - `unreachable`：證明沒有輸入走得到，`method` 是證明的方法。
 * - `unknown`：抽樣沒走到，也證不出走不到；`reason` 和 `diagnostics` 是證明沒有完成的原因。
 */
export type ExpressionBranch
	= | { path: SourcePath, branch: 'then' | 'else', status: 'reached', found: 'sample' | 'proof', inputs: ExpressionInputs }
		| { path: SourcePath, branch: 'then' | 'else', status: 'unreachable', method: ExpressionProofMethod }
		| { path: SourcePath, branch: 'then' | 'else', status: 'unknown', reason: Exclude<ExpressionProofIncompleteReason, 'invalid'>, diagnostics: readonly ExpressionDiagnostic[] }

export type ExpressionBranchesResult
	= | { success: true, branches: readonly ExpressionBranch[] }
		| { success: false, diagnostics: readonly ExpressionDiagnostic[] }

/**
 * 內部用：走到一個位置要成立的條件：`outer` 是逐筆求值（`sum`、`count`、`forall`、`exists`、`unionOver`、`intersectOver`、`collect`）外面的；`items` 是外到內
 * 每一層逐筆求值的 list、代號，和在那一筆上要成立的（可以讀那一筆和更外面的）。
 */
export interface Route {
	readonly outer: readonly ExpressionPredicate[]
	readonly items: readonly RouteItem[]
}
interface RouteItem { readonly list: ExpressionListSource, readonly as?: string, readonly within?: ExpressionWithinItem, readonly at?: string, readonly conditions: readonly ExpressionPredicate[] }

export interface Site {
	readonly path: SourcePath
	readonly condition: ExpressionPredicate
	readonly route: Route
}

function not(predicate: ExpressionPredicate): ExpressionPredicate {
	return { op: 'not', args: [predicate] }
}

function along(route: Route, conditions: readonly ExpressionPredicate[]): Route {
	const last = route.items.at(-1)
	return last === undefined ? { ...route, outer: [...route.outer, ...conditions] } : { ...route, items: [...route.items.slice(0, -1), { ...last, conditions: [...last.conditions, ...conditions] }] }
}

/** 走進逐筆的運算的一筆；`conditions` 是那一筆上要先成立的。 */
function into(route: Route, { list, as, within, at }: { readonly list: ExpressionListSource, readonly as?: string, readonly within?: ExpressionWithinItem, readonly at?: string }, conditions: readonly ExpressionPredicate[] = []): Route {
	return { ...route, items: [...route.items, { list, ...(as === undefined ? {} : { as }), ...(within ? { within } : {}), ...(at === undefined ? {} : { at }), conditions }] }
}

/**
 * 內部用：走過一個運算式，照文件的順序對每個 `if`（`branch`）和每個 `eq`、`neq`、`gt`、`gte`、`lt`、`lte`（`comparison`）各呼叫一次，
 * 帶著走到那裡要成立的條件。比較的切換點（boundaries.ts）也用它。
 */
export function routesIn(root: ExpressionNode | ExpressionPredicate, base: SourcePath, isPredicate: boolean, visit: { branch?: (site: Site) => void, comparison?: (path: SourcePath, route: Route) => void }): void {
	function node(value: ExpressionNode, path: SourcePath, route: Route): void {
		if ('record' in value) {
			return Object.entries(value.record)
				.forEach(([key, field]) => node(field, [...path, 'record', key], route))
		}
		if (!('op' in value))
			return
		switch (value.op) {
			case 'checked':
				// 前面的求不出來或沒有值時整個求不出值，不是走到別的地方。
				for (const key of ['evaluated', 'needs'] as const)
					value[key]?.forEach((item, index) => node(item, [...path, key, index], route))
				return node(value.arg, [...path, 'arg'], route)
			case 'round':
			case 'foldCase':
				return node(value.arg, [...path, 'arg'], route)
			case 'count':
				if ('arg' in value)
					return node(value.arg, [...path, 'arg'], route)
				// list 的筆數：`where` 每一筆都會求。
				return value.where && predicate(value.where, [...path, 'where'], into(route, value))
			case 'unionOver':
			case 'intersectOver':
				return node(value.of, [...path, 'of'], into(route, value))
			case 'if':
				visit.branch?.({ path, condition: value.condition, route })
				predicate(value.condition, [...path, 'condition'], route)
				node(value.then, [...path, 'then'], along(route, [value.condition]))
				return node(value.else, [...path, 'else'], along(route, [not(value.condition)]))
			case 'sum':
				// `where` 每一筆都會求；`of` 只有通過 `where` 的那幾筆會求。
				if (value.where)
					predicate(value.where, [...path, 'where'], into(route, value))
				return node(value.of, [...path, 'of'], into(route, value, value.where ? [value.where] : []))
			case 'collect': {
				// `where` 每一筆都會求；`by` 只有符合的那幾筆會求，`of` 只有排第一的。
				const matching = into(route, value, value.where ? [value.where] : [])
				if (value.where)
					predicate(value.where, [...path, 'where'], into(route, value))
				value.orderBy?.forEach(({ by }, index) => node(by, [...path, 'orderBy', index, 'by'], matching))
				// 清單公式的 `limit` 在清單外面求，`of` 只有留下來的求（和下面一樣沒有寫進條件）。
				if (value.limit)
					node(value.limit, [...path, 'limit'], route)
				// 「排第一」沒有寫進條件：證明走不到的仍然走不到，找到的輸入還要用求值器確認，沒走到時是不知道。
				return value.of && node(value.of, [...path, 'of'], matching)
			}
			case 'coalesce':
				// 走到第 n 個，前面的都沒有值（D498 (1)）。
				return value.args.forEach((arg, index) => node(arg, [...path, 'args', index], along(route, value.args.slice(0, index)
					.map(earlier => not({ op: 'isPresent', args: [earlier] })))))
			default:
				return value.args.forEach((arg, index) => node(arg, [...path, 'args', index], route))
		}
	}

	function predicate(value: ExpressionPredicate, path: SourcePath, route: Route): void {
		if ('predicate' in value)
			return
		switch (value.op) {
			case 'all':
			case 'any':
				// 求值會短路：走到第 n 個，前面的要都成立（`all`）或都不成立（`any`）。
				return value.args.forEach((arg, index) => predicate(arg, [...path, 'args', index], along(route, value.args.slice(0, index)
					.map(earlier => value.op === 'all' ? earlier : not(earlier)))))
			case 'not':
				return predicate(value.args[0], [...path, 'args', 0], route)
			case 'forall':
			case 'exists':
				// 每一筆都會求 `holds`（不短路）。
				return predicate(value.holds, [...path, 'holds'], into(route, value))
			case 'contains':
			case 'subset':
			case 'isEmpty':
			case 'isPresent':
			case 'matches':
				// 集合的運算、有沒有值和樣式不是比較，沒有切換點。
				return value.args.forEach((arg, index) => node(arg, [...path, 'args', index], route))
			case 'in':
				node(value.args[0], [...path, 'args', 0], route)
				// 比中了就不再求後面的選項。
				return value.args[1].forEach((option, index) => node(option, [...path, 'args', 1, index], index === 0 ? route : along(route, [not({ op: 'in', args: [value.args[0], value.args[1].slice(0, index)] })])))
			default:
				visit.comparison?.(path, route)
				return value.args.forEach((arg, index) => node(arg, [...path, 'args', index], route))
		}
	}

	if (isPredicate)
		predicate(root as ExpressionPredicate, base, { outer: [], items: [] })
	else
		node(root as ExpressionNode, base, { outer: [], items: [] })
}

/** 一個運算式裡的每個 `if`，照文件的順序。 */
function sitesIn(root: ExpressionNode | ExpressionPredicate, base: SourcePath, isPredicate: boolean): Site[] {
	const sites: Site[] = []
	routesIn(root, base, isPredicate, { branch: site => sites.push(site) })
	return sites
}

/** 展開之後的每一份 `if`，key 是作者寫的位置；走到那裡的條件完全相同的只留一份。 */
function copiesOf(core: Core, kind: 'formulas' | 'predicates', owner: string): ReadonlyMap<string, readonly Site[]> {
	const { definition } = core.compiled
	const copies = new Map<string, Map<string, Site>>()
	for (const name of core.parts(kind, owner)) {
		const sites = kind === 'formulas'
			? sitesIn(definition.formulas![name]!.expression as ExpressionNode, ['formulas', name, 'expression'], false)
			: sitesIn(definition.predicates![name]!.predicate as ExpressionPredicate, ['predicates', name, 'predicate'], true)
		for (const site of sites) {
			const path = core.origin(site.path)
			if (!path)
				continue
			const key = JSON.stringify(path)
			const known = copies.get(key) ?? new Map<string, Site>()
			copies.set(key, known)
			const same = JSON.stringify([site.route, site.condition])
			if (!known.has(same))
				known.set(same, site)
		}
	}
	return new Map([...copies].map(([key, sites]) => [key, [...sites.values()]]))
}

const HIDDEN = '#branch'

/** 走到這個分支：走到那個 `if`，而且條件成立（`then`）或不成立（`else`）。 */
function reachesOf(sites: readonly Site[], branch: 'then' | 'else'): readonly Reach[] {
	return sites.map(({ path, route, condition }) => ({ path, route, taken: branch === 'then' ? condition : not(condition) }))
}

/** 內部用：沿著 `route` 走到 `path`，而且 `taken` 在那裡成立。 */
export interface Reach { readonly path: SourcePath, readonly route: Route, readonly taken: ExpressionPredicate }

/** `record` 展開之後，同一個位置最多逐份證明幾份；更多時合成一個問題。份數會隨巢狀的整筆比較相乘，逐份問就沒有上限。 */
const MAX_COPIES_ASKED = 8

/**
 * 內部用：有沒有輸入走到其中任何一份（沒有用到 `record` 時只有一份）。每一份都證明走不到才是 `proved`；找到的輸入由 `confirm` 用求值器確認。
 * 份數不多時逐份問，每一個問題都小，比較證得出來；沒有份時什麼都沒有證，是 `unconfirmed`。
 */
export function solveReaches(compiled: CompiledExpression, kind: 'formulas' | 'predicates', owner: string, reaches: readonly Reach[], limits: ExpressionProofLimits, confirm: (solved: ExpressionInputs) => ExpressionInputs | undefined):
	| { status: 'found', inputs: ExpressionInputs }
	| { status: 'proved', method: ExpressionProofMethod }
	| { status: 'incomplete', reason: ExpressionProofIncompleteReason, diagnostics: readonly ExpressionDiagnostic[] }
	| { status: 'unconfirmed' } {
	let method: ExpressionProofMethod = 'interval'
	let open: { status: 'incomplete', reason: ExpressionProofIncompleteReason, diagnostics: readonly ExpressionDiagnostic[] } | { status: 'unconfirmed' } | undefined = reaches.length === 0 ? { status: 'unconfirmed' } : undefined
	for (const asked of reaches.length > MAX_COPIES_ASKED ? [reaches] : reaches.map(reach => [reach])) {
		const solved = solveGoal(reachGoal(compiled, kind, owner, asked), limits)
		if (solved.status === 'proved') {
			if (solved.method === 'linear')
				method = 'linear'
		}
		else if (solved.status === 'incomplete') {
			open ??= { status: 'incomplete', reason: solved.reason, diagnostics: solved.diagnostics }
		}
		else {
			const inputs = confirm(solved.inputs)
			if (inputs)
				return { status: 'found', inputs }
			open ??= { status: 'unconfirmed' }
		}
	}
	return open ?? { status: 'proved', method }
}

/**
 * 「求這個公式或 Predicate 求得出值，沿著 `route` 走到其中一份的位置，而且 `taken` 在那裡成立」寫成證明層的問題：多出來的
 * Predicate 永遠不成立，就是沒有這樣的輸入。`taken` 要是在那個位置通得過型別檢查的 Predicate（在 `sum` 裡時可以讀欄位）。
 */
function reachGoal(compiled: CompiledExpression, kind: 'formulas' | 'predicates', owner: string, reaches: readonly Reach[]): Goal {
	const { definition } = compiled
	const subject = reaches[0]!.path
	const one: ExpressionNode = { literal: { type: 'integer', value: '1' } }
	const zero: ExpressionNode = { literal: { type: 'integer', value: '0' } }
	// 由裡往外包：外面有一筆，那一筆上的條件成立，而且裡面也有一筆。
	const steps = ({ route: { outer, items }, taken }: Reach): readonly ExpressionPredicate[] => [...outer, items.reduceRight<ExpressionPredicate>((reached, { list, as, within, at, conditions }) =>
		({ op: 'gt', args: [{ op: 'sum', list, ...(as === undefined ? {} : { as }), ...(within ? { within } : {}), ...(at === undefined ? {} : { at }), of: one, where: { op: 'all', args: [...conditions, reached] } }, zero] }), taken)]
	const reached = reaches.length === 1 ? steps(reaches[0]!) : [{ op: 'any' as const, args: reaches.map(reach => ({ op: 'all' as const, args: steps(reach) })) }]
	// Predicate 求得出值：它成立或不成立。公式求得出值用問題的 `require`。
	const succeeds: ExpressionPredicate[] = kind === 'predicates' ? [{ op: 'any', args: [{ predicate: owner }, not({ predicate: owner })] }] : []
	const predicates: Record<string, ExpressionPredicateDefinition> = {
		...definition.predicates as Record<string, ExpressionPredicateDefinition>,
		[HIDDEN]: { predicate: { op: 'all', args: [...reached, ...succeeds] } },
	}
	const derived: ExpressionDefinition = { nouns: definition.nouns as ExpressionDefinition['nouns'], formulas: definition.formulas as NonNullable<ExpressionDefinition['formulas']>, predicates }
	const result = compileExpression(derived, compiled.limits, true)
	// 條件都是從通過型別檢查的定義裡抄出來的，多出來的 Predicate 一定也通過；不通過是這個檔案的錯。
	if (!('order' in result))
		throw new Error(`Internal error: the condition at ${JSON.stringify(subject)} does not compile: ${JSON.stringify(result)}`)
	return {
		compiled: result,
		kind: 'never',
		predicate: HIDDEN,
		assume: [],
		require: kind === 'formulas' ? [owner] : [],
		subject,
		// 多出來的 Predicate 裡的位置對不回原本的定義，一律指到 `subject`。
		locate: path => path[0] === 'predicates' && path[1] === HIDDEN ? subject : path,
	}
}

/** 內部用：證明層找到的輸入只有編碼用到的名詞，其餘 `target` 求值要的名詞補上預設值。 */
export function candidateInputs(compiled: CompiledExpression, target: ClaimTarget, solved: ExpressionInputs): ExpressionInputs {
	return completed(compiled, claimNouns(compiled, target), solved)
}

/**
 * 每個公式和 Predicate 裡每個 `if` 的兩個分支走不走得到，照定義的順序列出。先抽樣，沒走到的再問證明層。性質（`properties`）
 * 裡的 `if` 不分析。同一份定義和設定，結果一定相同。
 *
 * 用到 `record` 的定義在展開之後的上面分析（D498 (3)）：同一個 `if` 每個欄位各有一份（`copies`），走到其中一份就是走到，每一份都走不到才是走不到。
 */
export function analyzeExpressionBranches(handle: ValidatedExpressionDefinition, options: ExpressionBranchOptions = {}): ExpressionBranchesResult {
	const { limits: proofLimits, ...sampling } = options
	const limits = readProofLimits(proofLimits)
	const compiled = getCompiled(handle)
	if (!compiled)
		return { success: false, diagnostics: [diagnostic('DEFINITION_NOT_VALIDATED', [], 'Branch analysis requires a validated definition')] }
	const { definition } = compiled
	const core = coreOf(handle, compiled)
	const branches: ExpressionBranch[] = []
	const owners = [
		...Object.keys(definition.formulas ?? {})
			.map(name => ['formulas', name, sitesIn(definition.formulas![name]!.expression as ExpressionNode, ['formulas', name, 'expression'], false)] as const),
		...Object.keys(definition.predicates ?? {})
			.map(name => ['predicates', name, sitesIn(definition.predicates![name]!.predicate as ExpressionPredicate, ['predicates', name, 'predicate'], true)] as const),
	]
	for (const [kind, owner, sites] of owners) {
		if (sites.length === 0)
			continue
		const whole = core.whole(kind, owner)
		const target = { kind: 'defined' as const, ...(kind === 'formulas' ? { formula: whole } : { predicate: whole }) }
		const key = (path: SourcePath, branch: string): string => `${JSON.stringify(path)}${branch}`
		/** 這組輸入求得出值時走過的分支；求不出值時是空的。 */
		const walked = (inputs: ExpressionInputs): Set<string> => {
			const result = evaluateExpression(core.handle, inputs, { formulas: kind === 'formulas' ? [whole] : [], predicates: kind === 'predicates' ? [whole] : [], branches: true })
			if (!result.success || result[kind][whole]!.status !== 'value')
				return new Set()
			return new Set(result.branches!.flatMap((record) => {
				const path = core.origin(record.path)
				return path ? [key(path, record.branch)] : []
			}))
		}
		// 求值也會記下引用到的公式裡的分支；那些在輪到它們自己時才看。
		const own = new Set(sites.flatMap(site => [key(site.path, 'then'), key(site.path, 'else')]))
		const reached = new Map<string, ExpressionInputs>()
		const stream = inputStream(core.compiled, target, sampling)
		const steps: StepBudget = { left: MAX_SAMPLE_STEPS }
		for (let count = 0; count < stream.samples && reached.size < own.size; count++) {
			const inputs = stream.next()
			const taken = spend(steps, () => walked(inputs))
			// 比對樣式的步數用完時不再抽樣，其餘的問證明層。
			if (!taken)
				break
			for (const item of taken) {
				if (own.has(item) && !reached.has(item))
					reached.set(item, inputs)
			}
		}
		const copies = core.compiled === compiled ? undefined : copiesOf(core, kind, owner)
		for (const site of sites) {
			for (const branch of ['then', 'else'] as const) {
				const entry = { path: site.path, branch }
				const sampled = reached.get(key(site.path, branch))
				if (sampled) {
					branches.push({ ...entry, status: 'reached', found: 'sample', inputs: core.inputs(sampled) })
					continue
				}
				const asked = copies ? copies.get(JSON.stringify(site.path)) ?? [] : [site]
				// 用求值器確認真的走到才算。
				const answer = solveReaches(core.compiled, kind, whole, reachesOf(asked, branch), limits, (solved) => {
					const inputs = candidateInputs(core.compiled, target, solved)
					return walked(inputs)
						.has(key(site.path, branch))
						? inputs
						: undefined
				})
				if (answer.status === 'found')
					branches.push({ ...entry, status: 'reached', found: 'proof', inputs: core.inputs(answer.inputs) })
				else if (answer.status === 'proved')
					branches.push({ ...entry, status: 'unreachable', method: answer.method })
				else if (answer.status === 'incomplete')
					branches.push({ ...entry, status: 'unknown', reason: answer.reason as Exclude<ExpressionProofIncompleteReason, 'invalid'>, diagnostics: core.diagnostics(answer.diagnostics) })
				else
					branches.push({ ...entry, status: 'unknown', reason: 'unconfirmed', diagnostics: [diagnostic('PROOF_LIMIT', site.path, 'A candidate input for the branch could not be confirmed by evaluation', 'incomplete')] })
			}
		}
	}
	return { success: true, branches }
}
