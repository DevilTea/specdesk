import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { isRecord, type JsonObject, type JsonValue } from '../src/domain/validation'
import { claimInSlice, claimWorld } from '../src/platform/semantic/claim-job'
import { claimJob, type ClaimSubject } from '../src/platform/semantic/claim-slice'
import { ExpressionWorld, type WorldResource } from '../src/platform/semantic/expression-world'
import { answerStateClaim, askedClaim, readStateClaim, type StateClaimQuestion } from '../src/platform/semantic/state-claim'
import { checkClaim, type ClaimAnswer } from '../src/platform/semantic/state-model/check-claim'
import { constructsUsed } from '../src/platform/semantic/state-model/constructs'
import { relevantTo } from '../src/platform/semantic/state-model/relevant'
import { randomClaims } from './support/random-claims'
import { rng } from './support/random-spec'
import { type Chapter, chapterOperations } from './support/real-claims'
import { reissued } from './support/reissued'
import { claimSpace, type ClaimSpace, does, happens, n, NATURAL, number, plus, SYSTEM } from './support/state-claim'
import { cmp, int, type Json, noun, rule } from './support/state-model'

// 狀態模型的主張交給背景算的內容（D499，計畫 4a (3)；`claim-slice.ts` 的 `state`）。驗收：
// (S1) 只拿切出來的內容算，結論、限定和原因和拿整份規格算相同：真實規格的 31 條主張，和隨機的規格。
// (S2) 走狀態時讀不到拿掉的欄位和資源（讀到就丟錯），所以沒有少放。
// (S3) 名詞、操作、Lifecycle、Rule、Feature 的任何一處改了，鍵就不同；只改文字、追溯、別條主張、Scenario 時不變。
// (S4) 全部的 ID 重新產生之後，鍵不變，結果換回來之後也相同。

vi.setConfig({ testTimeout: 180_000 })

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
const { chapters, build } = await import('../docs/research/2026-12-23-state-model-spike/product/owners.mjs') as { chapters: readonly Chapter[]; build: (chapter: Chapter) => readonly Readonly<{ kind: string; data: Record<string, unknown> }>[] }

const subjectOf = (space: ClaimSpace, key: string, invalid: readonly string[] = []) => ({ kind: 'stateClaim' as const, rule: space.id('claims'), claim: space.claim(key).id, invalid })
const keyOf = (resources: readonly WorldResource[], subject: ClaimSubject) => claimJob(new ExpressionWorld(resources), subject).job.key

const LIMITS = { maxTime: 20_000, maxStates: 20_000 }
/** 沒有對照過的寫法在產品裡一律是沒有查完；這裡全部當成對照過，才比得到走狀態的結論。 */
const everything = (world: ExpressionWorld, ...[claim, rule]: [ReturnType<typeof askedClaim>, string]) => ({ ...LIMITS, compared: new Set(constructsUsed(world, relevantTo(world, claim), claim, rule).keys()) })
const whole = (space: ClaimSpace, key: string): ClaimAnswer => checkClaim(space.world, space.claim(key), space.id('claims'), everything(space.world, space.claim(key), space.id('claims')))
/** 和 worker 一樣：問題和答案都複製過。 */
function sliced(world: ExpressionWorld, subject: ClaimSubject): ClaimAnswer {
	const { job, labels } = claimJob(world, subject)
	const sent = structuredClone(job)
	const question = sent.subject as StateClaimQuestion
	const own = claimWorld(sent)
	return readStateClaim(labels.revert(structuredClone(answerStateClaim(own, question, everything(own, askedClaim(question), question.rule)))))
}
const ordered = (value: unknown): unknown => Array.isArray(value) ? value.map(ordered) : isRecord(value) ? Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a < b ? -1 : 1).map(([key, item]) => [key, Array.isArray(item) ? item.map(ordered).map(each => JSON.stringify(each)).sort() : ordered(item)])) : value
const texts = (items: readonly unknown[]) => items.map(item => JSON.stringify(ordered(item))).sort()
/** 結論、限定和原因；反例選哪一條隨順序，不比。 */
const gist = (answer: ClaimAnswer) => ({ status: answer.status, ...(answer.status === 'undecided' ? { reasons: texts(answer.reasons) } : { vacuous: answer.vacuous }), ...(answer.status === 'holds' ? { limits: texts(answer.limits) } : {}) })

