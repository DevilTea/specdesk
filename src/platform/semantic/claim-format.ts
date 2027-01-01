import { checkExpressionShape } from 'bedrock/expression'

import { canonicalJsonBytes } from '../../domain/canonical-json'
import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, jsonValueNestingExceeds, type Diagnostic } from '../../domain/validation'
import { sha256Digest } from '../derived-index/snapshot'
import { expressionTooDeep, MAX_EXPRESSION_JSON_DEPTH, normalizeExpressionLiterals, walkNode, walkPredicate, type ExpressionReference, type WalkContext } from './expression-format'
import { lifecycleCompiledName } from './lifecycle-elements'
import { NOT_SUPPORTED_YET } from './noun-state'
import { compiledNamesToIds, type ReachedItem } from './noun-type'

/**
 * 主張：Rule 的 `expression.claims`（17 §2、§9.1〔共識：D555、D560、D563〕）。
 *
 * ```text
 * claims?: { <主張 ID>: { key, title?, kind, for?: [<名詞 ID>…], assume?, when?, assert?, after?, until?, never? } }
 * ```
 *
 * 存法和性質（`properties`，D361）相同：以元素 ID 為 key，不被引用、不進名稱空間，`key` 只在這條 Rule 的主張之間不重複。條件是一般的 Predicate，另外可以寫
 * `{ happens: { operationId, outcome?, with? } }`：剛做的事是這個操作（{@link walkHappens}）。
 *
 * **還沒有開放**：檢查主張的部分做好之前，一般的寫入和 `validate` 一律是 A 級 `semantic.not_supported_yet`，整個 `claims` 只報這一筆。呼叫端明確傳 `claims: true`
 * （{@link import('./schema').SemanticValidationOptions} 的 `claims`）才照格式檢查，只有測試這樣用；`kind: "eventually"` 傳了也還是沒有開放。
 *
 * **寫入時拒絕**（A 級 `semantic.claim_invalid`）：欄位和 `kind` 對不上、`key` 重複、`for` 空的或重複、條件的形狀不對，`{ happens }` 寫在 `claims` 以外的地方也是。
 * 要讀別的資源才知道的在 `claim-check.ts`（B 級）。
 */
export const CLAIM_INVALID = 'semantic.claim_invalid'

export const CLAIM_KINDS = Object.freeze(['invariant', 'reachability', 'recoverability', 'eventually', 'absence'] as const)
export type ClaimKind = typeof CLAIM_KINDS[number]
/** 主張裡放 Predicate 的欄位。 */
export const CLAIM_CONDITIONS = Object.freeze(['assume', 'when', 'assert', 'after', 'until', 'never'] as const)
export type ClaimCondition = typeof CLAIM_CONDITIONS[number]

/** 每一種主張的條件（17 §2 的表）；`assume` 每一種都可以寫。 */
const KIND_CONDITIONS: Readonly<Record<ClaimKind, Readonly<{ required: readonly ClaimCondition[]; optional: readonly ClaimCondition[] }>>> = Object.freeze({
	invariant: { required: ['assert'], optional: [] },
	reachability: { required: ['assert'], optional: [] },
	recoverability: { required: ['assert'], optional: ['when'] },
	eventually: { required: ['assert'], optional: ['when'] },
	absence: { required: ['after', 'never'], optional: ['until'] },
})

const KEY_PATTERN = /^[a-z][A-Za-z0-9]*$/u
const MAX_KEY_LENGTH = 64
const LINE_BREAK = /[\n\v\f\r\u0085\u2028\u2029]/u

const CLAIM_FIELDS: readonly string[] = Object.freeze(['key', 'title', 'kind', 'for', ...CLAIM_CONDITIONS])
const HAPPENS_FIELDS: readonly string[] = Object.freeze(['operationId', 'outcome', 'with'])
/** 一條 Rule 最多幾條主張（實作的上限，不是規格）。 */
export const MAX_RULE_CLAIMS = 200
/** `for` 最多幾個名詞（實作的上限）。 */
export const MAX_CLAIM_SUBJECTS = 100

