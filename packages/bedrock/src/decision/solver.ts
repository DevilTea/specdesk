import type { FiniteEdge, FiniteValue } from './finite-theory'
import type { NumericNode, OrderEdge } from './numeric-theory'
import type { Atom, Formula, SignedAtom, SolverQuery, SolverResult, Term } from './solver-types'
import type { DecisionLiteral, DecisionNumericLiteral, DecisionScalarDomain } from './types'
import { solveFinite } from './finite-theory'
import { solveNumeric } from './numeric-theory'
import { Budget, SolverLimit } from './solver-types'

type Sort = 'numeric' | 'boolean' | 'enum'
interface Ref { sort: Sort, index: number }
interface Goal { formula: Formula, positive: boolean, next?: Goal }
interface Constraint { value: SignedAtom, next?: Constraint }
interface State { goals?: Goal, constraints?: Constraint, seen?: ReadonlyMap<Exclude<Formula, boolean>, boolean> }
const isNumeric = (sort: Sort): boolean => sort === 'numeric'
const numericType = (type: string): boolean => type === 'number' || type === 'integer' || type === 'decimal' || type === 'money'
function sortOf(term: Term, query: SolverQuery): Sort {
	const type = 'variable' in term ? query.variables[term.variable]!.type : term.type
	return numericType(type) ? 'numeric' : type as Sort
}
/** 數值變數的見證寫成它值域的字面值：decimal 帶 type，money 另外帶幣別。 */
function numericWitness(domain: DecisionScalarDomain, value: string): DecisionLiteral {
	if (domain.type === 'money')
		return { type: 'money', currency: domain.currency, value }
	return { type: domain.type as 'integer' | 'number' | 'decimal', value }
}
function addGoal(state: State, formula: Formula, positive: boolean): State {
	return { ...state, goals: { formula, positive, ...(state.goals ? { next: state.goals } : {}) } }
}
function addConstraint(state: State, atom: Atom, positive: boolean): State {
	return { ...state, constraints: { value: { atom, positive }, ...(state.constraints ? { next: state.constraints } : {}) } }
}
function theory(query: SolverQuery, list: Constraint | undefined, budget: Budget): readonly DecisionLiteral[] | undefined {
	const numeric: NumericNode[] = []
	const finite: FiniteValue[][] = []
	const orders: OrderEdge[] = []
	const equalities: FiniteEdge[] = []
	const constants = new Map<string, Ref>()
	const refs: Ref[] = query.variables.map((domain) => {
		budget.tick()
		if (domain.type === 'integer' || domain.type === 'number') {
			const index = numeric.push({ membership: domain.type === 'integer' ? 'integer' : 'any' }) - 1
			return { sort: 'numeric', index }
		}
		if (domain.type === 'decimal' || domain.type === 'money') {
			// 輸入的值域就是格點：solver 不會找到格點之間的值（D326 第 5 點）。
			const index = numeric.push({ membership: 'any', lattice: domain.scale }) - 1
			return { sort: 'numeric', index }
		}
		const values = domain.type === 'boolean' ? [false, true] : [...(domain.type === 'enum' ? domain.values : [])]
		budget.tick(values.length)
		return { sort: domain.type, index: finite.push(values) - 1 }
	})
	function ref(term: Term): Ref {
		if ('variable' in term)
			return refs[term.variable]!
		const key = JSON.stringify([term.type, term.value])
		const cached = constants.get(key)
		if (cached)
			return cached
		budget.tick(typeof term.value === 'string' ? term.value.length + 1 : 1)
		const result: Ref = numericType(term.type)
			? { sort: 'numeric', index: numeric.push({ membership: 'any', constant: term as DecisionNumericLiteral }) - 1 }
			: { sort: term.type as Sort, index: finite.push([term.value]) - 1 }
		constants.set(key, result)
		return result
	}
	for (let current = list; current; current = current.next) {
		budget.tick()
		const { atom, positive } = current.value
		if (atom.op === 'integral') {
			const target = ref(atom.term)
			if (target.sort !== 'numeric')
				throw new TypeError('Integrality requires numeric term')
			const node = numeric[target.index]!
			const scale = atom.scale
			if (scale === undefined) {
				const membership = positive ? 'integer' : 'noninteger'
				if (node.membership !== 'any' && node.membership !== membership)
					return undefined
				node.membership = membership
			}
			// decimal、money 的格點：肯定時取最粗的格點要求，否定時取最細的排除；兩者衝突由 solveNumeric 判斷。
			else if (positive) {
				node.lattice = Math.min(node.lattice ?? scale, scale)
			}
			else {
				node.offLattice = Math.max(node.offLattice ?? scale, scale)
			}
		}
		else if (atom.op === 'member') {
			const target = ref(atom.term)
			if (target.sort !== 'enum')
				throw new TypeError('Membership requires enum term')
			budget.tick(atom.values.length + finite[target.index]!.length)
			const allowed = new Set<FiniteValue>(atom.values)
			finite[target.index] = finite[target.index]!.filter(value => allowed.has(value) === positive)
		}
		else {
			const left = ref(atom.left)
			const right = ref(atom.right)
			if (left.sort !== right.sort)
				throw new TypeError('Incompatible theory sorts')
			if (isNumeric(left.sort)) {
				if (atom.op === 'eq') {
					if (!positive)
						throw new Error('Numeric disequality was not split')
					orders.push({ from: left.index, to: right.index, strict: false }, { from: right.index, to: left.index, strict: false })
				}
				else if (positive) {
					orders.push({ from: left.index, to: right.index, strict: atom.op === 'lt' })
				}
				else {
					orders.push({ from: right.index, to: left.index, strict: atom.op === 'lte' })
				}
			}
			else {
				if (atom.op !== 'eq')
					throw new TypeError('Ordering requires numeric terms')
				equalities.push({ left: left.index, right: right.index, equal: positive })
			}
		}
	}
	const n = solveNumeric(numeric, orders, budget)
	if (!n)
		return undefined
	const f = solveFinite(finite, equalities, budget)
	if (!f)
		return undefined
	return refs.map((ref, index) => ref.sort === 'numeric'
		? numericWitness(query.variables[index]!, n[ref.index]!.value)
		: ref.sort === 'boolean' ? { type: 'boolean', value: f[ref.index] as boolean } : { type: 'enum', value: f[ref.index] as string })
}

