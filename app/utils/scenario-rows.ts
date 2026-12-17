/**
 * Scenario 的例子列（D357）：讀變更集版本的節點（`GET …/semantic/nodes/:id?changeSetId=`），只取每一列的 ID 和名稱，給畫面寫
 * 「哪一列」。讀不到或格式不對時回空的清單，畫面退回只寫持有它的 Scenario。
 */
export type ScenarioRow = Readonly<{ id: string; title?: string }>

export function scenarioRows(data: unknown): readonly ScenarioRow[] {
	if (data === null || typeof data !== 'object' || Array.isArray(data)) return []
	const examples = (data as { examples?: unknown }).examples
	if (examples === null || typeof examples !== 'object' || Array.isArray(examples)) return []
	const listed = (examples as { rows?: unknown }).rows
	if (!Array.isArray(listed)) return []
	return listed.flatMap((row) => {
		if (row === null || typeof row !== 'object' || Array.isArray(row)) return []
		const { id, title } = row as { id?: unknown; title?: unknown }
		return typeof id === 'string' && id !== '' ? [{ id, ...(typeof title === 'string' && title !== '' ? { title } : {}) }] : []
	})
}

/** 讀一個 Scenario 在變更集版本的例子列；讀不到時回空的清單。 */
export async function readScenarioRows(nodesApi: string, id: string, changeSetId: string): Promise<readonly ScenarioRow[]> {
	try {
		const found = await $fetch<Readonly<{ node: Readonly<{ data?: unknown }> }>>(`${nodesApi}/${encodeURIComponent(id)}`, { query: { changeSetId }, cache: 'no-store' })
		return scenarioRows(found.node.data)
	}
	catch {
		return []
	}
}

/** 例子列的顯示：有名稱用名稱，沒有時用它在 Scenario 裡的位置（從 1 數）；找不到時 undefined。 */
export function rowLabel(rows: readonly ScenarioRow[], id: string): Readonly<{ title: string } | { position: number }> | undefined {
	const index = rows.findIndex(row => row.id === id)
	if (index < 0) return undefined
	const title = rows[index]!.title
	return title === undefined ? { position: index + 1 } : { title }
}