/** 存放的主張。 */
export type StoredClaim = Readonly<{ key: string; title?: string; kind: ClaimKind; for?: readonly string[] } & Partial<Record<ClaimCondition, unknown>>>
/** 一條 Rule 裡的一條主張：元素 ID、位置和內容。 */
export type RuleClaim = Readonly<{ id: string; key: string; title?: string; path: string; claim: StoredClaim }>

/** 一條 Rule 的 `expression.claims`（不合法的略過）；依 ID 排序。 */
export function ruleClaims(expression: unknown): readonly RuleClaim[] {
	if (!isRecord(expression) || !isRecord(expression.claims)) return []
	const found: RuleClaim[] = []
	for (const id of Object.keys(expression.claims).sort()) {
		const element = expression.claims[id]
		if (!isUuidV7(id) || !isRecord(element) || typeof element.key !== 'string') continue
		found.push({ id, key: element.key, ...(typeof element.title === 'string' ? { title: element.title } : {}), path: `/expression/claims/${id}`, claim: element as unknown as StoredClaim })
	}
	return found
}

/** `for` 列的名詞（格式不對的略過）。 */
export const claimSubjects = (claim: Readonly<Record<string, unknown>>): readonly string[] => Array.isArray(claim.for) ? claim.for.filter(isUuidV7) : []

/**
 * 一條主張的內容（不含 `key`、`title`）的 digest：兩個版本的同一個 ID 是不是還在問同一件事（17 §5.4〔共識：D594〕）。欄位的順序、數字的寫法（`1.0`）和寫了預設值（`orderBy` 的 `direction: "asc"`）
 * 不算不同；引用的公式和 Predicate 改了也不算，這裡只看寫在主張裡的。
 */
export function claimContentDigest(claim: Readonly<Record<string, unknown>>): string {
	const content = Object.fromEntries(Object.entries(claim).filter(([field]) => field !== 'key' && field !== 'title'))
	return sha256Digest(canonicalJsonBytes(withoutDefaults(normalizeExpressionLiterals(content))))
}

function withoutDefaults(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(withoutDefaults)
	if (!isRecord(value)) return value
	return Object.fromEntries(Object.entries(value).filter(([field, item]) => !(field === 'direction' && item === 'asc' && Object.hasOwn(value, 'by'))).map(([field, item]) => [field, withoutDefaults(item)]))
}

// ---- happens ----

/** 只為了形狀和型別檢查的佔位：剛做的事是不是這個操作，不是一段運算式。 */
const HAPPENS_PLACEHOLDER = Object.freeze({ op: 'eq', args: [{ literal: { type: 'boolean', value: true } }, { literal: { type: 'boolean', value: true } }] })

/** `{ happens }` 節點（17 §2）。 */
export type HappensNode = Readonly<Record<string, unknown> & { happens: unknown }>
export const isHappens = (value: unknown): value is HappensNode => isRecord(value) && Object.hasOwn(value, 'happens')

/** `with` 的名詞和運算式，照寫的順序；沒有或格式不對時是空的。 */
export const happensWith = (node: HappensNode): readonly (readonly [string, unknown])[] => isRecord(node.happens) && isRecord(node.happens.with) ? Object.entries(node.happens.with) : []

/**
 * `{ happens: { operationId, outcome?, with?: { <名詞 ID>: <運算式> } } }`（17 §2）：格式記進 `context.issues`，引用記成 `happens`（目標是操作）和 `with`（列的名詞）。換成的節點是
 * `all(佔位, eq({ noun }, 運算式)…)`：`with` 的每一項等於那個參數或挑的值，運算式的形狀和型別就由同一次檢查看；診斷的位置用 {@link claimPointer} 換回來。
 * `claims` 以外的地方（`context.happens` 沒有寫）是 A 級。
 */
