import { expect } from 'vitest'

import type { JsonObject } from '../../src/domain/validation'
import type { FileNativePersistence } from '../../src/persistence'
import { createSemanticNode, deleteSemanticNode, readSemanticNode, updateSemanticNode, type SemanticInput } from '../../src/platform/semantic/nodes'
import type { SemanticResourceKind } from '../../src/platform/semantic/schema'

// 語意節點測試共用的小工具（F-01 之後 Rule 是自己的資源，D321）：建立 Feature 和它的 Rule、改寫一條 Rule、軟刪除和復原。

/** 一條 Rule 的內容（`parent` 由 {@link featureWithRules} 填）。 */
export type RuleSpec = Omit<SemanticInput['rule'], 'parent'>

/** 建立一個 Feature 和它的 Rule（依序加在最後）；回傳 Feature 的 ID、revision 和每條 Rule 的 ID。 */
export async function featureWithRules(engine: FileNativePersistence, feature: SemanticInput['feature'], rules: readonly RuleSpec[] = []): Promise<Readonly<{ id: string; revision: string; rules: readonly string[] }>> {
	const created = await createSemanticNode(engine, 'feature', feature)
	const ids: string[] = []
	for (const rule of rules) ids.push((await createSemanticNode(engine, 'rule', { ...rule, parent: created.id })).id)
	return { id: created.id, revision: created.revision, rules: ids }
}

/** 一條 Rule 的檔案（Workspace 裡的路徑）。 */
export const ruleFile = (id: string): string => `semantic/rules/${id}.json`

/** 用服務改寫一條 Rule 的內容（位置照舊）。 */
export async function updateRule(engine: FileNativePersistence, id: string, change: (data: JsonObject) => JsonObject): Promise<void> {
	const stored = (await readSemanticNode(engine, 'rule', id))!
	const result = await updateSemanticNode(engine, 'rule', { id, expectedRevision: stored.revision, data: change(stored.data) as never })
	expect(result.ok).toBe(true)
}

/** 軟刪除一個語意節點（D58）。 */
export async function softDelete(engine: FileNativePersistence, kind: SemanticResourceKind, id: string): Promise<void> {
	const stored = (await readSemanticNode(engine, kind, id))!
	expect((await deleteSemanticNode(engine, kind, { id, expectedRevision: stored.revision })).ok).toBe(true)
}

/** 復原一個已軟刪除的語意節點（D58）。 */
export async function restore(engine: FileNativePersistence, kind: SemanticResourceKind, id: string): Promise<void> {
	const stored = (await readSemanticNode(engine, kind, id))!
	expect((await engine.collection(kind).restore({ id, expectedRevision: stored.revision })).ok).toBe(true)
}
