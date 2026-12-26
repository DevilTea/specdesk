import { cp, rm } from 'node:fs/promises'
import { join } from 'node:path'

import type { JsonObject } from '../../src/domain/validation'
import type { FileNativePersistence } from '../../src/persistence'
import { buildDerivedIndex, type DerivedIndex, type ValidationDiagnostic } from '../../src/platform/derived-index/index'
import { engineSnapshot } from '../../src/platform/derived-index/snapshot'
import { validateDerivedIndex } from '../../src/platform/derived-index/validate'
import { applySemanticBatch, SemanticBatchError, type SemanticBatchResult, type SemanticOperation } from '../../src/platform/semantic/batch'
import { claimInSlice, clearClaimWorlds } from '../../src/platform/semantic/claim-job'
import { setClaimExecutor } from '../../src/platform/semantic/claim-runner'
import { SemanticValidationError } from '../../src/platform/semantic/schema'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../../src/product/workspace-collections'
import { PRODUCT_WORKSPACE_INDEX } from '../../src/product/workspace-index'
import { makeStorageProject } from './storage-project'

// 公式、Predicate 和名詞的型別（W-03d）測試共用的小工具：一個暫時的 Workspace（暫時的資料目錄和 repo，不碰 owner 的資料）、批次寫入、
// 驗證和衍生索引。

// 證明和抽樣照伺服器上的方式算（D499）：每個主張只拿切出來的內容（`claim-slice.ts`），經過 structured clone 和 worker 一樣，只是在同一個執行緒上。所以用這個檔案的測試
// 同時檢查切出來的內容夠不夠：少切一個依賴，結果就和測試的預期不同。結果依內容快取；測試換掉求解器這種不在內容裡的東西之後，再呼叫一次重來。
export function useSlicedClaims(): void {
	clearClaimWorlds()
	setClaimExecutor(async job => structuredClone(await claimInSlice(structuredClone(job))))
}
useSlicedClaims()

export async function expressionWorkspace(cleanup: string[]): Promise<Readonly<{ engine: FileNativePersistence; root: string }>> {
	const project = await makeStorageProject(cleanup)
	const engine = project.open(project.repo, { collections: PRODUCT_RESOURCE_COLLECTIONS })
	return { engine, root: join(project.repo, '.specdesk') }
}

/** 批次寫入（`expectedRevisions` 由 {@link revisionsOf} 自動帶上讀到的 revision）。 */
export async function write(engine: FileNativePersistence, operations: readonly SemanticOperation[], expectedRevisions: Readonly<Record<string, string>> = {}): Promise<SemanticBatchResult> {
	return applySemanticBatch(engine, { operations, expectedRevisions })
}

/** 一個資源目前的 revision。 */
export async function revisionOf(engine: FileNativePersistence, kind: string, id: string): Promise<string> {
	return (await engine.collection(kind).read(id))!.revision
}

export async function stored(engine: FileNativePersistence, kind: string, id: string): Promise<JsonObject> {
	return (await engine.collection(kind).read(id))!.data
}

/** 寫入被拒絕時的 `[code, path]`。 */
export async function refusal(promise: Promise<unknown>): Promise<readonly (readonly [string, string])[]> {
	try {
		await promise
	}
	catch (error) {
		if (error instanceof SemanticValidationError || error instanceof SemanticBatchError) return error.diagnostics.map(item => [item.code, item.path] as const)
		throw error
	}
	throw new Error('expected a refusal')
}

/** 寫入被拒絕時的完整診斷。 */
export async function refusalOf(promise: Promise<unknown>): Promise<readonly Readonly<{ code: string; path: string; message: string }>[]> {
	try {
		await promise
	}
	catch (error) {
		if (error instanceof SemanticValidationError || error instanceof SemanticBatchError) return error.diagnostics
		throw error
	}
	throw new Error('expected a refusal')
}

/** 一份有一個公式（一個主張）的 Workspace，把 `semantic/` 複製到 `to` 底下（遠端的工作目錄）。 */
export async function copyFormulaWorkspace(to: string): Promise<void> {
	const temporary: string[] = []
	try {
		const { engine, root } = await expressionWorkspace(temporary)
		await write(engine, [
			{ op: 'create', kind: 'noun', alias: 'tmp:n', data: { key: 'count', title: '數量', definition: '數量。', type: { type: 'integer', min: '0', max: '9' } } },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
			{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '加一。', expression: { formulas: { next: { type: { type: 'integer', min: '0', max: '10' }, expression: { op: 'add', args: [{ noun: 'count' }, { literal: { type: 'integer', value: '1' } }] } } } } } },
		])
		await cp(join(root, 'semantic'), to, { recursive: true })
	}
	finally { await Promise.all(temporary.map(path => rm(path, { recursive: true, force: true }))) }
}

