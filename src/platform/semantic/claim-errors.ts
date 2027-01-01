import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord } from '../../domain/validation'
import { ASSET_DIRECTORY } from '../../persistence/assets'
import type { DerivedIndex, IndexedResource, ValidationDiagnostic } from '../derived-index/index'
import { STATE_UNREAD_FIELDS } from './claim-slice'
import { operationOutcomes, outcomeRepaired } from './operation'
import { LIFECYCLE_RESOURCE_KIND } from './schema'

/**
 * 規格裡哪裡有 A、B 級的錯（17 §5.4〔共識：D563〕）：和主張有關的有錯時，狀態模型不往下查。這裡只把錯歸到資源和元素的 ID，和主張有沒有關由走狀態的那一邊看（`state-model/check-claim.ts` 的 `invalid`）。
 *
 * - **一條 Rule 有錯時**，它錨在哪些操作、Lifecycle 上也要標：條件錯到讀不出來時，走狀態的那一邊看不到有這個條件，只標 Rule 會當成沒有條件，說錯。公式和 Predicate 的錯另外標它自己；沒有讀到它、也沒有走到那些操作的
 *   主張不受影響。
 * - **看不出和哪些主張有關的，當成和每一條都有關**〔共識：D591〕，不然牽連的那一條看不到它，照樣說錯：檔案在、但是沒有讀進來的（讀不懂、不合版面、超過索引的上限）；Rule 讀不出錨在哪裡；操作讀不出改到哪些名詞、
 *   觸發或建立哪一份 Lifecycle；放在別種資料夾裡的 Rule 和操作。
 * - **不算的**：切片拿掉的欄位（文字、追溯，`claim-slice.ts` 的 {@link STATE_UNREAD_FIELDS}）的錯，和 Scenario、範例資料、Asset 的錯，走狀態不讀它們。已刪除的 Rule 和操作不影響別人，只標它自己。
 */
export type SpecErrors = Readonly<{
	/** 對這一條主張來說有錯的 ID，和錯在哪裡。主張自己的錯記在它的 Rule 上。 */
	of: (rule: string, claim: string) => ReadonlyMap<string, readonly ValidationDiagnostic[]>
	/** {@link of} 的 ID：問這一條主張時帶的 `invalid`。 */
	ids: (rule: string, claim: string) => readonly string[]
}>

/** 有錯時要看的種類。Feature 只看刪除標記，讀得進來就夠了。 */
const READ_KINDS: ReadonlySet<string> = new Set(['noun', 'rule', 'operation', LIFECYCLE_RESOURCE_KIND])
/** 檔案沒有讀進來時要算的種類。 */
const FILED_KINDS: ReadonlySet<string> = new Set([...READ_KINDS, 'feature'])
const OFF_LAYOUT = 'validation.off_layout_file'
const UNKNOWN_FIELD = 'semantic.unknown_field'
const CLAIM_PATH = /^\/expression\/claims(?:\/([^/]+))?/u
const DEFINITION_PATH = /^\/expression\/(?:formulas|predicates)\/([^/]+)/u

const known = new WeakMap<DerivedIndex, Readonly<{ diagnostics: readonly ValidationDiagnostic[]; errors: SpecErrors }>>()

/** `diagnostics` 是這份索引不是主張的診斷。 */
export function specErrors(index: DerivedIndex, diagnostics: readonly ValidationDiagnostic[]): SpecErrors {
	const cached = known.get(index)
	if (cached?.diagnostics === diagnostics) return cached.errors
	const errors = collect(index, diagnostics)
	known.set(index, { diagnostics, errors })
	return errors
}

function collect(index: DerivedIndex, diagnostics: readonly ValidationDiagnostic[]): SpecErrors {
	const files = new Map(index.resources.map(resource => [resource.file, resource]))
	const directories = index.config.contributors.filter(({ kind }) => FILED_KINDS.has(kind)).map(({ directory }) => `${directory}/`)
	const shared = new Map<string, ValidationDiagnostic[]>()
	/** 看不出和哪些主張有關的（檔頭）。 */
	const everywhere: ValidationDiagnostic[] = []
	const own = new Map<string, ValidationDiagnostic[]>()
	for (const diagnostic of diagnostics) {
		if (diagnostic.level !== 'error') continue
		const resource = diagnostic.file === undefined ? undefined : files.get(diagnostic.file)
		if (!resource) {
			// 不合版面的可能本來是任何一種，只有 Asset 的資料夾不放規格。
			if (diagnostic.file === undefined || (diagnostic.code === OFF_LAYOUT ? !diagnostic.file.startsWith(`${ASSET_DIRECTORY}/`) : directories.some(directory => diagnostic.file!.startsWith(directory)))) everywhere.push(diagnostic)
			continue
		}
		if (!resource.deleted && misfiled(resource)) everywhere.push(diagnostic)
		if (!READ_KINDS.has(resource.kind) || STATE_UNREAD_FIELDS[resource.kind]!.includes(diagnostic.path.split('/')[1] ?? '')) continue
		const claim = resource.kind === 'rule' ? CLAIM_PATH.exec(diagnostic.path) : null
		if (claim) put(own, `${resource.id} ${claim[1] ?? ''}`, diagnostic)
		else {
			if (unplaced(index, resource, diagnostic)) everywhere.push(diagnostic)
			for (const id of new Set(marked(index, resource, diagnostic.path))) put(shared, id, diagnostic)
		}
	}
	const of: SpecErrors['of'] = (rule, claim) => {
		const mine = [...own.get(`${rule} ${claim}`) ?? [], ...own.get(`${rule} `) ?? [], ...everywhere]
		return mine.length === 0 ? shared : new Map([...shared, [rule, [...shared.get(rule) ?? [], ...mine]]])
	}
	return { of, ids: (rule, claim) => [...of(rule, claim).keys()] }
}

