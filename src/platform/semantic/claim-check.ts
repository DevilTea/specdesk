import { isRecord, jsonPointer } from '../../domain/validation'
import { claimConditions, claimPointer, claimReferences, claimSubjects, mapHappens, ruleClaims, type ClaimCondition, type RuleClaim } from './claim-format'
import { nounsReadBy, operationName, statesReadBy } from './examples-check'
import { definedByOf } from './defined-by'
import { closureOf, compileDefinitions, problemFinding, referencedField, shownMessage, type CompileLimits, type ExpressionFinding } from './expression-compile'
import type { ExpressionReference } from './expression-format'
import { worldOutputs, type ExpressionWorld, type WorldNoun } from './expression-world'
import { INITIAL_FIELD, OUTSIDE_FIELD } from './noun-state'
import { isStoredNoun, lifecycleName, whyNotIdentity } from './noun-state-check'
import { operationChoices } from './operation'
import { nounUses } from './operation-returns'

/**
 * 主張裡要讀別的資源才看得出來的錯（17 §9.2 標 4a (1) 的〔共識：D555、D560、D563〕）。只看寫出來的欄位和引用；主張成不成立還沒有檢查，`claims` 也還沒有開放寫入
 * （`claim-format.ts`）。
 *
 * | 代碼 | 級 | 什麼時候 |
 * | --- | --- | --- |
 * | `claim.for_stored` | B | `for` 列了存下來的名詞 |
 * | `claim.for_unsuitable` | B | `for` 列了由定義算出的、清單或沒有型別的名詞；`record`、`set` 可以列（D567） |
 * | `claim.reads_unknown_noun` | B | 讀到不知道怎麼變的名詞：沒有存下來，也不在 `for` 裡（遞移；`definedBy` 的名詞自己不算） |
 * | `claim.assume_changes` | B | `assume` 讀了會變的，包括 `{ state }`、`{ happens }` |
 * | `claim.happens_missing`、`claim.happens_outcome_missing`、`claim.with_not_param` | B | `happens` 的操作、結果不存在；`with` 列的不是它的參數或挑的名詞 |
 * | `claim.for_deleted`、`claim.happens_deleted`、`claim.with_deleted`、`claim.reads_deleted` | B | 主張直接寫的東西已軟刪除 |
 * | `expression.reference_missing`、`expression.reference_kind`、`expression.composition_invalid` | B | 其他引用、型別的錯，和別的運算式相同 |
 * | `claim.happens_without_with` | D | 有 `for`、操作有同一種參數，卻沒有寫 `with` |
 *
 * 主張的引用都由這裡報，衍生索引的一般規則不看（已刪除在那裡只是警告）。
 */
export function claimFindings(world: ExpressionWorld, ruleId: string, limits?: CompileLimits): readonly ExpressionFinding[] {
	const deleted = world.ruleDeleted(ruleId)
	return ruleClaims(world.rule(ruleId)?.data.expression).flatMap(claim => claimFindingsOf(world, claim, limits))
		// 已軟刪除的 Rule 上的錯誤只警告，提醒不報（21 §4〔共識：D257〕、D376）。
		.flatMap(finding => !deleted ? [finding] : finding.level === 'error' ? [{ ...finding, level: 'warning' as const }] : [])
}

/** 這個操作的參數和任何一個結果挑的名詞（`with` 能列的）。 */
function givenBy(world: ExpressionWorld, operationId: string): ReadonlySet<string> {
	const operation = world.operation(operationId)
	return new Set([...Array.isArray(operation?.data.params) ? operation.data.params.filter(item => typeof item === 'string') : [], ...operationChoices(operation?.outcomes ?? [])])
}

/** 一個引用直接指的東西是不是已軟刪除，和怎麼稱呼它。 */
function deletedTarget(world: ExpressionWorld, reference: ExpressionReference): string | undefined {
	const id = reference.target
	const shown = (kind: string, target = id) => `the ${kind} ${world.keyOf(target) ?? target}`
	switch (reference.kind) {
		case 'noun':
		case 'list': return world.noun(id)?.deleted ? shown('noun') : undefined
		case 'formula':
		case 'predicate': return world.definition(id)?.deleted ? shown(reference.kind) : undefined
		case 'output': {
			const table = worldOutputs(world).get(id)?.table
			return table?.deleted ? shown('decision table', table.id) : undefined
		}
		case 'state': return world.lifecycle(id)?.deleted ? `the Lifecycle ${lifecycleName(world, id)}` : undefined
		case 'field': {
			const step = reference.written ? undefined : referencedField(world, reference)
			const list = typeof step === 'object' && step.field && step.list !== undefined ? step.list : undefined
			return list !== undefined && world.noun(list)?.deleted ? `a field of ${shown('noun', list)}` : undefined
		}
		case 'enumValue': {
			const holder = world.enumValue(id)?.holder
			const gone = holder && (holder.kind === 'noun' ? world.noun(holder.id)?.deleted : world.definition(holder.id)?.deleted)
			return gone ? `a value of ${shown(holder.kind, holder.id)}` : undefined
		}
		default: return undefined
	}
}