export function walkHappens(value: HappensNode, path: string, context: WalkContext, items?: ReachedItem): unknown {
	const issue = (at: string, message: string) => context.issues?.push({ code: CLAIM_INVALID, path: at, message: `${message} (17 §2, D555).` })
	if (!context.happens) {
		issue(path, 'happens goes in the conditions of a claim (expression.claims) only, not inside its with: elsewhere no operation has just been called. To say what must be true before an operation, anchor a condition Rule on it; to say what follows it, write a claim')
		return HAPPENS_PLACEHOLDER
	}
	const at = `${path}/happens`
	for (const key of Object.keys(value)) if (key !== 'happens') issue(jsonPointer(path, key), `${key} is not a field of a happens predicate; it is { happens: { operationId, outcome?, with? } }`)
	const { happens } = value
	if (!isRecord(happens)) {
		issue(at, 'happens is { operationId, outcome?, with? }: the operation that was just called, its outcome when only one counts, and what its params or choices must equal')
		return HAPPENS_PLACEHOLDER
	}
	for (const key of Object.keys(happens)) if (!HAPPENS_FIELDS.includes(key)) issue(jsonPointer(at, key), `${key} is not a field of happens; it has ${HAPPENS_FIELDS.join(', ')}`)
	const { operationId, outcome } = happens
	if (!isUuidV7(operationId)) issue(`${at}/operationId`, 'operationId is the internal ID (a lowercase UUIDv7) of an operation; write_semantic_nodes also takes its key or a tmp: alias')
	if (Object.hasOwn(happens, 'outcome') && !isUuidV7(outcome)) issue(`${at}/outcome`, 'outcome is stored as the ID of an outcome of the operation; write_semantic_nodes also takes its key. Leave it out when any outcome counts')
	const given: string[] = []
	const parts: unknown[] = []
	if (Object.hasOwn(happens, 'with')) {
		if (!isRecord(happens.with) || Object.keys(happens.with).length === 0) issue(`${at}/with`, 'with is a non-empty object: each param or choice of the operation and the value it must have. Leave it out when any call counts')
		else {
			for (const [noun, item] of Object.entries(happens.with)) {
				const itemAt = jsonPointer(`${at}/with`, noun)
				const known = isUuidV7(noun)
				if (known) {
					given.push(noun)
					context.references.push({ path: itemAt, kind: 'with', target: noun, definition: context.definition })
				}
				else issue(itemAt, `${JSON.stringify(noun)} is not a noun ID: with is stored keyed by the ID of a param or choice of the operation (D324); write_semantic_nodes takes its name`)
				parts.push({ op: 'eq', args: [{ noun: known ? context.name?.('happens', noun) ?? lifecycleCompiledName(noun) : 'unknown' }, walkNode(item, itemAt, { ...context, happens: undefined }, items, true)] })
			}
		}
	}
	if (isUuidV7(operationId)) context.references.push({ path: `${at}/operationId`, kind: 'happens', target: operationId, definition: context.definition, ...(isUuidV7(outcome) ? { outcome } : {}), given })
	return { op: 'all', args: [HAPPENS_PLACEHOLDER, ...parts] }
}

/** `mapHappens` 走訪的深度上限：比格式允許的多留餘裕，更深的原樣留著，格式檢查會拒絕。 */
// 用到時才算：這個檔案和 `expression-format.ts` 互相引用，打包之後載入時那個常數可能還沒有值。
const maxHappensWalkDepth = () => MAX_EXPRESSION_JSON_DEPTH * 4

/** 走訪一段條件（或整個 `claims`），把每個 `{ happens: { … } }` 換成 `fn` 的結果（`at` 是它的位置）；其他照原樣複製。 */
export function mapHappens(value: unknown, at: string, fn: (node: HappensNode & Readonly<{ happens: Readonly<Record<string, unknown>> }>, at: string) => unknown, depth = 0): unknown {
	if (depth > maxHappensWalkDepth()) return value
	if (Array.isArray(value)) return value.map((item, index) => mapHappens(item, jsonPointer(at, index), fn, depth + 1))
	if (!isRecord(value)) return value
	if (isHappens(value) && isRecord(value.happens)) return fn(value as HappensNode & Readonly<{ happens: Readonly<Record<string, unknown>> }>, at)
	return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapHappens(item, jsonPointer(at, key), fn, depth + 1)]))
}