/** 放在別種資料夾裡的 Rule 或操作：照資料夾讀成別種，沒有人指到它，看不出少了它。別種資源少了時，指到它的地方會有錯。 */
function misfiled({ kind, data }: IndexedResource): boolean {
	return (kind !== 'rule' && Object.hasOwn(data, 'anchors')) || (kind !== 'operation' && Object.hasOwn(data, 'outcomes'))
}

/** 有錯的 Rule 讀不出錨在哪裡，或有錯的操作讀不出碰到什麼。 */
function unplaced(index: DerivedIndex, resource: IndexedResource, { code, path }: ValidationDiagnostic): boolean {
	if (index.resolve(resource.id).every(node => node.deleted)) return false
	// 可能是寫錯名稱的 `anchors`、`events`、`creates`。
	if (code === UNKNOWN_FIELD && (resource.kind === 'rule' ? /^\/[^/]+$/u : resource.kind === 'operation' ? /^\/(?:outcomes\/\d+\/)?[^/]+$/u : /^$/u).test(path)) return true
	const names = (id: unknown, kind: string) => isUuidV7(id) && index.resolve(id).some(node => node.kind === kind)
	if (resource.kind === 'operation') {
		const { outcomes: raw } = resource.data
		const outcomes = operationOutcomes(resource.data)
		if (!Array.isArray(raw) || raw.length === 0 || outcomes.length !== raw.length) return true
		return !outcomes.every((outcome) => {
			const { changes, choices, events, creates } = outcome
			// 寫了空的 `choices`、`events`（不合法）：看不出原本有沒有東西。
			return !outcomeRepaired(outcome) && choices?.length !== 0 && events?.length !== 0
				&& [...changes, ...(choices ?? []).map(({ noun }) => noun)].every(noun => names(noun, 'noun'))
				&& [...(events ?? []).map(({ lifecycleId }) => lifecycleId), ...(creates === undefined ? [] : [creates])].every(lifecycle => names(lifecycle, LIFECYCLE_RESOURCE_KIND))
		})
	}
	if (resource.kind !== 'rule') return false
	const { anchors, expression, decisionTable } = resource.data
	// 沒有錨點的 Rule 只給別人引用；寫了 `effect` 或 guard 的一定要有。
	if (anchors === undefined) return (isRecord(expression) && Object.hasOwn(expression, 'effects')) || (isRecord(decisionTable) && Object.hasOwn(decisionTable, 'guards'))
	return !Array.isArray(anchors) || anchors.length === 0 || !anchors.every(anchor => isRecord(anchor) && (names(anchor.operationId, 'operation') || names(anchor.lifecycleId, LIFECYCLE_RESOURCE_KIND) || names(anchor.nounId, 'noun')))
}

function marked(index: DerivedIndex, resource: IndexedResource, path: string): readonly string[] {
	const elements = index.elementsIn(resource.id).filter(element => element.file === resource.file).map(element => element.id)
	if (resource.kind !== 'rule') return [resource.id, ...elements]
	if (path.startsWith('/expression/properties/')) return []
	const gone = index.resolve(resource.id).every(node => node.deleted)
	const anchored = gone ? [] : (Array.isArray(resource.data.anchors) ? resource.data.anchors : []).flatMap(anchor => isRecord(anchor) ? [anchor.operationId, anchor.lifecycleId].filter(isUuidV7) : [])
	const definition = DEFINITION_PATH.exec(path)?.[1]
	if (isUuidV7(definition)) return [definition, ...anchored]
	if (/^\/(?:anchors|expression\/effects)(?:\/|$)/u.test(path)) return anchored
	const { decisionTable } = resource.data
	const table = isRecord(decisionTable) && isUuidV7(decisionTable.id) ? [decisionTable.id] : []
	return path.startsWith('/decisionTable') ? [...table, ...anchored] : [resource.id, ...table, ...elements, ...anchored]
}

function put(map: Map<string, ValidationDiagnostic[]>, key: string, diagnostic: ValidationDiagnostic): void {
	const found = map.get(key)
	if (found) found.push(diagnostic)
	else map.set(key, [diagnostic])
}
