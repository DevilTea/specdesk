import { beforeEach, describe, expect, it } from 'vitest'

import { generateUuidV7 } from '../src/domain/uuid-v7'
import { buildDerivedIndex, clearDerivedIndexCache, type DerivedIndex, type WorkspaceIndexConfig } from '../src/platform/derived-index/index'
import type { WorkspaceSnapshot } from '../src/platform/derived-index/snapshot'

const MB = 1024 * 1024
const CONFIG: WorkspaceIndexConfig = { contributors: [{ kind: 'blob', directory: 'blobs', extract: () => ({ references: [], diagnostics: [] }) }] }

/** 一份有 `files` 個檔案、每個約 1 MB 的內容。 */
function content(identity: string, files: number): WorkspaceSnapshot {
	const stored = new Map<string, Buffer>(Array.from({ length: files }, () => {
		const id = generateUuidV7()
		return [`blobs/${id}.json`, Buffer.from(JSON.stringify({ id, text: 'x'.repeat(MB) }))] as const
	}))
	return {
		identity,
		list: async directory => directory === 'blobs' ? [...stored].map(([path, bytes]) => ({ path, regular: true, size: bytes.length })) : [],
		read: async paths => new Map(paths.flatMap(path => stored.has(path) ? [[path, stored.get(path)!] as const] : [])),
		digests: async () => new Map(),
	}
}

/** 從最新的往回數，還留在快取裡的份數（在快取裡的會拿到同一個索引）。 */
async function kept(built: readonly Readonly<{ snapshot: WorkspaceSnapshot; index: DerivedIndex }>[]): Promise<number> {
	let count = 0
	for (const { snapshot, index } of built.toReversed()) {
		if (await buildDerivedIndex(snapshot, CONFIG) !== index) break
		count++
	}
	return count
}

async function build(count: number, files: number) {
	const built: Readonly<{ snapshot: WorkspaceSnapshot; index: DerivedIndex }>[] = []
	for (let at = 0; at < count; at++) {
		const snapshot = content(`tree-${at}`, files)
		built.push({ snapshot, index: await buildDerivedIndex(snapshot, CONFIG) })
	}
	return built
}

describe('index cache', () => {
	beforeEach(clearDerivedIndexCache)

	it('counts the memory an index keeps alive, not only the JSON it was read from (#347)', async () => {
		// 2 MB 的索引估計佔 24 MB。只算 JSON 的話 14 份都留得下。
		expect(await kept(await build(14, 2))).toBe(10)
	})

	it('keeps the two latest cacheable ones over the limit, so a change set and its base are not rebuilt on every read', async () => {
		expect(await kept(await build(4, 20))).toBe(2)
	})

	it('does not keep an index read from more than 32 MB', async () => {
		expect(await kept(await build(1, 33))).toBe(0)
	})
})
