import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord } from '../../domain/validation'
import type { DerivedIndex, IndexedResource, ValidationDiagnostic } from '../derived-index/index'
import { LIFECYCLE_RESOURCE_KIND } from './schema'

/**
 * 規格裡哪裡有 A、B 級的錯（17 §5.4〔共識：D563〕）：和主張有關的有錯時，狀態模型不往下查。這裡只把錯歸到資源和元素的 ID，和主張有沒有關由走狀態的那一邊看（`state-model/check-claim.ts` 的 `invalid`）。
 *
 * 一條 Rule 有錯時，它錨在哪些操作、Lifecycle 上也要標：條件錯到讀不出來時，走狀態的那一邊看不到有這個條件，只標 Rule 會當成沒有條件，說錯。公式和 Predicate 的錯另外標它自己；沒有讀到它、也沒有走到那些操作的主張
 * 不受影響。Scenario、範例資料和 Asset 的錯不算：走狀態不讀它們。
 */
export type SpecErrors = Readonly<{
	/** 對這一條主張來說有錯的 ID，和錯在哪裡。主張自己的錯記在它的 Rule 上。 */
	of: (rule: string, claim: string) => ReadonlyMap<string, readonly ValidationDiagnostic[]>
}>

const READ_KINDS: ReadonlySet<string> = new Set(['noun', 'rule', 'operation', LIFECYCLE_RESOURCE_KIND])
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
	const directories = index.config.contributors.filter(({ kind }) => READ_KINDS.has(kind)).map(({ directory }) => `${directory}/`)
	const shared = new Map<string, ValidationDiagnostic[]>()
	/** 不知道少了什麼的：讀不懂的檔案、超過索引的上限。每一條主張都算有關。 */
	const everywhere: ValidationDiagnostic[] = []
	const own = new Map<string, ValidationDiagnostic[]>()
	for (const diagnostic of diagnostics) {
		if (diagnostic.level !== 'error') continue
		const resource = diagnostic.file === undefined ? undefined : files.get(diagnostic.file)
		if (!resource) {
			if (diagnostic.file === undefined || directories.some(directory => diagnostic.file!.startsWith(directory))) everywhere.push(diagnostic)
			continue
		}
		if (!READ_KINDS.has(resource.kind)) continue
		const claim = resource.kind === 'rule' ? CLAIM_PATH.exec(diagnostic.path) : null
		if (claim) put(own, `${resource.id} ${claim[1] ?? ''}`, diagnostic)
		else for (const id of new Set(marked(index, resource, diagnostic.path))) put(shared, id, diagnostic)
	}
	return {
		of: (rule, claim) => {
			const mine = [...own.get(`${rule} ${claim}`) ?? [], ...own.get(`${rule} `) ?? [], ...everywhere]
			return mine.length === 0 ? shared : new Map([...shared, [rule, [...shared.get(rule) ?? [], ...mine]]])
		},
	}
}

function marked(index: DerivedIndex, resource: IndexedResource, path: string): readonly string[] {
	const elements = index.elementsIn(resource.id).filter(element => element.file === resource.file).map(element => element.id)
	if (resource.kind !== 'rule') return [resource.id, ...elements]
	if (path.startsWith('/expression/properties/')) return []
	const anchored = (Array.isArray(resource.data.anchors) ? resource.data.anchors : []).flatMap(anchor => isRecord(anchor) ? [anchor.operationId, anchor.lifecycleId].filter(isUuidV7) : [])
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
