import { createHash } from 'node:crypto'

import { EXPRESSION_UNICODE_VERSION, type ExpressionInputs } from 'bedrock/expression'

import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, type JsonObject, type JsonValue } from '../../domain/validation'
import type { UncoveredBoundary } from './boundary-coverage'
import { Colors, isText, labelsOf, relabeled, type Labels } from './claim-labels'
import { activeCheckLimits, type CheckLimits } from './check-limits'
import { worldOutputs, type ExpressionWorld, type WorldResource } from './expression-world'
import { activeGuardLimits, type GuardAbstractionLimits } from './guard-limits'
import { INITIAL_FIELD, OUTSIDE_FIELD, PER_FIELD } from './noun-state'
import { LIFECYCLE_RESOURCE_KIND } from './schema'
import { stateClaimQuestion, type StateClaimQuestion, type StateClaimSubject } from './state-claim'

/**
 * 主張讀得到的內容（D499，20 §7「主張的結果」、11 §6）：證明和抽樣以**主張**為單位在別的執行緒算、跨 commit 重用，所以要知道一個主張讀了什麼。
 *
 * **不靠列出依賴**：先切出主張讀得到的資源（{@link claimJob} 的 `resources`），再只拿這幾個資源去算，鍵就是這幾個資源的內容加上檢查的設定和版本。算的那一邊看不到
 * 切出來以外的東西，所以結果不可能靠沒算進鍵裡的內容。切少了的後果是引用解析不到、算出來和整個 Workspace 不同，測試拿兩邊的結果比對（`tests/claim-slice.test.ts`，
 * 還有 `tests/support/expressions.ts` 讓公式和結論衝突的測試都在切出來的內容上跑）。
 *
 * **怎麼切**：從主張所在的資源出發，內容裡每一個解析得到的 ID（資源本身、公式、Predicate、性質、enum 值、決策表和輸出、操作的結果）都把持有它的資源帶進來，一直到沒有新的
 * 為止。只看 ID、不看欄位的意思，新增一種引用不用改這裡。例外只有兩種：
 * - 不影響結果的欄位（{@link UNREAD_FIELDS}）整個拿掉，改 statement 才不會重算。列的是拿掉的，不是留下的：新欄位沒有列就照樣算進鍵裡。
 * - 反過來指的只有一種：錨在操作上的 Rule（結果的合成和 `effect`）。主張讀操作的結論時，切到的每個操作都帶上錨在它上面的 Rule，所以多一條、少一條都會換鍵。
 *
 * **狀態模型的主張不切**（`stateClaim`，17 §1.1、§6）：哪些名詞算存下來的、是哪一組名字、`fresh` 要避開什麼，都要看整份規格的操作和環境事件，所以給整份的名詞、操作、Lifecycle、Rule 和 Feature
 * （{@link STATE_KINDS}），只拿掉不讀的文字、追溯和別條主張（{@link STATE_UNREAD_FIELDS}）。代價是這幾種資源改到任何一處文字以外的內容，全部的狀態主張都要重算。
 *
 * **算的那一邊看不到原本的 ID**：切出來的內容和主張裡的 ID 都換成由內容決定的（`claim-labels.ts`），資源照換過的 ID 排，
 * 結果由 `claim-runner.ts` 拿 {@link claimJob} 給的 `labels` 換回來。所以同樣的內容不管配到哪些 ID、照什麼順序寫進去，結論、層級、樣本和反例都相同，鍵也相同。同一個 ID 有好幾份時只切第一份。
 */