/** 換過的節點（{@link walkHappens}）裡的位置換回存放的位置；`stored` 是 `base` 那裡的內容。 */
export function claimPointer(stored: unknown, base: string, path: readonly (string | number)[]): string {
	let at = base
	let node = stored
	for (let index = 0; index < path.length; index++) {
		if (isHappens(node)) {
			const [noun, value] = path[index] === 'args' && typeof path[index + 1] === 'number' ? happensWith(node)[(path[index + 1] as number) - 1] ?? [] : []
			if (noun === undefined) return `${at}/happens`
			at = jsonPointer(`${at}/happens/with`, noun)
			// `eq` 的第一邊是那個參數，第二邊是寫的運算式。
			if (path[index + 2] !== 'args' || path[index + 3] !== 1) return at
			node = value
			index += 3
			continue
		}
		const segment = path[index]!
		const own = typeof segment === 'string' ? compiledNamesToIds(segment) : segment
		at = jsonPointer(at, own)
		node = Array.isArray(node) ? node[Number(own)] : isRecord(node) ? node[own] : undefined
	}
	return at
}

// ---- 引用和檢查 ----

/** 一條主張的條件，照 {@link CLAIM_CONDITIONS} 的順序。 */
export const claimConditions = (claim: Readonly<Record<string, unknown>>): readonly ClaimCondition[] => CLAIM_CONDITIONS.filter(field => Object.hasOwn(claim, field))

/** 一條主張的引用：`for` 的名詞（`subject`）和條件讀到的（格式不對的略過）。`only` 只看這幾個條件，不看 `for`。 */
export function claimReferences({ id, path, claim }: RuleClaim, only?: readonly ClaimCondition[]): readonly ExpressionReference[] {
	const references: ExpressionReference[] = []
	if (!only && Array.isArray(claim.for)) for (const [index, noun] of claim.for.entries()) if (isUuidV7(noun)) references.push({ path: `${path}/for/${index}`, kind: 'subject', target: noun, definition: id })
	for (const field of only ?? claimConditions(claim)) if (!jsonValueNestingExceeds(claim[field], MAX_EXPRESSION_JSON_DEPTH)) walkPredicate(claim[field], `${path}/${field}`, { definition: id, references, happens: true })
	return references
}

/** `expression.claims` 的檢查（不讀其他資源）；`claim` 登記元素 ID。回傳主張的條數。`supported` 見檔頭「還沒有開放」。 */
export function validateClaims(map: unknown, at: string, issues: Diagnostic[], claim: (id: string, at: string) => void, supported: boolean): number {
	if (!supported) {
		issues.push({ code: NOT_SUPPORTED_YET, path: at, message: 'claims cannot be written yet: this version of specdesk does not check them, and it does not store a claim nobody checks. Leave claims out; to check one call of an operation, anchor an invariant Rule on it (17 §9.1).' })
		return 1
	}
	const add = (path: string, message: string) => issues.push({ code: CLAIM_INVALID, path, message: `${message} (17 §2, §9.1).` })
	if (!isRecord(map)) {
		add(at, 'claims is an object keyed by element ID')
		return 0
	}
	const keys = new Map<string, string>()
	const entries = Object.entries(map)
	if (entries.length > MAX_RULE_CLAIMS) add(at, `A Rule has at most ${MAX_RULE_CLAIMS} claims`)
	for (const [id, element] of entries) {
		const elementAt = jsonPointer(at, id)
		if (!isUuidV7(id)) {
			add(elementAt, 'claims is keyed by element ID, a lowercase UUIDv7 the tool assigns (D57); write claims keyed by key only through write_semantic_nodes')
			continue
		}
		claim(id, elementAt)
		if (!isRecord(element)) {
			add(elementAt, `A claim is { ${CLAIM_FIELDS.map(field => field === 'key' || field === 'kind' ? field : `${field}?`).join(', ')} }`)
			continue
		}
		for (const field of Object.keys(element)) if (!CLAIM_FIELDS.includes(field)) add(jsonPointer(elementAt, field), `${field} is not a field of a claim; it has ${CLAIM_FIELDS.join(', ')}`)
		const { key, title } = element
		if (typeof key !== 'string' || key.length > MAX_KEY_LENGTH || !KEY_PATTERN.test(key)) add(jsonPointer(elementAt, 'key'), `key is camelCase starting with a lowercase letter, ASCII letters and digits only, at most ${MAX_KEY_LENGTH} characters`)
		else {
			const match = key.replace(/[A-Z]/gu, letter => letter.toLowerCase())
			const first = keys.get(match)
			if (first !== undefined) add(jsonPointer(elementAt, 'key'), `The key ${key} is also the key of ${first} in this Rule; claim keys are unique within a Rule, ignoring case`)
			else keys.set(match, elementAt)
		}
		if (Object.hasOwn(element, 'title') && (typeof title !== 'string' || title.trim() === '' || LINE_BREAK.test(title))) add(jsonPointer(elementAt, 'title'), 'title is one line of text that is not empty; leave it out when there is none')
		validateKind(element, elementAt, add, issues)
		validateSubjects(element, elementAt, add)
		for (const field of claimConditions(element)) {
			const body = element[field]
			const bodyAt = jsonPointer(elementAt, field)
			if (jsonValueNestingExceeds(body, MAX_EXPRESSION_JSON_DEPTH)) {
				issues.push({ ...expressionTooDeep(bodyAt), code: CLAIM_INVALID })
				continue
			}
			const found: Diagnostic[] = []
			const walked = walkPredicate(body, bodyAt, { definition: id, references: [], issues: found, happens: true })
			for (const issue of found) issues.push({ ...issue, code: CLAIM_INVALID })
			for (const diagnostic of checkExpressionShape(walked, 'predicate').diagnostics) add(claimPointer(body, bodyAt, diagnostic.path), `${diagnostic.code}: ${compiledNamesToIds(diagnostic.message)}`)
		}
	}
	return entries.length
}