/** 一個引用讀到的名詞（遞移）和 Lifecycle 的狀態。解析不了的部分另外報，這裡當成沒有讀到。 */
function readsOf(world: ExpressionWorld, reference: ExpressionReference): Readonly<{ nouns: readonly string[]; state: boolean }> {
	const { kind, target: id } = reference
	if (kind === 'state') return { nouns: [], state: true }
	if (kind === 'field') {
		// 沿 ref 讀時，ref 指到的清單也讀了。
		const step = reference.written || !reference.via ? undefined : referencedField(world, reference)
		return { nouns: typeof step === 'object' && step.list !== undefined ? [step.list] : [], state: false }
	}
	const start = kind === 'noun' || kind === 'list' ? world.noun(id) && { kind: 'noun' as const, id } : kind === 'formula' || kind === 'predicate' ? world.definition(id) && { kind: 'definition' as const, id } : kind === 'output' && worldOutputs(world).has(id) ? { kind: 'output' as const, id } : undefined
	return start ? { nouns: [...nounsReadBy(world, start) ?? []], state: statesReadBy(world, start).length > 0 } : { nouns: [], state: false }
}

/** 這個名詞的值在執行中會不會變；不會變的能寫在 `assume`（17 §2）。說得出原因時是原因。 */
function whyChanges(world: ExpressionWorld, noun: WorldNoun): string | undefined {
	if (noun.data[OUTSIDE_FIELD] === 'fixed') return undefined
	if (Object.hasOwn(noun.data, OUTSIDE_FIELD)) return `it has outside: ${JSON.stringify(noun.data[OUTSIDE_FIELD])}, so it can change at any time`
	const changing = nounUses(world).changes.get(noun.id)
	if (changing) return `the operation${changing.length === 1 ? '' : 's'} ${changing.map(id => operationName(world, id)).join(', ')} change${changing.length === 1 ? 's' : ''} it`
	return Object.hasOwn(noun.data, INITIAL_FIELD) ? undefined : 'nothing says what its value is'
}

function claimFindingsOf(world: ExpressionWorld, rule: RuleClaim, limits: CompileLimits | undefined): readonly ExpressionFinding[] {
	const { claim } = rule
	const found: ExpressionFinding[] = []
	const nameOf = (id: string) => world.keyOf(id) ?? id
	const error = (code: string, path: string, target: string, message: string) => {
		if (!found.some(item => item.code === code && item.path === path && item.target === target)) found.push({ level: 'error', code, path, target, message: `${message} (17 §2, §9.2).` })
	}
	const subjects = new Set(claimSubjects(claim))
	for (const reference of claimReferences(rule)) {
		if (reference.kind !== 'subject') continue
		const noun = world.noun(reference.target)
		if (!noun) error('expression.reference_missing', reference.path, reference.target, `for lists ${reference.target}, which is not a noun in this change set. List the noun whose values the claim is about, or remove it`)
		else if (noun.deleted) error('claim.for_deleted', reference.path, noun.id, `for lists the noun ${nameOf(noun.id)}, which is deleted. Restore it, or list another noun`)
		else if (isStoredNoun(world, noun)) error('claim.for_stored', reference.path, noun.id, `for lists ${nameOf(noun.id)}, which is stored data: it has one value at a time, so there is nothing to ask for each of. Take it out of for and read it in the condition, or list a noun of the same type as the identity that says which item is meant`)
		else {
			const why = whyNotIdentity(noun)
			if (why) error('claim.for_unsuitable', reference.path, noun.id, `for lists ${nameOf(noun.id)}, but it ${why}, so the claim cannot be asked about each of its values. ${definedByOf(noun.data) ? 'Take it out of for: the condition can read it without listing it' : 'List a noun that has a type and is not a list, for example one of the same type as the identity that says which item is meant'}`)
		}
	}
	for (const field of claimConditions(claim)) conditionFindings(world, rule, field, subjects, error, found, limits)
	return found
}