describe('切出來的內容和整份規格的結論相同（S1）', () => {
	it.each(chapters.slice(0, 6).map(chapter => [chapter.name, chapter] as const))('真實的主張：%s', async (_, chapter) => {
		const { operations, claims } = chapterOperations(chapter, build)
		const space = await claimSpace(cleanup, operations, claims)
		for (const key of Object.keys(claims)) {
			const found = gist(whole(space, key))
			expect([key, found.status]).toEqual([key, key === 'b2' ? 'fails' : 'holds'])
			expect([key, gist(sliced(space.world, subjectOf(space, key)))]).toEqual([key, found])
		}
	})

	const FIRST = Number(process.env.SPECDESK_TEST_SEED ?? 1)
	const COUNT = Number(process.env.SPECDESK_TEST_COUNT ?? 6)
	it(`隨機的規格：種子 ${FIRST} 開始的 ${COUNT} 份`, async () => {
		const counts: Record<string, number> = {}
		for (let seed = FIRST; seed < FIRST + COUNT; seed++) {
			const spec = randomClaims(rng(seed))
			const space = await claimSpace(cleanup, spec.operations, Object.fromEntries(spec.claims.map((claim, index) => [`c${index}`, claim.json])))
			for (const index of spec.claims.keys()) {
				const found = gist(whole(space, `c${index}`))
				counts[found.status] = (counts[found.status] ?? 0) + 1
				expect([seed, index, gist(sliced(space.world, subjectOf(space, `c${index}`)))]).toEqual([seed, index, found])
			}
		}
		for (const status of ['holds', 'fails']) expect(counts[status], status).toBeGreaterThan(0)
	})
})

/** 讀到就丟錯的欄位；列得到名稱（`Object.keys`），拿值才算讀到。 */
const trap = (holder: Record<string, unknown>, field: string, what: string) => Object.hasOwn(holder, field) && Object.defineProperty(holder, field, { enumerable: true, get: () => { throw new Error(`走狀態讀到 ${what}`) } })
const LEFT_OUT: Readonly<Record<string, readonly string[]>> = {
	rule: ['statement', 'notes', 'rank', 'derivedFrom', 'constrains', 'normalizationNotNeeded', 'decisionTableExample'],
	noun: ['title', 'definition', 'notes', 'derivedFrom'],
	operation: ['title', 'notes', 'derivedFrom'],
	lifecycle: ['derivedFrom'],
}

describe('拿掉的都讀不到（S2）', () => {
	it('欄位、別條主張、Scenario', async () => {
		let asked = 0
		const check = (space: ClaimSpace, keys: readonly string[]) => {
			const resources = space.world.resources.map((resource) => {
				const data = structuredClone(resource.data) as Record<string, unknown>
				for (const field of LEFT_OUT[resource.kind] ?? []) trap(data, field, `${resource.kind}.${field}`)
				if (isRecord(data.expression)) trap(data.expression as Record<string, unknown>, 'claims', 'rule.expression.claims')
				return { ...resource, data: data as JsonObject }
			})
			const scenario = { kind: 'scenario', id: '01900000-0000-7000-8000-000000000001', deleted: false, get data(): JsonObject { throw new Error('走狀態讀到 Scenario') } }
			const world = new ExpressionWorld([...resources, scenario])
			for (const key of keys) {
				const claim = space.claim(key)
				expect(checkClaim(world, claim, space.id('claims'), everything(world, claim, space.id('claims'))).status).toMatch(/holds|fails|undecided/u)
				asked++
			}
		}
		for (const chapter of [1, 3, 4, 5].map(at => chapters[at]!)) {
			const { operations, claims } = chapterOperations(chapter, build)
			check(await claimSpace(cleanup, operations, claims), Object.keys(claims))
		}
		for (let seed = 101; seed < 107; seed++) {
			const spec = randomClaims(rng(seed))
			check(await claimSpace(cleanup, spec.operations, Object.fromEntries(spec.claims.map((claim, index) => [`c${index}`, claim.json]))), spec.claims.map((_, index) => `c${index}`))
		}
		expect(asked).toBeGreaterThan(25)
	})
})

/** 內容裡每一個位置：改掉它（文字多一個字、布林反過來、陣列和物件拿掉它）的那一份。 */
function* changes(value: JsonValue, path: readonly (string | number)[] = []): Generator<readonly [readonly (string | number)[], JsonValue | undefined]> {
	if (path.length > 0) yield [path, typeof value === 'string' ? `${value}z` : typeof value === 'boolean' ? !value : undefined]
	if (Array.isArray(value)) for (const [index, item] of value.entries()) yield* changes(item, [...path, index])
	else if (isRecord(value)) for (const [key, item] of Object.entries(value)) yield* changes(item as JsonValue, [...path, key])
}
function changed(data: JsonObject, path: readonly (string | number)[], to: JsonValue | undefined): JsonObject {
	const copy = structuredClone(data) as Record<string | number, unknown>
	const holder = path.slice(0, -1).reduce<Record<string | number, unknown>>((at, step) => at[step] as Record<string | number, unknown>, copy)
	if (to !== undefined) holder[path.at(-1)!] = to
	else if (Array.isArray(holder)) holder.splice(path.at(-1) as number, 1)
	else delete holder[path.at(-1)!]
	return copy as JsonObject
}

