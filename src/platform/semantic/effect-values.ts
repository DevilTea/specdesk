import type { DiagnosticKind } from '../../domain/diagnostic-kinds'
import { isRecord, type Diagnostic } from '../../domain/validation'
import { closureOf, compileDefinitions } from './expression-compile'
import { ruleEffects, walkProperty, type ExpressionReference, type RuleEffect } from './expression-format'
import type { ExpressionWorld } from './expression-world'
import { callParams, operationAnchoredRules } from './operation-under-test'
import { answered, entryFits, everyItem, fieldsAfter, listChange, listClash, resizes, wholeFormula, type ListChange, type ListClash } from './list-map'
import { holdsInnerList, mayLack, onlyIfOf, refReferences, requiredType, type StoredField, type StoredFieldType, type StoredNounType, type StoredRecordType, type StoredValueType } from './noun-type'
import { allOf, anyOf, FALSE, isAmong, isPresent, notOf, readField, recordChoices, TRUE } from './stored-conditions'

/**
 * `effect` 的 `set` 寫成平台自己的條件（存放格式的 Predicate）：兩個 `effect` 對同一個名詞一不一致（{@link pairHolds}），和放進名詞、欄位的值求不求得出、必填的有沒有值（{@link valueGiven}）。
 * 模型上的檢查（`operation-conclusions.ts`）和例子列的 after（`examples-check.ts`）用同一份。
 */

// ---- 兩個 `effect` 一不一致 ----

/**
 * 兩個 `effect` 對一個名詞的比對寫成的條件：兩個運算式在操作前的值上直接比（不經 `followUp`，算出的值超出名詞範圍也照樣比），純量名詞是兩個值相等（集合是
 * 互為子集合）。list 名詞逐筆比（D495 (2)，設計 docs/rfc/research/logic-extension.md §4.2）：
 *
 * - 一個移除、另一個沒有移除而且改了它的那一筆，是不一致；都移除的不算。`map` 是沒有 `where` 的 `change`，改了每一筆；
 * - 兩個都留下、都改的那一筆，只比兩個都改的欄位；
 * - 新增的都加進去，不用比；
 * - 兩個都整份換掉時比整份（`eq`，宣告 `ordered` 時順序也要相同）。一個整份換掉、一個逐筆改，或兩個都往有順序的清單新增，合不起來（{@link listClash}，validate 另外報 B 級），檢查沒有完成。
 *
 * 沒有要比的是 undefined。`all` 是同一個結果改這個名詞的全部 `effect`：有 `onlyIf` 的欄位該不該有值，照它們合起來改完的那一筆看（D509、{@link fieldsAfter}）。
 *
 * 裡面的清單（D508）只能照抄自己原本的那一份或改成沒有值（bedrock 的 `followUp`），所以兩個都有值時一定是同一份；有一個 `effect` 不是這樣寫（編譯不過，validate 另外報）時是檢查沒有完成。
 */