type Report = (code: string, path: string, target: string, message: string) => void

function conditionFindings(world: ExpressionWorld, rule: RuleClaim, field: ClaimCondition, subjects: ReadonlySet<string>, error: Report, found: ExpressionFinding[], limits: CompileLimits | undefined): void {
	const nameOf = (id: string) => world.keyOf(id) ?? id
	const references = claimReferences(rule, [field])
	const usable = new Set<string>()
	for (const reference of references) {
		if (reference.kind === 'happens') {
			for (const path of happensFindings(world, rule, field, reference, subjects, error, found)) usable.add(path)
			continue
		}
		const gone = deletedTarget(world, reference)
		if (gone) error('claim.reads_deleted', reference.path, reference.target, `The claim ${rule.key} reads ${gone}, which is deleted. Restore it, or change the condition`)
		const reads = readsOf(world, reference)
		if (field === 'assume' && reads.state) error('claim.assume_changes', reference.path, reference.target, `assume reads the state of a Lifecycle, which changes while the system runs; it only reads what never changes: a noun with outside: "fixed", one with initial that no operation changes, or a noun of for. Move this into ${rule.claim.kind === 'absence' ? 'after' : 'when, or into assert'}`)
		for (const id of reads.nouns) {
			const noun = world.noun(id)
			// 由定義算出的名詞自己不算；它讀的名詞也在 `reads` 裡。
			if (!noun || subjects.has(id) || definedByOf(noun.data)) continue
			const through = id === reference.target ? '' : ` (through ${nameOf(reference.target)})`
			if (!isStoredNoun(world, noun)) {
				if (found.some(item => item.code === 'claim.reads_unknown_noun' && item.target === id)) continue
				error('claim.reads_unknown_noun', reference.path, id, `The claim ${rule.key} reads ${nameOf(id)}${through}, and nothing says how its value changes: it is not stored. List it in for to ask about each of its values, list it in the changes of the outcome that changes it, or give it initial or outside`)
				continue
			}
			const why = field === 'assume' ? whyChanges(world, noun) : undefined
			if (why) error('claim.assume_changes', reference.path, id, `assume reads ${nameOf(id)}${through}, but ${why}; assume only reads what never changes: a noun with outside: "fixed", one with initial that no operation changes, or a noun of for. Move this into another condition of the claim`)
		}
	}
	compositionFindings(world, rule, field, references, usable, error, found, limits)
}

/** 一個 `{ happens }` 的操作、結果和 `with`；回傳 `with` 裡能拿去檢查型別的位置。 */
function happensFindings(world: ExpressionWorld, rule: RuleClaim, field: ClaimCondition, reference: ExpressionReference, subjects: ReadonlySet<string>, error: Report, found: ExpressionFinding[]): readonly string[] {
	const nameOf = (id: string) => world.keyOf(id) ?? id
	const at = reference.path.slice(0, -'/operationId'.length)
	if (field === 'assume') error('claim.assume_changes', reference.path, reference.target, 'assume says that an operation was just called, which is not something that never changes; assume only reads a noun with outside: "fixed", one with initial that no operation changes, or a noun of for. Move happens into another condition of the claim')
	const operation = world.operation(reference.target)
	if (!operation) {
		error('claim.happens_missing', reference.path, reference.target, `happens names ${reference.target}, which is not an operation in this change set. Name the operation that was just called`)
		return []
	}
	const name = operationName(world, operation.id)
	if (operation.deleted) error('claim.happens_deleted', reference.path, operation.id, `happens names the operation ${name}, which is deleted. Restore it, or name another operation`)
	if (reference.outcome !== undefined && !operation.outcomes.some(outcome => outcome.id === reference.outcome)) error('claim.happens_outcome_missing', `${at}/outcome`, reference.outcome, `outcome: ${reference.outcome} is not an outcome of the operation ${name} (${operation.outcomes.map(outcome => outcome.key).join(', ')}). Name one of them, or leave outcome out when any outcome counts`)
	const given = givenBy(world, operation.id)
	const usable: string[] = []
	for (const noun of reference.given ?? []) {
		const path = jsonPointer(`${at}/with`, noun)
		if (!given.has(noun)) error('claim.with_not_param', path, noun, `with lists ${nameOf(noun)}, which is neither a param nor a choice of the operation ${name}${given.size === 0 ? ', which has none' : ` (${[...given].map(nameOf).join(', ')})`}. List one of them, or leave it out`)
		else if (world.noun(noun)?.deleted) error('claim.with_deleted', path, noun, `with lists the noun ${nameOf(noun)}, which is deleted. Restore it, or take it out of with`)
		if (given.has(noun) && world.noun(noun)?.type && !definedByOf(world.noun(noun)!.data)) usable.push(path)
	}
	if ((reference.given ?? []).length === 0 && subjects.size > 0) {
		// 同一種參數：型別相同。
		const typeOf = (id: string) => JSON.stringify(world.noun(id)?.type)
		const wanted = new Map([...subjects].filter(id => world.noun(id)?.type).map(id => [typeOf(id), id]))
		const param = [...given].find(id => wanted.has(typeOf(id)))
		if (param !== undefined) found.push({ level: 'advisory', kind: 'unfinished', code: 'claim.happens_without_with', path: at, target: operation.id, message: `The claim ${rule.key} is about each ${nameOf(wanted.get(typeOf(param))!)}, but this happens counts every call of ${name}, whatever its ${nameOf(param)} is. Add with: { ${nameOf(param)}: { noun: ${nameOf(wanted.get(typeOf(param))!)} } } when only the calls for this one count; leave it when any call counts (17 §2).` })
	}
	return usable
}