export type ClaimSubject =
	/** 一個公式、Predicate 或性質（`expression-sampling.ts` 的 `sampleDefinition`）。 */
	| Readonly<{ kind: 'definition'; id: string }>
	/** 一筆寫了 `assume` 的 invariant 錨點（`sampleAnchor`）。 */
	| Readonly<{ kind: 'anchor'; rule: string; index: number }>
	/** 同一個結果的 `effect` 對一個名詞的比對（`operation-conclusions.ts` 的 `checkEffectConflict`）。 */
	| Readonly<{ kind: 'effect'; operation: string; outcome: string; noun: string }>
	/** 一筆 `effect` 在選到它的結果時會不會讀到沒給的值（`checkEffectValues`，D498 (1)）；`index` 是它在 `expression.effects` 的位置。 */
	| Readonly<{ kind: 'effectValues'; rule: string; index: number }>
	/** 選到一個結果之後，一個名詞的值合不合型別、ref 指不指得到（`effect-results.ts` 的 `checkEffectResult`，D519）。 */
	| Readonly<{ kind: 'effectResult'; operation: string; outcome: string; noun: string }>
	/** 選到一個結果時，系統挑不挑得到符合限制的值（`choice-checks.ts` 的 `checkChoice`，D524）。 */
	| Readonly<{ kind: 'choice'; operation: string; outcome: string }>
	/** 有沒有輸入選得到一個操作的每個結果（`outcome-selection.ts` 的 `checkOutcomeSelection`，D531）。 */
	| Readonly<{ kind: 'outcomeSelection'; operation: string }>
	/** 錨在操作上的 invariant 在 `effect` 之後的證明（`checkOperationInvariant`）。 */
	| Readonly<{ kind: 'invariant'; rule: string; index: number }>
	/** 一條 Rule 的一個沒涵蓋的邊界的建議列（`boundary-suggestions.ts`）。 */
	| Readonly<{ kind: 'boundary'; rule: string; missing: UncoveredBoundary }>
	/** 讓一個條件成立的輸入（`conditionInputs`；規格 mutation 的決策表見證）。 */
	| Readonly<{ kind: 'condition'; rule: string; target: unknown }>
	/** 一條 Rule 的公式和 Predicate 的 mutant（`spec-mutants.ts`）：連同讀到它們的下游定義一起編譯。 */
	| Readonly<{ kind: 'expressionMutants'; rule: string; definitions: readonly string[]; vectors: readonly unknown[]; limit: number }>
	/** 一條 Rule 的決策表的 mutant（`spec-mutants.ts`）。 */
	| Readonly<{ kind: 'tableMutants'; rule: string; vectors: readonly unknown[]; limit: number }>

	/** 別份內容上找到的反例，在這份內容上重放（`replay.ts`，D505）；`inputs` 用 ID 衍生的名稱。 */
	| Readonly<{ kind: 'replay'; of: ReplayedClaim; inputs: ExpressionInputs }>
	/** Rule 的 `expression.claims` 的一條主張：走狀態（`state-claim.ts`，17 §5）。 */
	| StateClaimSubject

/** 交給算的那一邊的：狀態模型的主張把內容也帶過去，其他的和 {@link ClaimSubject} 相同。 */
export type AskedSubject = Exclude<ClaimSubject, StateClaimSubject> | StateClaimQuestion

/** 找得到已知矛盾的主張；`owner` 是超出宣告範圍的公式（問的是別的公式或 Predicate 時不是它自己），性質沒有。`asked` 是操作後的值哪裡不合法。 */
export type ReplayedClaim = (Extract<ClaimSubject, { kind: 'definition' }> & Readonly<{ owner?: string }>) | Extract<ClaimSubject, { kind: 'anchor' | 'effect' | 'invariant' | 'choice' }> | (Extract<ClaimSubject, { kind: 'effectResult' }> & Readonly<{ asked: 'fits' | 'linked' }>)

export type ClaimLimits = Readonly<{ checks: CheckLimits; guard: GuardAbstractionLimits }>

/**
 * 一個主張要算的全部東西；可以用 structured clone 交給別的執行緒。`subject` 和 `resources` 的 ID 都已經換過（檔頭）。`content` 相同就是同樣的資源和設定（同一份世界可以重用），`key` 再加上是哪個主張。
 */
export type ClaimJob = Readonly<{ key: string; content: string; subject: AskedSubject; limits: ClaimLimits; resources: readonly WorldResource[] }>

/** 檢查的版本（鍵另外含 `foldCase` 用的 Unicode 資料的版本，D500）：同樣的內容算出來會不同時加一（結果只放在記憶體，換版本一定是新的程序；結果之後要是存下來，靠它失效）。 */
export const CLAIM_CHECK_VERSION = 44