/** lazy 的帶正負號 formula 搜尋；絕對不一開始就建構完整的 DNF。 */
export function solve(query: SolverQuery, maxWork = 2_000_000): SolverResult {
	if (!Number.isSafeInteger(maxWork) || maxWork < 0)
		throw new TypeError('maxWork must be a nonnegative safe integer')
	const budget = new Budget(maxWork)
	const stack: State[] = [addGoal({}, query.formula, true)]
	try {
		while (stack.length) {
			budget.tick()
			let current = stack.pop()!
			// 帶正負號的目標由這個分支裡選到的選項保證。
			// 分叉各自擁有快照；失敗的選項不能限制兄弟分支。
			const seen = new Map(current.seen)
			budget.tick(seen.size)
			let failed = false
			function fork(state: State): void {
				budget.tick(seen.size + 1)
				stack.push({ ...state, seen: new Map(seen) })
			}
			while (current.goals) {
				budget.tick()
				const { formula, positive, next } = current.goals
				current = { ...(next ? { goals: next } : {}), ...(current.constraints ? { constraints: current.constraints } : {}) }
				if (typeof formula !== 'boolean') {
					const previous = seen.get(formula)
					if (previous !== undefined) {
						if (previous !== positive) {
							failed = true
							break
						}
						continue
					}
					seen.set(formula, positive)
				}
				if (typeof formula === 'boolean') {
					if (formula !== positive) {
						failed = true
						break
					}
				}
				else if (formula.op === 'not') {
					current = addGoal(current, formula.arg, !positive)
				}
				else if (formula.op === 'and' || formula.op === 'or') {
					budget.tick(formula.args.length)
					if ((formula.op === 'and') === positive) {
						for (let i = formula.args.length - 1; i >= 0; i--)
							current = addGoal(current, formula.args[i]!, positive)
					}
					else if (!formula.args.length) {
						failed = true
						break
					}
					else {
						for (let i = formula.args.length - 1; i > 0; i--)
							fork(addGoal(current, formula.args[i]!, positive))
						current = addGoal(current, formula.args[0]!, positive)
					}
				}
				else {
					const atom = formula as Atom
					if (atom.op === 'eq' && !positive && sortOf(atom.left, query) === 'numeric') {
						fork(addConstraint(current, { op: 'lt', left: atom.right, right: atom.left }, true))
						current = addConstraint(current, { op: 'lt', left: atom.left, right: atom.right }, true)
					}
					else {
						current = addConstraint(current, atom, positive)
					}
				}
			}
			if (!failed) {
				const witness = theory(query, current.constraints, budget)
				if (witness)
					return { status: 'sat', witness }
			}
		}
		return { status: 'unsat' }
	}
	catch (error) {
		if (error instanceof SolverLimit)
			return { status: 'unknown', reason: 'budget' }
		throw error
	}
}
