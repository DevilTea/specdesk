import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord } from '../../domain/validation'
import type { DerivedIndex, IndexedResource } from '../derived-index/index'
import { FIXTURE_NOUN_FIELD, FIXTURE_RESOURCE_KIND } from '../fixtures/fixture'
import { anchorsOf, isNounAnchor, type NounAnchor } from './anchors'
import { examplesOf } from './examples'
import type { ExamplesAnalysis } from './examples-check'
import { fixtureValueIssues } from './fixture-noun'
import { indexWorld } from './index-contributors'
import type { StoredField } from './noun-type'
import { shapeField } from './shape-anchors'

/** 用到一個 `shape` 錨點的欄位、值也合形狀的範例：`fixtures` 是範例資料，`rows` 是例子列（照 Scenario 檔案和列的順序）。 */
export type ShapeSamples = Readonly<{
	anchor: NounAnchor
	/** `anchors` 裡的位置。 */
	index: number
	/** 每個欄位的名稱，和有沒有範例用到。 */
	fields: readonly Readonly<{ name: string; used: boolean }>[]
	fixtures: readonly string[]
	rows: readonly Readonly<{ scenarioId: string; row: string }>[]
}>

/** 一份合形狀的範例：`by` 是值裡欄位的寫法（範例資料用 `key`，例子列存 ID）。 */
type Sample = Readonly<{ value: unknown; by: 'id' | 'key'; fixture?: string; row?: ShapeSamples['rows'][number] }>

/** 這個值裡有沒有這條路徑的欄位（清單裡有一筆有就算）。 */
function uses(value: unknown, path: readonly StoredField[], by: 'id' | 'key'): boolean {
	if (Array.isArray(value) && path.length > 0) return value.some(item => uses(item, path, by))
	const [field, ...rest] = path
	if (!field) return true
	return isRecord(value) && Object.hasOwn(value, field[by]) && uses(value[field[by]], rest, by)
}

/** 每個名詞的合形狀的範例。`analyses` 是例子表的檢查結果（以 Scenario ID 為 key，`coverage.ts`）：有 error 的那一格不算。 */
function samplesByNoun(index: DerivedIndex, analyses: ReadonlyMap<string, ExamplesAnalysis>, wanted: ReadonlySet<string>): ReadonlyMap<string, readonly Sample[]> {
	const world = indexWorld(index)
	const found = new Map<string, Sample[]>()
	const fixtures = new Map<string, Readonly<{ noun: string; value: unknown }>>()
	const add = (noun: string, sample: Sample) => {
		const list = found.get(noun)
		if (list) list.push(sample)
		else found.set(noun, [sample])
	}
	for (const resource of index.resources) {
		const nounId = resource.data[FIXTURE_NOUN_FIELD]
		if (resource.kind !== FIXTURE_RESOURCE_KIND || resource.deleted || fixtures.has(resource.id) || typeof nounId !== 'string' || !wanted.has(nounId)) continue
		const type = world.noun(nounId)?.type
		if (!type || fixtureValueIssues(type, resource.data.value, world.universe, world.lists, { id: nounId, key: world.keyOf(nounId) ?? nounId }).length > 0) continue
		fixtures.set(resource.id, { noun: nounId, value: resource.data.value })
		add(nounId, { value: resource.data.value, by: 'key', fixture: resource.id })
	}
	const nounOf = (source: Readonly<Record<string, unknown>>): string | undefined => {
		if (typeof source.noun === 'string') return source.noun
		if (typeof source.after === 'string') return source.after
		// 公式的型別沿用名詞（`{ noun }`）時，預期值也是那個形狀。
		const type = typeof source.formula === 'string' ? world.definition(source.formula)?.element.formula?.type as unknown : undefined
		return isRecord(type) && typeof type.noun === 'string' ? type.noun : undefined
	}
	const seen = new Set<string>()
	for (const resource of index.resources) {
		if (resource.kind !== 'scenario' || resource.deleted || seen.has(resource.id)) continue
		seen.add(resource.id)
		const [examples, analysis] = [examplesOf(resource.data), analyses.get(resource.id)]
		if (!examples || !analysis) continue
		// 有 error 的格子：`/examples/rows/<列>/values|expect/<欄>`，不管錯在格子裡的哪一層。
		const broken = new Set(analysis.findings.filter(finding => finding.level === 'error').map(finding => finding.path.split('/').slice(0, 6).join('/')))
		for (const [field, columns] of [['values', examples.inputs], ['expect', examples.expects]] as const) {
			for (const column of columns) {
				const noun = nounOf(column.source)
				if (noun === undefined || !wanted.has(noun)) continue
				for (const [position, row] of examples.rows.entries()) {
					const value: unknown = row[field][column.id]
					if (value === undefined || value === null || broken.has(`/examples/rows/${position}/${field}/${column.id}`)) continue
					const from = { scenarioId: resource.id, row: row.id }
					if (isRecord(value) && typeof value.fixture === 'string') {
						const fixture = fixtures.get(value.fixture)
						if (fixture?.noun === noun) add(noun, { value: fixture.value, by: 'key', row: from })
					}
					else add(noun, { value, by: 'id', row: from })
				}
			}
		}
	}
	return found
}

/** 一條 Rule 的 `shape` 錨點和用到它們的範例。 */
export type ShapeSampleIndex = (rule: IndexedResource) => readonly ShapeSamples[]

/** 整份索引的 `shape` 錨點用到的範例；沒有這種錨點時不讀範例。 */
export function shapeSamples(index: DerivedIndex, analyses: ReadonlyMap<string, ExamplesAnalysis>): ShapeSampleIndex {
	const world = indexWorld(index)
	const wanted = new Set<string>()
	for (const resource of index.resources) if (resource.kind === 'rule' && isUuidV7(resource.id)) for (const anchor of anchorsOf(resource.data)) if (isNounAnchor(anchor)) wanted.add(anchor.nounId)
	const samples = wanted.size === 0 ? new Map<string, readonly Sample[]>() : samplesByNoun(index, analyses, wanted)
	return rule => anchorsOf(rule.data).flatMap((anchor, position): readonly ShapeSamples[] => {
		const noun = isNounAnchor(anchor) ? world.noun(anchor.nounId) : undefined
		if (!isNounAnchor(anchor) || !noun || noun.deleted) return []
		const paths = anchor.fields.map(path => shapeField(noun.type, path))
		// 指到不存在的欄位：不是依據（validate 的 `anchor.field_missing`）。
		if (paths.includes(undefined)) return []
		const all = samples.get(anchor.nounId) ?? []
		const using = all.filter(sample => paths.some(path => uses(sample.value, path!, sample.by)))
		const rows = new Map(using.flatMap(sample => sample.row ? [[`${sample.row.scenarioId}\u0000${sample.row.row}`, sample.row] as const] : []))
		return [{
			anchor,
			index: position,
			fields: paths.map(path => ({ name: path!.map(field => field.key).join('.'), used: using.some(sample => uses(sample.value, path!, sample.by)) })),
			fixtures: [...new Set(using.flatMap(sample => sample.fixture === undefined ? [] : [sample.fixture]))],
			rows: [...rows.values()],
		}]
	})
}