/** 檢查不讀的欄位：文字、追溯用的關係，和只看一次呼叫的檢查用不到的狀態模型的欄位（17 §9.1）。Feature 只看刪除標記。 */
const UNREAD_FIELDS: Readonly<Record<string, readonly string[]>> = Object.freeze({
	rule: ['statement', 'notes', 'rank', 'derivedFrom', 'constrains', 'normalizationNotNeeded', 'decisionTableExample'],
	noun: ['title', 'definition', 'notes', 'derivedFrom', PER_FIELD, INITIAL_FIELD, OUTSIDE_FIELD],
	operation: ['title', 'notes', 'derivedFrom'],
	[LIFECYCLE_RESOURCE_KIND]: ['derivedFrom', PER_FIELD],
})
/** 狀態模型不讀的欄位：上面的，但是 `per`、`initial`、`outside` 要留著；Rule 的 `expression.claims` 另外拿掉（問的那一條在問題裡，別條不影響它，17 §6）。 */
export const STATE_UNREAD_FIELDS: Readonly<Record<string, readonly string[]>> = Object.freeze(Object.fromEntries(Object.entries(UNREAD_FIELDS).map(([kind, fields]) => [kind, fields.filter(field => field !== PER_FIELD && field !== INITIAL_FIELD && field !== OUTSIDE_FIELD)])))
/** 狀態模型讀的資源。Scenario 和範例資料不在裡面：它們是例子，不決定規格怎麼走。 */
const STATE_KINDS: ReadonlySet<string> = new Set(['noun', 'rule', 'operation', 'feature', LIFECYCLE_RESOURCE_KIND])

/** `definitions` 是不讀操作的結論的主張，另外不讀錨點和 `effect`；`state` 是狀態模型的。 */
type Scope = 'definitions' | 'conclusions' | 'state'

type Projected = Readonly<{ resource: WorldResource; ids: ReadonlySet<string> }>
const projections = new WeakMap<WorldResource, Map<string, Projected>>()

function project(resource: WorldResource, scope: Scope, keepAnchors: boolean): Projected {
	const mode = scope === 'state' ? 'state' : resource.kind === 'rule' && scope === 'definitions' ? keepAnchors ? 'definitions+anchors' : 'definitions' : 'all'
	let known = projections.get(resource)
	if (!known) projections.set(resource, known = new Map())
	const cached = known.get(mode)
	if (cached) return cached
	const unread = (mode === 'state' ? STATE_UNREAD_FIELDS : UNREAD_FIELDS)[resource.kind] ?? []
	const dropped = mode === 'all' ? [] : mode === 'state' ? ['claims'] : ['effects', 'claims']
	const data: Record<string, JsonValue> = {}
	if (resource.kind !== 'feature') {
		for (const [field, value] of Object.entries(resource.data)) {
			if (unread.includes(field) || (field === 'anchors' && mode === 'definitions')) continue
			data[field] = field === 'expression' && dropped.length > 0 && isRecord(value) ? Object.fromEntries(Object.entries(value).filter(([name]) => !dropped.includes(name))) as JsonObject : value
		}
	}
	const kept: WorldResource = { ...resource, data }
	const ids = new Set<string>()
	// Lifecycle 的引用都在自己裡面。
	if (resource.kind !== LIFECYCLE_RESOURCE_KIND) collectIds(data, ids)
	const found: Projected = { resource: kept, ids }
	known.set(mode, found)
	return found
}

/** 內容裡的全部 ID（值和欄位名稱都算，文字不算，`effect` 的 `set` 用名詞的 ID 當欄位名稱）；決策表的理由只給人讀，不沿它往下讀。 */
function collectIds(value: unknown, into: Set<string>): void {
	if (typeof value === 'string') {
		if (isUuidV7(value)) into.add(value)
	}
	else if (Array.isArray(value)) {
		for (const item of value) collectIds(item, into)
	}
	else if (isRecord(value)) {
		for (const [name, item] of Object.entries(value)) {
			if (name === 'why' || isText(name, value)) continue
			if (isUuidV7(name)) into.add(name)
			collectIds(item, into)
		}
	}
}

/** 一個 ID 在這個 Workspace 裡解析到的資源（每一種 `ExpressionWorld` 的查詢都算）。 */
function holdersOf(world: ExpressionWorld, id: string): readonly WorldResource[] {
	const found: (WorldResource | undefined)[] = ['noun', 'rule', 'operation', LIFECYCLE_RESOURCE_KIND, 'feature'].map(kind => world.resource(kind, id))
	const rules: (string | undefined)[] = [world.definition(id)?.rule, world.property(id)?.rule, world.decisionTable(id)?.rule, worldOutputs(world).get(id)?.table.rule]
	const holder = world.enumValue(id)?.holder
	if (holder?.kind === 'noun') found.push(world.resource('noun', holder.id))
	else if (holder?.kind === 'formula') rules.push(world.definition(holder.id)?.rule)
	else if (holder?.kind === 'decisionTable') rules.push(world.decisionTable(holder.id)?.rule)
	for (const rule of rules) if (rule !== undefined) found.push(world.resource('rule', rule))
	const operation = world.outcome(id)?.operation
	if (operation !== undefined) found.push(world.resource('operation', operation))
	return found.filter((item): item is WorldResource => item !== undefined)
}