describe('鍵（S3、S4）', () => {
	it('改了名詞、操作、Lifecycle、Rule 的任何一處，鍵就不同；拿掉的欄位不影響', async () => {
		const chapter = chapters[1]!
		const { operations, claims } = chapterOperations(chapter, build)
		const space = await claimSpace(cleanup, operations, claims)
		const { resources } = space.world
		const subject = subjectOf(space, Object.keys(claims)[0]!)
		const before = keyOf(resources, subject)
		const seen = { same: 0, different: 0 }
		for (const [at, resource] of resources.entries()) {
			const swap = (next: Partial<WorldResource>) => keyOf(resources.map((item, index) => index === at ? { ...item, ...next } : item), subject)
			expect(swap({ deleted: true }), `${resource.kind} 刪除`).not.toBe(before)
			if (resource.kind === 'feature') continue
			for (const [path, to] of changes(resource.data)) {
				const unread = LEFT_OUT[resource.kind]!.includes(String(path[0])) || (path[0] === 'expression' && path[1] === 'claims')
				// 問的那一條在問題裡，另外測。
				if (resource.id === subject.rule && path[0] === 'expression' && (path.length < 3 || path[2] === subject.claim)) continue
				expect(swap({ data: changed(resource.data, path, to) }) === before, `${resource.kind} ${path.join('/')}`).toBe(unread)
				seen[unread ? 'same' : 'different']++
			}
		}
		expect(seen.different).toBeGreaterThan(300)
		expect(seen.same).toBeGreaterThan(30)
		// 少一份、多一份。
		for (const [at, resource] of resources.entries()) if (resource.id !== subject.rule) expect(keyOf(resources.filter((_, index) => index !== at), subject), resource.kind).not.toBe(before)
		const more = { kind: 'noun', id: '01900000-0000-7000-8000-000000000001', deleted: false, data: { key: 'unrelated', type: { type: 'boolean' } } }
		expect(keyOf([...resources, more], subject)).not.toBe(before)
		for (const kind of ['scenario', 'fixture', 'story']) expect(keyOf([...resources, { ...more, kind }], subject), kind).toBe(before)
	})

	it('問題的內容改了就不同；名稱和標題不算', async () => {
		const space = await claimSpace(cleanup, [number('a', 0), number('b', 0), ...does('add', { a: plus('a', 1) })], {
			c: { kind: 'invariant', title: '標題', assert: cmp('lte', n('a'), int(3)) },
			d: { kind: 'invariant', assert: cmp('lte', n('b'), int(3)) },
		})
		const { resources } = space.world
		const subject = subjectOf(space, 'c')
		const before = keyOf(resources, subject)
		const edited = (edit: (claim: Record<string, unknown>) => void) => keyOf(resources.map((resource) => {
			if (resource.id !== subject.rule) return resource
			const data = structuredClone(resource.data) as { expression: { claims: Record<string, Record<string, unknown>> } }
			edit(data.expression.claims[subject.claim]!)
			return { ...resource, data: data as unknown as JsonObject }
		}), subject)
		expect(edited((claim) => { claim.title = '別的' })).toBe(before)
		expect(edited((claim) => { claim.key = 'other' })).toBe(before)
		expect(edited((claim) => { claim.kind = 'reachability' })).not.toBe(before)
		expect(edited((claim) => { (claim.assert as { args: unknown[] }).args[1] = int(4) })).not.toBe(before)
		expect(keyOf(resources, subjectOf(space, 'd'))).not.toBe(before)
		// 有錯的：規格裡的才算，順序和重複不算。
		const [a, b] = [space.id('a'), space.id('b')]
		expect(keyOf(resources, subjectOf(space, 'c', [a]))).not.toBe(before)
		expect(keyOf(resources, subjectOf(space, 'c', [b, a, a]))).toBe(keyOf(resources, subjectOf(space, 'c', [a, b])))
		expect(keyOf(resources, subjectOf(space, 'c', ['01900000-0000-7000-8000-000000000001']))).toBe(before)
	})

	it('全部的 ID 換過之後，鍵和換回來的結果都相同', async () => {
		const chapter = chapters[1]!
		const { operations, claims } = chapterOperations(chapter, build)
		const space = await claimSpace(cleanup, operations, claims)
		const other = reissued(space.world.resources, 7)
		const world = new ExpressionWorld(other.resources)
		for (const key of Object.keys(claims)) {
			const subject = subjectOf(space, key)
			const renewed = other.renew(subject)
			expect(claimJob(world, renewed).job.key, key).toBe(claimJob(space.world, subject).job.key)
			expect(other.back(shown(sliced(world, renewed))), key).toEqual(shown(sliced(space.world, subject)))
		}
	})

	it('長得一樣的名詞很多時，整份規格也切得快', () => {
		const id = (at: number) => `01900000-0000-7000-8000-${String(at).padStart(12, '0')}`
		const claim = { key: 'c', kind: 'invariant', assert: cmp('lte', { noun: id(1000) }, int(3)) }
		const world = new ExpressionWorld([
			{ kind: 'rule', id: id(1), deleted: false, data: { parent: id(2), expression: { claims: { [id(3)]: claim } } } as unknown as JsonObject },
			...Array.from({ length: 2000 }, (_, at) => ({ kind: 'noun', id: id(1000 + at), deleted: false, data: { key: `n${at}`, type: { type: 'boolean' } } })),
		])
		const started = performance.now()
		expect(claimJob(world, { kind: 'stateClaim', rule: id(1), claim: id(3) }).job.resources).toHaveLength(2001)
		// 一次只分一個時要好幾分鐘；平常不到一秒。
		expect(performance.now() - started).toBeLessThan(20_000)
	})
})

