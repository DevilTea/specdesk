import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord } from '../../domain/validation'
import type { DerivedIndex, IndexedResource } from '../derived-index/index'
import { FIXTURE_NOUN_FIELD, FIXTURE_RESOURCE_KIND } from '../fixtures/fixture'
import { anchorsOf, isNounAnchor, type NounAnchor } from './anchors'
import { examplesOf } from './examples'
import { breather } from './breather'
import type { ExamplesAnalysis } from './examples-check'
import { storedToSchemaValue } from './examples-columns'
import { fixtureValueCheck } from './fixture-noun'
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

/** 一份合形狀的範例：值照範例資料的寫法（欄位用 `key`）。 */
type Sample = Readonly<{ value: unknown; fixture?: string; row?: ShapeSamples['rows'][number] }>

/** 這個值裡有沒有這條路徑的欄位（清單裡有一筆有就算）。 */
function uses(value: unknown, path: readonly StoredField[]): boolean {
	if (Array.isArray(value) && path.length > 0) return value.some(item => uses(item, path))
	const [field, ...rest] = path
	if (!field) return true
	return isRecord(value) && Object.hasOwn(value, field.key) && uses(value[field.key], rest)
}

/**
 * 每個名詞的合形狀的範例。範例資料和例子列的值（包括預期值）都用範例資料的檢查（型別、範圍、識別值重複，`fixture-noun.ts`），例子表自己沒檢查到的
 * 格子（那一欄不能用）也一樣；`analyses` 是例子表的檢查結果（以 Scenario ID 為 key，`coverage.ts`）：有 error 的那一格不算。
 */
async function samplesByNoun(index: DerivedIndex, analyses: ReadonlyMap<string, ExamplesAnalysis>, wanted: ReadonlySet<string>): Promise<ReadonlyMap<string, readonly Sample[]>> {
	const world = indexWorld(index)
	const breathe = breather()
	const checks = new Map<string, ReturnType<typeof fixtureValueCheck> | undefined>()
	const fits = (noun: string, value: unknown): boolean => {
		if (!checks.has(noun)) {
			const type = world.noun(noun)?.type
			checks.set(noun, type && fixtureValueCheck(type, world.universe, world.lists, { id: noun, key: world.keyOf(noun) ?? noun }))
		}
		return checks.get(noun)?.(value).length === 0
	}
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
		await breathe()
		if (!fits(nounId, resource.data.value)) continue
		fixtures.set(resource.id, { noun: nounId, value: resource.data.value })
		add(nounId, { value: resource.data.value, fixture: resource.id })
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
				const type = world.noun(noun)?.type
				if (!type) continue
				for (const [position, row] of examples.rows.entries()) {
					await breathe()
					const value: unknown = row[field][column.id]
					if (value === undefined || value === null || broken.has(`/examples/rows/${position}/${field}/${column.id}`)) continue
					const from = { scenarioId: resource.id, row: row.id }
					if (isRecord(value) && typeof value.fixture === 'string') {
						const fixture = fixtures.get(value.fixture)
						if (fixture?.noun === noun) add(noun, { value: fixture.value, row: from })
					}
					else {
						const written = storedToSchemaValue(value, type, world.universe, world.lists)
						if (fits(noun, written)) add(noun, { value: written, row: from })
					}
				}
			}
		}
	}
	return found
}

/** 一條 Rule 的 `shape` 錨點和用到它們的範例。 */
export type ShapeSampleIndex = (rule: IndexedResource) => readonly ShapeSamples[]

const found = new WeakMap<ReadonlyMap<string, ExamplesAnalysis>, Promise<ReadonlyMap<string, readonly Sample[]>>>()

/** 整份索引的 `shape` 錨點用到的範例；沒有這種錨點時不讀範例。範例的檢查每份例子表的結果（一份索引一份，`coverage.ts`）算一次。 */
export async function shapeSamples(index: DerivedIndex, analyses: ReadonlyMap<string, ExamplesAnalysis>): Promise<ShapeSampleIndex> {
	const world = indexWorld(index)
	const wanted = new Set<string>()
	for (const resource of index.resources) if (resource.kind === 'rule' && isUuidV7(resource.id)) for (const anchor of anchorsOf(resource.data)) if (isNounAnchor(anchor)) wanted.add(anchor.nounId)
	let pending = found.get(analyses)
	if (!pending) {
		pending = wanted.size === 0 ? Promise.resolve(new Map()) : samplesByNoun(index, analyses, wanted)
		found.set(analyses, pending)
		pending.catch(() => found.delete(analyses))
	}
	const samples = await pending
	return rule => anchorsOf(rule.data).flatMap((anchor, position): readonly ShapeSamples[] => {
		const noun = isNounAnchor(anchor) ? world.noun(anchor.nounId) : undefined
		if (!isNounAnchor(anchor) || !noun || noun.deleted) return []
		const paths = anchor.fields.map(path => shapeField(noun.type, path))
		// 指到不存在的欄位：不是依據（validate 的 `anchor.field_missing`）。
		if (paths.includes(undefined)) return []
		const all = samples.get(anchor.nounId) ?? []
		const using = all.filter(sample => paths.some(path => uses(sample.value, path!)))
		const rows = new Map(using.flatMap(sample => sample.row ? [[`${sample.row.scenarioId}\u0000${sample.row.row}`, sample.row] as const] : []))
		return [{
			anchor,
			index: position,
			fields: paths.map(path => ({ name: path!.map(field => field.key).join('.'), used: using.some(sample => uses(sample.value, path!)) })),
			fixtures: [...new Set(using.flatMap(sample => sample.fixture === undefined ? [] : [sample.fixture]))],
			rows: [...rows.values()],
		}]
	})
}