const anchoredRules = new WeakMap<ExpressionWorld, ReadonlyMap<string, readonly WorldResource[]>>()

/** 錨在一個操作上的 Rule（不看種類、有沒有刪除）。 */
function rulesAnchoredOn(world: ExpressionWorld, operation: string): readonly WorldResource[] {
	let found = anchoredRules.get(world)
	if (!found) {
		const map = new Map<string, WorldResource[]>()
		for (const rule of world.rules()) {
			const operations = new Set((Array.isArray(rule.data.anchors) ? rule.data.anchors : []).flatMap(anchor => isRecord(anchor) && typeof anchor.operationId === 'string' ? [anchor.operationId] : []))
			for (const id of operations) map.set(id, [...map.get(id) ?? [], rule])
		}
		anchoredRules.set(world, found = map)
	}
	return found.get(operation) ?? []
}

function seedsOf(world: ExpressionWorld, subject: Exclude<ClaimSubject, { kind: 'replay' | 'stateClaim' }>): readonly WorldResource[] {
	const seeds = subject.kind === 'definition'
		? [world.resource('rule', world.definition(subject.id)?.rule ?? world.property(subject.id)?.rule ?? '')]
		: subject.kind === 'effect' || subject.kind === 'choice' || subject.kind === 'outcomeSelection' ? [world.resource('operation', subject.operation)]
			// 持有 ref 的名詞不一定讀得到：操作和它的 Rule 都沒有寫到它。
			: subject.kind === 'effectResult' ? [world.resource('operation', subject.operation), world.resource('noun', subject.noun)] : [world.resource('rule', subject.rule)]
	// 主張本身寫了 ID 的（邊界所在的定義、條件讀的名詞、一起編譯的下游定義）。
	const named = new Set<string>()
	if (subject.kind === 'boundary') collectIds(subject.missing, named)
	else if (subject.kind === 'condition') collectIds(subject.target, named)
	else if (subject.kind === 'expressionMutants') collectIds(subject.definitions, named)
	return [...new Set([...seeds, ...[...named].flatMap(id => holdersOf(world, id))].filter((item): item is WorldResource => item !== undefined))]
}

const colorings = new WeakMap<ExpressionWorld, Map<Scope, Colors>>()

/** 資源的顏色（`claim-labels.ts`）。一條 Rule 為了主張留下錨點時，顏色照樣不看錨點，同一個世界的主張換出來的 ID 才一致。 */
function colorsOf(world: ExpressionWorld, scope: Scope): Colors {
	let known = colorings.get(world)
	if (!known) colorings.set(world, known = new Map())
	let found = known.get(scope)
	if (!found) known.set(scope, found = new Colors({ dataOf: resource => project(resource, scope, false).resource.data, holderOf: id => holdersOf(world, id)[0], resources: world.resources }))
	return found
}

type Slice = Readonly<{ content: string; limits: ClaimLimits; resources: readonly WorldResource[]; labels: Labels }>
/** 同一個世界裡，從同樣的資源切出來的內容相同：一條 Rule 的好幾個主張只切一次（`from` 是從哪些資源出發）。從不同的資源出發、讀到的資源相同時也只換一次 ID（`kept`），例如一個操作改的每個名詞各有一個主張。 */
const slices = new WeakMap<ExpressionWorld, Readonly<{ from: Map<string, Slice>; kept: Map<string, Slice> }>>()

/** 切出一個主張讀得到的內容（見檔頭），和把結果換回原本的 ID 的 `labels`。 */
export function claimJob(world: ExpressionWorld, subject: ClaimSubject): Readonly<{ job: ClaimJob; labels: Labels }> {
	const { content, limits, resources, labels } = subject.kind === 'stateClaim' ? wholeOf(world) : sliceOf(world, subject)
	const asked: AskedSubject = subject.kind === 'stateClaim' ? askedState(labels, stateClaimQuestion(world, subject)) : labels.apply(subject)
	const name = JSON.stringify(asked)
	return { job: { key: `${content}:${name.length > 200 ? createHash('sha256').update(name).digest('hex') : name}`, content, subject: asked, limits, resources }, labels }
}