/** `Map` 寫成陣列才比得了。 */
const shown = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (_, item: unknown) => item instanceof Map ? [...item] : item))

describe('答案', () => {
	it('反例的名稱換回原本的 ID，不知道的值照樣認得', async () => {
		const space = await claimSpace(cleanup, [number('a', 0), noun('limit', NATURAL, { ...SYSTEM, outside: 'fixed' }), noun('qty', NATURAL), ...does('add', { a: plus('a', 'qty') }, { params: ['qty'] })], {
			c: { kind: 'invariant', assert: cmp('lte', n('a'), int(3)) },
		})
		const answer = sliced(space.world, subjectOf(space, 'c'))
		if (answer.status !== 'fails') throw new Error(answer.status)
		expect([...answer.trace!.start.nouns.keys()]).toEqual([space.id('a')])
		expect(answer.trace!.steps.map(({ label }) => label.kind === 'call' && [label.operation, [...label.params.keys()]])).toContainEqual([space.id('add'), [space.id('qty')]])
		// 沒有寫 `initial` 又會變的，一開始不知道。
		const unknown = await claimSpace(cleanup, [noun('a', NATURAL, SYSTEM), number('b', 0), ...does('copy', { b: n('a') }), ...does('add', { a: plus('a', 1) })], { c: { kind: 'invariant', assert: cmp('lte', n('b'), int(3)) } })
		expect(gist(sliced(unknown.world, subjectOf(unknown, 'c')))).toEqual(gist(whole(unknown, 'c')))
	})

	it('`with` 有好幾個時，原因裡的「第幾個比較」照原本寫的順序', async () => {
		const names = ['p', 'q', 'r', 's']
		const space = await claimSpace(cleanup, [number('a', 0), ...names.map(key => noun(key, NATURAL)), ...does('put', { a: n('p') }, { params: names })], {
			c: { kind: 'absence', after: cmp('gte', n('a'), int(0)), never: happens('put', undefined, Object.fromEntries(names.map((key, at) => [key, int(at + 40)])) as Json) },
		})
		const asked = askedClaim(claimJob(space.world, subjectOf(space, 'c')).job.subject as StateClaimQuestion).claim.never as { happens: { with: Json } }
		const labels = claimJob(space.world, subjectOf(space, 'c')).labels
		expect(Object.keys(labels.revert(asked).happens.with)).toEqual(Object.keys((space.claim('c').claim.never as typeof asked).happens.with))
	})

	it('產品裡還沒有對照過的寫法一律是沒有查完', async () => {
		const space = await claimSpace(cleanup, [number('a', 0), ...does('add', { a: plus('a', 1) })], { c: { kind: 'invariant', assert: cmp('lte', n('a'), int(3)) } })
		const answer = readStateClaim(await claimInSlice(structuredClone(claimJob(space.world, subjectOf(space, 'c')).job)))
		expect(answer.status === 'undecided' && new Set(answer.reasons.map(item => item.code))).toEqual(new Set(['construct_not_compared']))
	})

	it('牽連到的規格有錯時不往下查，位置換回原本的 ID；無關的不影響', async () => {
		const space = await claimSpace(cleanup, [number('a', 0), number('b', 0), ...does('add', { a: plus('a', 1) }), rule('tmp:other', { expression: { predicates: { small: { predicate: cmp('lt', n('b'), int(3)) } } } })], { c: { kind: 'invariant', assert: cmp('lte', n('a'), int(3)) } })
		expect(gist(sliced(space.world, subjectOf(space, 'c', [space.id('b'), space.id('other')]))).status).toBe('fails')
		const answer = sliced(space.world, subjectOf(space, 'c', [space.id('add')]))
		expect(answer.status === 'undecided' && answer.reasons).toEqual([{ code: 'spec_invalid', noun: space.id('add') }])
	})
})