export function pairHolds(world: ExpressionWorld, type: StoredNounType, noun: string, left: unknown, right: unknown, all: readonly unknown[] = [left, right]): Readonly<{ holds: unknown }> | Readonly<{ reason: string }> | undefined {
	const unkept = (): Readonly<{ reason: string }> | undefined => [left, right].every(value => keepsLists(world, noun, value)) ? undefined : { reason: 'one of the effects is not valid for this noun, which is reported on its own; when the value holds a list, an effect can only keep that list or leave it without a value (D508)' }
	if (type.type !== 'list') return (holdsInnerList(type) ? unkept() : undefined) ?? { holds: sameWhole(type, left, right, { noun }) }
	if (![left, right].every(entry => entryFits(type, entry))) return { reason: NOT_FITTING }
	const clash = listClash(type, [left, right])
	if (clash) return { reason: CLASH_REASONS[clash] }
	const [first, other] = [wholeFormula(left), wholeFormula(right)]
	if (first !== undefined && other !== undefined) return { holds: first === other ? TRUE : { op: 'eq', args: [{ formula: first }, { formula: other }] } }
	const [mine, theirs] = [listChange(left), listChange(right)]
	if (!mine || !theirs) return { reason: 'one of the effects sets the whole list instead of mapping its fields, which the field-by-field comparison does not cover' }
	const [leftSet, rightSet] = [mine.change?.set ?? {}, theirs.change?.set ?? {}]
	const shared = type.fields.filter(field => Object.hasOwn(leftSet, field.id) && Object.hasOwn(rightSet, field.id))
	if (shared.some(field => field.type.type === 'list' || holdsInnerList(field.type))) {
		const open = unkept()
		if (open) return open
	}
	const parts: unknown[] = []
	/** `one` 移除、`two` 沒有移除而且改了它的，一筆都沒有。改成的值求不出來、該有卻沒有的輸入不算（`effect.value_absent` 另外報），所以也問那些值；問法和那裡相同（`operation-conclusions.ts` 的 `setIsGiven`）。 */
	const merged = fieldsAfter(type, all)
	const apart = (one: ListChange, two: ListChange) => {
		if (one.remove === undefined || !two.change) return
		const { where, set } = two.change
		const read = (field: string): unknown => Object.hasOwn(set, field) ? set[field] : Object.hasOwn(merged, field) ? merged[field] : { field }
		// 只改了 `onlyIf` 看的欄位時，受它決定的欄位也要看（D509）。
		const touched = (field: StoredField): boolean => Object.hasOwn(set, field.id) || Object.keys(field.type.onlyIf ?? {}).some(governor => Object.hasOwn(set, governor))
		const given = type.fields.filter(touched).flatMap(field => conditionalGiven(field.type, type.fields, read(field.id), read))
		parts.push(anyOf([notOf(one.remove), two.remove ?? FALSE, notOf(where ?? TRUE), notOf(allOf(given))]))
	}
	apart(mine, theirs)
	apart(theirs, mine)
	if (shared.length > 0) {
		const same = shared.map(field => sameWhole(field.type, leftSet[field.id], rightSet[field.id], { field: field.id }))
		// 有一個移除的筆不比（上面比過）：它自己的 `change.where` 在那一筆上不會求，可能求不出值。
		parts.push(anyOf([mine.remove ?? FALSE, theirs.remove ?? FALSE, notOf(mine.change!.where ?? TRUE), notOf(theirs.change!.where ?? TRUE), same.length === 1 ? same[0] : { op: 'all', args: same }]))
	}
	return parts.length === 0 ? undefined : { holds: everyItem(noun, parts.length === 1 ? parts[0] : { op: 'all', args: parts }) }
}

/** 有的改法寫得不對（{@link entryFits}；validate 另外報）的原因。 */
const NOT_FITTING = 'one of the effects is not written correctly for this list, which is reported on its own'

/** 合不起來的兩種寫法（{@link listClash}）的原因。 */
export const CLASH_REASONS: Readonly<Record<ListClash, string>> = {
	order: 'two effects add items to the same ordered list, and nothing says whose items come first (validate reports it)',
	whole: 'one effect replaces the whole list and another edits it, so what the list becomes is not known (validate reports it)',
}

/** 一份 `followUp`、`set` 用 `map` 以外的寫法改的 list 名詞（補格式組 3b）：筆數可能不同，別的清單的 ref 可能指不到。 */
export const resizedLists = (world: ExpressionWorld, set: Readonly<Record<string, unknown>>): readonly string[] => Object.keys(set).filter(noun => resizes(set[noun]) && world.noun(noun)?.type?.type === 'list')

/**
 * 操作後只剩操作前的值可看的名詞：只屬於這一次呼叫的參數（{@link callParams}），操作後不檢查它的 ref 指不指得到，操作前照樣檢查。`effects` 是這個結果的全部 `effect`，不只是正在算或證明讀到的
 * 那幾個：整個結果對清單都只用 `map` 時照舊檢查（改了識別值也是），所以沒有（D518 (3)）。
 */
export const callOnly = (world: ExpressionWorld, operationId: string, effects: readonly Readonly<{ effect: RuleEffect }>[]): readonly string[] => {
	const operation = world.operation(operationId)
	return operation && effects.some(item => resizedLists(world, item.effect.set).length > 0) ? callParams(operation).filter(noun => !effects.some(item => Object.hasOwn(item.effect.set, noun))) : []
}

/** 兩個名詞之間有沒有 ref（哪一個指到哪一個都算）。 */
export const refConnected = (world: ExpressionWorld, one: string, other: string): boolean => [[one, other], [other, one]].some(([from, to]) => refReferences(world.noun(from!)?.type).some(reference => reference.target === to))

/** 這個運算式設給名詞時編譯得過：裡面的清單照抄自己原本的那一份，或改成沒有值（D508）。 */
function keepsLists(world: ExpressionWorld, noun: string, value: unknown): boolean {
	const property = { followUp: { [noun]: value }, holds: TRUE }
	const references: ExpressionReference[] = []
	walkProperty(property, '', { definition: 'keepsLists', references })
	const closure = closureOf(world, [], references)
	return closure.problems.length === 0 && compileDefinitions(world, closure, undefined, { properties: { keepsLists: property } }).result.valid
}