/** 有錯的東西不在規格裡的（例如另一條主張）不會牽連到，拿掉；留著會把原本的 ID 帶進鍵。 */
function askedState(labels: Labels, question: StateClaimQuestion): StateClaimQuestion {
	const invalid = question.invalid.map(id => [id, labels.apply(id)] as const).flatMap(([id, label]) => id === label ? [] : [label]).sort()
	return { ...labels.apply(question), invalid }
}

/** 狀態模型的主張讀的整份規格；一個世界的每條主張共用。 */
function wholeOf(world: ExpressionWorld): Slice {
	const known = knownOf(world).from
	const cached = known.get('state')
	const limits: ClaimLimits = { checks: activeCheckLimits(), guard: activeGuardLimits() }
	if (usable(cached, limits)) return cached
	const slice = cut(world, 'state', new Map(world.resources.filter(resource => STATE_KINDS.has(resource.kind)).map(resource => [resource, project(resource, 'state', false)])), limits)
	known.set('state', slice)
	return slice
}

const usable = (slice: Slice | undefined, { checks, guard }: ClaimLimits): slice is Slice => slice !== undefined && slice.limits.checks === checks && slice.limits.guard === guard

function knownOf(world: ExpressionWorld): Readonly<{ from: Map<string, Slice>; kept: Map<string, Slice> }> {
	let known = slices.get(world)
	if (!known) slices.set(world, known = { from: new Map(), kept: new Map() })
	return known
}

/** 留下來的資源換好 ID，算出鍵。 */
function cut(world: ExpressionWorld, scope: Scope, kept: ReadonlyMap<WorldResource, Projected>, limits: ClaimLimits): Slice {
	const labels = labelsOf(colorsOf(world, scope), new Map([...kept].map(([resource, projected]) => [resource, projected.resource.data])), scope === 'state')
	const resources = relabeled([...kept.values()].map(projected => projected.resource), labels)
	const content = createHash('sha256').update(JSON.stringify([CLAIM_CHECK_VERSION, EXPRESSION_UNICODE_VERSION, limits.checks.lifecycleWork, limits.checks.proofCases, limits.guard.combinations, limits.guard.work, resources.map(item => [item.kind, item.id, item.deleted, item.data])])).digest('hex')
	return { content, limits, resources, labels }
}

function sliceOf(world: ExpressionWorld, asked: Exclude<ClaimSubject, StateClaimSubject>): Slice {
	// 重放讀的和它重放的主張一樣。
	const subject = asked.kind === 'replay' ? asked.of : asked
	const scope: Scope = subject.kind === 'effect' || subject.kind === 'effectValues' || subject.kind === 'effectResult' || subject.kind === 'outcomeSelection' || subject.kind === 'invariant' || subject.kind === 'choice' ? 'conclusions' : 'definitions'
	const seeds = seedsOf(world, subject)
	// 決策表的操作欄、guard 看所在的 Rule 的錨點。
	const anchored = subject.kind === 'anchor' || subject.kind === 'tableMutants' ? subject.rule : undefined
	// 性質和錨點的 `assume` 讀的輸出照表算（D542）：表要看錨點才知道決定哪些操作的結果，少了錨點就編譯不了。
	const tables = subject.kind === 'anchor' || (subject.kind === 'definition' && world.property(subject.id) !== undefined)
	const limits: ClaimLimits = { checks: activeCheckLimits(), guard: activeGuardLimits() }
	const known = knownOf(world)
	const from = JSON.stringify([scope, anchored ?? null, tables, seeds.map(item => [item.kind, item.id])])
	const cached = known.from.get(from)
	if (usable(cached, limits)) return cached
	const kept = new Map<WorldResource, Projected>()
	const queue = [...seeds]
	while (queue.length > 0) {
		const resource = queue.pop()!
		if (kept.has(resource)) continue
		const projected = project(resource, scope, resource.kind === 'rule' && (resource.id === anchored || (tables && resource.data.decisionTable !== undefined)))
		kept.set(resource, projected)
		for (const id of projected.ids) queue.push(...holdersOf(world, id))
		if (scope === 'conclusions' && resource.kind === 'operation') queue.push(...rulesAnchoredOn(world, resource.id))
	}
	const reached = JSON.stringify([scope, anchored ?? null, tables, [...kept.keys()].map(item => `${item.kind} ${item.id}`).sort()])
	const same = known.kept.get(reached)
	if (usable(same, limits)) {
		known.from.set(from, same)
		return same
	}
	const slice = cut(world, scope, kept, limits)
	known.from.set(from, slice)
	known.kept.set(reached, slice)
	return slice
}