/** 引用解析不到的，和型別、單位的錯（和別的運算式相同，`expression.*`）。`with` 列錯的那幾項不看。 */
function compositionFindings(world: ExpressionWorld, rule: RuleClaim, field: ClaimCondition, references: readonly ExpressionReference[], usable: ReadonlySet<string>, error: Report, found: ExpressionFinding[], limits: CompileLimits | undefined): void {
	const base = `${rule.path}/${field}`
	const extra: ExpressionReference[] = [...references, ...[...usable].map((path): ExpressionReference => ({ path, kind: 'noun', target: path.slice(path.lastIndexOf('/') + 1), definition: rule.id, whole: true }))]
	const closure = closureOf(world, [], extra)
	for (const problem of closure.problems) {
		const { reference, reason } = problem
		if (!references.includes(reference)) continue
		if (reason === 'missing' && reference.kind !== 'field' && reference.kind !== 'enumValue' && reference.kind !== 'state') error('expression.reference_missing', reference.path, reference.target, `The claim ${rule.key} reads ${reference.target}, which does not exist in this change set. Name something that exists`)
		else if (reason === 'kind') error('expression.reference_kind', reference.path, reference.target, `The claim ${rule.key} reads ${reference.target} as a ${reference.kind}, but it is something else`)
		else {
			const finding = problemFinding(world, problem, 'error')
			if (finding) found.push(finding)
		}
	}
	if (closure.problems.length > 0) return
	const condition = mapHappens(rule.claim[field], base, (node, at) => {
		const happens = node.happens as Readonly<Record<string, unknown>>
		return isRecord(happens.with) ? { happens: { ...happens, with: Object.fromEntries(Object.entries(happens.with).filter(([noun]) => usable.has(jsonPointer(`${at}/happens/with`, noun)))) } } : node
	})
	const compiled = compileDefinitions(world, closure, limits, { predicates: { [CLAIM_CONDITION_NAME]: condition } })
	for (const diagnostic of compiled.result.diagnostics) {
		if (diagnostic.severity === 'incomplete') {
			if (!found.some(item => item.code === 'expression.limit' && item.path === base)) found.push({ level: 'advisory', kind: 'checkIncomplete', code: 'expression.limit', path: base, message: `${diagnostic.code}: ${shownMessage(world, diagnostic.message)}; this condition of the claim was not checked (11 §6).` })
			continue
		}
		const [section, name, head, ...rest] = diagnostic.path
		if (section !== 'predicates' || name !== CLAIM_CONDITION_NAME) continue
		const path = claimPointer(condition, base, head === 'predicate' || head === undefined ? rest : [head, ...rest])
		if (found.some(item => item.code === 'expression.composition_invalid' && item.path === path && item.message.startsWith(`${diagnostic.code}:`))) continue
		found.push({ level: 'error', code: 'expression.composition_invalid', path, message: `${diagnostic.code}: ${shownMessage(world, diagnostic.message)} (21 §4, D110${diagnostic.code === 'UNIT_MISMATCH' ? ', D359' : ''}).` })
	}
}

/** 條件在編譯後的定義裡的名稱；ID 衍生的名稱是 `x` 加 32 個十六進位字元，不會撞名。 */
const CLAIM_CONDITION_NAME = 'claimCondition'