/** 兩個運算式的 `if` 展開後最多幾對（超過時整個直接比）。 */
const MAX_BRANCH_PAIRS = 64

/** 運算式的 `if` 展開成每一支：走到那一支的條件（照求值的順序）和那一支的值。 */
function branchesOf(value: unknown, conditions: readonly unknown[] = []): readonly Readonly<{ conditions: readonly unknown[]; value: unknown }>[] {
	if (!isRecord(value) || value.op !== 'if') return [{ conditions, value }]
	return [...branchesOf(value.then, [...conditions, value.condition]), ...branchesOf(value.else, [...conditions, notOf(value.condition)])]
}

/**
 * 兩個運算式的值相同（集合是互為子集合）。`if` 展開成每一對分支各自比：「不走這一對，或兩個值相同」，和直接比兩個 `if` 等價（`any` 照順序求值，沒走到的分支不求值），但證明不必
 * 在每個值上分情況，直接比時幾層 `if` 就會超過證明的上限。
 *
 * enum 的兩個字面值直接知道相不相同；其他的 enum、集合，和展開後太多對的 `record` 先把兩邊放寬成名詞（或欄位）的完整值域再比：bedrock 照 D375 把值沒有交集的比較當成型別錯誤，例如 `gold` 和 `basic`，但兩個
 * `effect` 設成不同的值正是要找的矛盾，不是寫錯的比較。`if` 的型別是兩支的聯集，所以寫成「永遠成立時是原本的運算式，否則是名詞」：值不變。
 * 不經 `followUp`：list 的 `map` 兩邊都要讀操作前那一筆的欄位。數值型別照舊直接比，算出的值超出名詞的範圍也比得到。
 */
function sameValueOf(declared: StoredFieldType, left: unknown, right: unknown, whole: unknown): unknown {
	const { type } = declared
	const optional = mayLack(declared)
	const widened = (value: unknown) => ({ op: 'if', condition: TRUE, then: value, else: whole })
	/**
	 * 可以不給的名詞或欄位（D498 (1)）：兩個都設成沒有是一樣，只有一個是不一樣；都有值時照 `given` 比。必填的有一邊沒有值時操作後的值求不出來，和其他求不出的輸入一樣
	 * 不算不同（`effect.value_absent` 另外報），其他輸入照比。
	 */
	const compared = (a: unknown, b: unknown, given: () => unknown): unknown => {
		if (!optional) return neverGiven(a) || neverGiven(b) ? TRUE : given()
		if (neverGiven(a) || neverGiven(b)) return neverGiven(a) && neverGiven(b) ? TRUE : notOf(isPresent(neverGiven(a) ? b : a))
		return anyOf([allOf([notOf(isPresent(a)), notOf(isPresent(b))]), allOf([isPresent(a), isPresent(b), given()])])
	}
	// 裡面的清單（D508）：都有值時是同一份（{@link pairHolds} 先確認過）。
	if (type === 'list') return compared(left, right, () => TRUE)
	// 一筆 `record`（D498 (3)）：選到的每一對各自比，逐欄位照欄位的型別比（同一個欄位 ID 的 enum 設成不同的值也比得出來）。
	if (type === 'record') {
		const [first, other] = [recordChoices(left), recordChoices(right)]
		const { fields } = declared
		const sameFields = (a: unknown, b: unknown) => compared(a, b, () => allOf(fields.map(field => sameValueOf(field.type, readField(a, field.id), readField(b, field.id), readField(whole, field.id)))))
		if (first.length * other.length > MAX_BRANCH_PAIRS) return compared(left, right, () => ({ op: 'eq', args: [widened(left), widened(right)] }))
		return allOf(first.flatMap(a => other.map(b => anyOf([...a.conditions, ...b.conditions].map(notOf).concat([sameFields(a.value, b.value)])))))
	}
	if (type === 'set') {
		return compared(left, right, () => {
			const [a, b] = [widened(left), widened(right)]
			return { op: 'all', args: [{ op: 'subset', args: [a, b] }, { op: 'subset', args: [b, a] }] }
		})
	}
	const named = type === 'enum' || type === 'ref'
	const same = (a: unknown, b: unknown): unknown => compared(a, b, () => {
		if (!named) return { op: 'eq', args: [a, b] }
		const [x, y] = [enumLiteral(a), enumLiteral(b)]
		return x !== undefined && y !== undefined ? x === y ? TRUE : FALSE : { op: 'eq', args: [widened(a), widened(b)] }
	})
	const [first, other] = [branchesOf(left), branchesOf(right)]
	if (first.length * other.length > MAX_BRANCH_PAIRS) return same(left, right)
	return allOf(first.flatMap(a => other.map(b => anyOf([...a.conditions, ...b.conditions].map(notOf).concat([same(a.value, b.value)])))))
}