export async function indexOf(engine: FileNativePersistence): Promise<DerivedIndex> {
	return engine.withReadLock(async () => buildDerivedIndex(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX))
}

/** 用它的測試都順便確認訊息不露出編譯後的名稱（`x` 加 ID、Lifecycle 的狀態變數）。 */
export async function validate(engine: FileNativePersistence): Promise<readonly ValidationDiagnostic[]> {
	const found = await validateDerivedIndex(await indexOf(engine))
	const leaked = found.find(item => /\bx[\da-f]{32}\b|lifecycleState[\da-f]{32}/u.test(item.message))
	if (leaked) throw new Error(`${leaked.code} shows a compiled name: ${leaked.message}`)
	return found
}

/** 診斷精簡成 `[level, code, file, path]`，只留 `codes` 開頭的。 */
export function brief(list: readonly ValidationDiagnostic[], prefixes: readonly string[] = ['expression.', 'semantic.element', 'fixture.', 'validation.target', 'validation.name']): readonly (readonly [string, string, string, string])[] {
	return list.filter(item => prefixes.some(prefix => item.code.startsWith(prefix))).map(item => [item.level, item.code, item.file ?? '', item.path] as const)
}

// ---- 訂單付款的名詞（設計第三版 §2.10） ----

export const ORDER_NOUNS: readonly SemanticOperation[] = [
	{ op: 'create', kind: 'noun', alias: 'tmp:items', data: { key: 'items', title: '訂單明細', definition: '單價和數量的清單，最多 100 筆。', type: { type: 'list', maxItems: 100, fields: [
		{ key: 'unitPrice', title: '單價', type: { type: 'money', currency: 'TWD', scale: 0, min: '0' } },
		{ key: 'quantity', title: '數量', type: { type: 'integer', min: '1' } },
	] } } },
	{ op: 'create', kind: 'noun', alias: 'tmp:coupon', data: { key: 'coupon', title: '折價券金額', definition: '折價券面額。', type: { type: 'money', currency: 'TWD', scale: 0, min: '0' } } },
	{ op: 'create', kind: 'noun', alias: 'tmp:paymentMethod', data: { key: 'paymentMethod', title: '付款方式', definition: '信用卡或貨到付款。', type: { type: 'enum', values: [{ value: 'card', title: '信用卡' }, { value: 'cashOnDelivery', title: '貨到付款' }] } } },
	{ op: 'create', kind: 'feature', alias: 'tmp:order', data: { title: '訂單', summary: '結帳和付款。' } },
]

/** 小計、折扣後金額、運費（跨兩條 Rule）和免運的 Predicate。 */
export const ORDER_RULES: readonly SemanticOperation[] = [
	{ op: 'create', kind: 'rule', alias: 'tmp:subtotal', data: { parent: 'tmp:order', statement: '小計是每筆明細的單價乘數量的總和；折扣後金額是小計減折價券。', expression: { formulas: {
		subtotal: { title: '小計', type: { type: 'money', currency: 'TWD', scale: 0, min: '0' }, expression: { op: 'sum', list: 'items', of: { op: 'mul', args: [{ field: 'unitPrice' }, { field: 'quantity' }] } } },
		discounted: { title: '折扣後金額', type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { op: 'sub', args: [{ formula: 'subtotal' }, { noun: 'coupon' }] } },
	} } } },
	{ op: 'create', kind: 'rule', alias: 'tmp:shipping', data: { parent: 'tmp:order', statement: '折扣後金額達 {{number:1000 元}}免運，否則運費 {{number:80 元}}。', expression: {
		formulas: { shipping: { title: '運費', type: { type: 'money', currency: 'TWD', scale: 0, min: '0' }, expression: { op: 'if', condition: { predicate: 'freeShipping' }, then: { literal: { type: 'money', currency: 'TWD', value: '0' } }, else: { literal: { type: 'money', currency: 'TWD', value: '80' } } } } },
		predicates: { freeShipping: { title: '免運', predicate: { op: 'gte', args: [{ formula: 'discounted' }, { literal: { type: 'money', currency: 'TWD', value: '1000' } }] } } },
	} } },
]