type Add = (path: string, message: string) => void

function validateKind(element: Readonly<Record<string, unknown>>, at: string, add: Add, issues: Diagnostic[]): void {
	const kind = (CLAIM_KINDS as readonly unknown[]).includes(element.kind) ? element.kind as ClaimKind : undefined
	if (kind === undefined) {
		add(jsonPointer(at, 'kind'), `kind is one of ${CLAIM_KINDS.join(', ')}${element.kind === undefined ? '' : `, not ${JSON.stringify(element.kind)}`}`)
		return
	}
	if (kind === 'eventually') issues.push({ code: NOT_SUPPORTED_YET, path: jsonPointer(at, 'kind'), message: 'A claim of the kind eventually cannot be written yet: this version of specdesk does not check it. recoverability says that there is still a way to get there (17 §9.1).' })
	const { required, optional } = KIND_CONDITIONS[kind]
	const fields = [...required, ...optional.map(field => `${field}?`)].join(', ')
	for (const field of required) if (!Object.hasOwn(element, field)) add(jsonPointer(at, field), `${field} is required: ${/^[aeiou]/u.test(kind) ? 'an' : 'a'} ${kind} claim is { ${fields}, assume? }`)
	for (const field of claimConditions(element)) if (field !== 'assume' && !required.includes(field) && !optional.includes(field)) add(jsonPointer(at, field), `${field} does not go with the kind ${kind}, which has ${fields} and assume?. Remove ${field}, or change the kind`)
}

function validateSubjects(element: Readonly<Record<string, unknown>>, at: string, add: Add): void {
	if (!Object.hasOwn(element, 'for')) return
	const where = jsonPointer(at, 'for')
	const list = element.for
	if (!Array.isArray(list) || list.length === 0) return add(where, 'for is a non-empty list of nouns: the claim is checked for each combination of their values. Leave it out when there is none')
	if (list.length > MAX_CLAIM_SUBJECTS) return add(where, `for lists ${list.length} nouns; at most ${MAX_CLAIM_SUBJECTS}`)
	const seen = new Set<unknown>()
	for (const [index, noun] of list.entries()) {
		if (!isUuidV7(noun)) add(`${where}/${index}`, `${JSON.stringify(noun)} is not a noun ID: for stores the IDs of nouns (D324); write_semantic_nodes also takes their names`)
		else if (seen.has(noun)) add(`${where}/${index}`, `for lists the noun ${noun} more than once`)
		seen.add(noun)
	}
}
