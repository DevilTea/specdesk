import type * as Batch from '../../src/platform/semantic/batch'
import type * as Collections from '../../src/platform/semantic/collections'
import type * as Contributors from '../../src/platform/semantic/index-contributors'

/**
 * 整個服務（HTTP、MCP）開放狀態模型的主張（17 §9.1；產品沒有地方打開）：儲存、索引和批次寫入三個模組各換一份。在測試檔最上層：
 *
 *   vi.mock('../src/platform/semantic/collections', async load => (await import('./support/open-claims-mocks')).openCollections(await load()))
 *   vi.mock('../src/platform/semantic/index-contributors', async load => (await import('./support/open-claims-mocks')).openContributors(await load()))
 *   vi.mock('../src/platform/semantic/batch', async load => (await import('./support/open-claims-mocks')).openBatch(await load()))
 *
 * 這個檔只能引用型別：在 mock 的工廠裡載入產品的模組會繞回正在 mock 的那一個。
 */
export const openCollections = (original: typeof Collections): typeof Collections => ({ ...original, SEMANTIC_COLLECTIONS: original.semanticCollections({ claims: true }) })
export const openContributors = (original: typeof Contributors): typeof Contributors => ({ ...original, SEMANTIC_INDEX_CONTRIBUTORS: original.semanticIndexContributors({ claims: true }) })
export const openBatch = (original: typeof Batch): typeof Batch => ({ ...original, applySemanticBatch: (engine, input, options) => original.applySemanticBatch(engine, input, { ...options, claims: true }) })