/**
 * {@link sameValueOf}，加上 `record`（D498 (3)）整筆都要求得出值：有一個欄位求不出值，操作後的整筆就求不出來，前面的欄位不同也不算不同。照原樣讀的一筆每個欄位一起求得出或
 * 求不出，不另外問。
 */
function sameWhole(type: StoredFieldType | StoredValueType, left: unknown, right: unknown, whole: unknown): unknown {
	const same = sameValueOf(type, left, right, whole)
	if (type.type !== 'record') return same
	const asked = (value: unknown) => isRecord(value) && ['noun', 'formula', 'field'].some(kind => typeof value[kind] === 'string') ? [] : recordGiven(type, value)
	return allOf([...asked(left), ...asked(right), same])
}

/** 一定沒有值的寫法（D498 (1)）：`{ absent: true }`，和每一支、每一個都是它的 `if`、`coalesce`。 */
export function neverGiven(value: unknown): boolean {
	if (!isRecord(value)) return false
	if (value.op === 'if') return neverGiven(value.then) && neverGiven(value.else)
	return value.absent === true || (value.op === 'coalesce' && Array.isArray(value.args) && value.args.every(neverGiven))
}

const enumLiteral = (value: unknown): string | undefined => isRecord(value) && isRecord(value.literal) && value.literal.type === 'enum' && typeof value.literal.value === 'string' ? value.literal.value : undefined

// ---- 求不求得出、有沒有值（D498 (1)）----

/** 放進 `type` 的值求得出，而且必填的有值（寫成 `operation-conclusions.ts` 的 `setIsGiven` 的條件）。 */
export function valueGiven(type: StoredFieldType, value: unknown): readonly unknown[] {
	// 整份清單只問有沒有值：和自己比會多展開一次每一筆，答案一樣。
	if (type.type === 'list' && !type.optional) return [answered(needed(value))]
	return type.type === 'record' ? recordGiven(type, value) : type.optional
		? neverGiven(value) ? [] : [answered(isPresent(value))]
		: [answered(type.type === 'set' ? { op: 'isEmpty', args: [value] } : { op: 'eq', args: [value, value] })]
}

/**
 * 有 `onlyIf` 的欄位（D509）：求得出，而且條件成立時有值；`read` 讀同一筆的一個欄位。條件不成立卻有值是超出宣告的型別，和算出的值超出範圍一樣不在這裡問（例子列照 `discarded` 報）。
 * `known` 是看的欄位求得出、而且有值的條件：它由別的 `effect` 改時，求不出值是那個 `effect` 的問題，不問。
 */
export function conditionalGiven(type: StoredFieldType, fields: readonly StoredField[], value: unknown, read: (field: string) => unknown, known: unknown = TRUE): readonly unknown[] {
	const condition = onlyIfOf(type, fields)
	if (!condition) return valueGiven(type, value)
	const governor = read(condition.field.id)
	const applies = neverGiven(governor) ? FALSE : allOf([mayLack(condition.field.type) ? isPresent(governor) : TRUE, isAmong(governor, condition.values.map(item => item.id))])
	const asked = neverGiven(value) ? [] : [answered(isPresent(value))]
	const required = neverGiven(value) ? NEVER_GIVEN : allOf(valueGiven(requiredType(type), value))
	return applies === FALSE ? asked : [...asked, anyOf([notOf(known), notOf(applies), required])]
}

/** 一筆 `record`（D498 (3)）：整筆求得出值，選到的那一筆有值時必填的欄位也有值。 */
function recordGiven(type: StoredRecordType, value: unknown): readonly unknown[] {
	if (neverGiven(value)) return type.optional ? [] : [answered({ op: 'eq', args: [value, value] })]
	const fields = recordChoices(value).flatMap(({ conditions, value: chosen }): readonly unknown[] => {
		// 這一支沒有值：能不能沒有值由整筆的問題看，沒有欄位要問。
		if (neverGiven(chosen)) return []
		const parts = type.fields.flatMap((field): readonly unknown[] => {
			const inside = readField(chosen, field.id)
			return field.type.optional && neverGiven(inside) ? [] : conditionalGiven(field.type, type.fields, inside, other => readField(chosen, other))
		})
		if (parts.length === 0) return []
		const literal = isRecord(chosen) && isRecord(chosen.record)
		return [anyOf([...conditions.map(notOf), ...(literal || !type.optional ? [] : [notOf(isPresent(chosen))]), allOf(parts)])]
	})
	return [answered(type.optional ? isPresent(value) : holdsInnerList(type) ? needed(value) : { op: 'eq', args: [value, value] }), ...fields]
}

const YES = { literal: { type: 'boolean', value: true } }

/** 有值時成立，沒有值時求不出來：不能和自己比的值（清單、裡面有清單的 `record`）用。 */
const needed = (value: unknown): unknown => answeredIf(isPresent(value))
const answeredIf = (condition: unknown): unknown => ({ op: 'eq', args: [{ op: 'if', condition, then: YES, else: { absent: true } }, YES] })
/** 永遠求不出來：該有值的地方寫了 `{ absent: true }`。 */
const NEVER_GIVEN = answeredIf(FALSE)

// ---- 好幾個 `effect` 改同一份清單（設計 docs/rfc/research/logic-extension.md §4.2）----

export type ListEffectFinding = Diagnostic & Readonly<{ level: 'error'; target: string } | { level: 'advisory'; kind: DiagnosticKind; target: string }>

/**
 * 同一個結果的好幾個 `effect` 改同一份清單時，看寫法就知道的（位置是操作的 `/outcomes/<i>`，`target` 是名詞，和 `effect.conflict` 相同）：
 *
 * - 合不起來（{@link listClash}）是 B 級：都往有順序的清單新增（`effect.add_order_unknown`）、有的整份換掉有的逐筆改（`effect.replace_and_edit`）；
 * - 新增了寫法相同的一筆，操作後是兩筆，列成資訊（`effect.add_repeated`）：可能是同一件事寫了兩次。
 *
 * 結果沒有列在 `changes`、`returns` 的名詞另外報（`effect.change_unlisted`），這裡不看。
 */
export function listEffectFindings(world: ExpressionWorld, operationId: string): readonly ListEffectFinding[] {
	const operation = world.operation(operationId)
	if (!operation || operation.deleted) return []
	const rules = operationAnchoredRules(world, operationId)
	const list: readonly unknown[] = Array.isArray(operation.data.outcomes) ? operation.data.outcomes : []
	return operation.outcomes.flatMap((outcome): readonly ListEffectFinding[] => {
		const path = `/outcomes/${Math.max(0, list.findIndex(item => isRecord(item) && item.id === outcome.id))}`
		const effects = rules.filter(entry => entry.anchors.some(anchor => anchor.kind === 'effect' && anchor.outcome === outcome.id)).flatMap(entry => ruleEffects(entry.data.expression).filter(effect => effect.outcome === outcome.id).map(effect => ({ rule: entry.rule, effect })))
		return [...new Set([...outcome.changes, ...outcome.returns ?? []])].sort().flatMap((noun): readonly ListEffectFinding[] => {
			const type = world.noun(noun)?.type
			const setting = effects.filter(item => Object.hasOwn(item.effect.set, noun))
			if (type?.type !== 'list' || setting.length < 2) return []
			const shown = world.keyOf(noun) ?? noun
			const named = (items: typeof setting) => items.map(({ rule, effect }) => `${effect.path} of the Rule ${rule}`).join(' and ')
			const adding = setting.filter(item => (listChange(item.effect.set[noun])?.add.length ?? 0) > 0)
			switch (listClash(type, setting.map(item => item.effect.set[noun]))) {
				case 'order': return [{ level: 'error', code: 'effect.add_order_unknown', path, target: noun, message: `Effects of the outcome ${outcome.key} (${named(adding)}) both add items to ${shown}, whose order matters (ordered), and nothing says whose items come first: add all of them in one effect, in the order they go in (11 §7.3, D495).` }]
				case 'whole': return [{ level: 'error', code: 'effect.replace_and_edit', path, target: noun, message: `Effects of the outcome ${outcome.key} (${named(setting)}) change ${shown} in ways that do not go together: one replaces the whole list with a formula, and another changes its items. Put the whole change in one effect (11 §7.3, D495).` }]
			}
			const written = adding.flatMap(item => [...new Set(listChange(item.effect.set[noun])!.add.map(record => JSON.stringify(record)))].map(text => ({ item, text })))
			const repeated = written.filter(({ text }) => written.filter(other => other.text === text).length > 1)
			if (repeated.length === 0) return []
			return [{ level: 'advisory', kind: 'information', code: 'effect.add_repeated', path, target: noun, message: `Effects of the outcome ${outcome.key} (${named([...new Set(repeated.map(({ item }) => item))])}) add the same item to ${shown}, so ${shown} has it twice after the operation. If it is one item, write it in one of them (11 §7.3, D495).` }]
		})
	})
}
