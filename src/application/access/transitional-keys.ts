import { CONTENT_CATEGORIES, type ProjectPermissionKey } from '../../platform/projects/permissions'
import { inCatalogOrder, type PermissionKey } from './keys'

/**
 * 過渡期路由的名冊 key 和專案權限 key（22 §1.1）的對照（P0-07）。P0-18 依專案區分其餘的過渡期路由時整個檔案移除（P0-17 的 MCP 已經不用它）。
 *
 * 過渡期留下的路由（讀取、編輯租約、Access presets、強制放掉租約）仍然用 uiux 的名冊 key 授權（`policy.ts`）。
 * token 只有專案權限，所以：
 * - token 的名冊 key 從它這次請求有效的專案權限推出來（{@link transitionalKeysOf}）；
 * - 寫入閘門在真正寫入之前，依這張表檢查操作需要的專案權限（{@link projectKeysFor}），權限每次從資料庫重新讀
 *   （P0-06 寫入閘門的說明）。cookie session 的人也一樣檢查，名冊連結的 key 只能再多擋，不能多給。
 *
 * 對照的依據：
 * - 所有成員都能讀取和留言（D122）：`workspace.read`、`product-kit.source.read`、`reviews.write` 不需要專案權限。
 * - 撰寫照分類（22 §1.1 的分類表）：View、Flow、證據屬於正式 UI（`ui.write`）；Locale 屬於字典
 *   （`dictionary.write`）；Workspace 設定屬於 Workspace 配置（`config.write`）；Product Kit 屬於 Design System
 *   （`design-system.write`）；Asset 有任何一個內容分類的撰寫權限就能寫（D154）。
 * - 交接匯出對應正式交付（`handoff.deliver`）。
 * - 名冊管理、Access presets 和強制放掉別人的租約是管理動作，對應專案管理（`project.admin`；P0-06 已經讓
 *   `members.manage` 只在有 `project.admin` 時生效）。這三個名冊 key 是 humanOnly，只在 cookie session 生效
 *   （`policy.ts` 的 `effectiveKeys`）：任何 token（包括帶專案管理的個人 token）都拿不到，對照表只用在寫入閘門檢查
 *   cookie session 的人。帶專案管理的個人 token 管理成員和職責要用專案的 API（`/api/projects/:slug/*`）。
 * - 留言串的 resolve、Decision 的提升和決定（`reviews.resolve`、`reviews.promote`、`decisions.decide`）是定案，
 *   而定案以分類為單位（22 §1.1）；過渡期的 key 不分分類，對不到任何一個專案權限，所以不在表裡：一律拒絕。這些路由
 *   已經隨 Review 領域移出版控（D188）。
 * 這張表只給過渡期路由用，不是 RFC 的規則；不在表裡的名冊 key，token 一律拿不到，寫入閘門一律拒絕（fail closed）。
 */
const ANY_CONTENT_WRITE: readonly ProjectPermissionKey[] = CONTENT_CATEGORIES.map(category => `${category}.write` as const)

/** 名冊 key → 給它的專案權限（任何一個就算）；`member` 是所有成員都有。 */
export const TRANSITIONAL_KEY_SOURCES: Readonly<Partial<Record<PermissionKey, 'member' | readonly ProjectPermissionKey[]>>> = Object.freeze<Partial<Record<PermissionKey, 'member' | readonly ProjectPermissionKey[]>>>({
	'workspace.read': 'member',
	'product-kit.source.read': 'member',
	'reviews.write': 'member',
	'reviews.submit': ANY_CONTENT_WRITE,
	'views.write': ['ui.write'],
	'flows.write': ['ui.write'],
	'evidence.capture': ['ui.write'],
	'locales.write': ['dictionary.write'],
	'assets.write': ANY_CONTENT_WRITE,
	'settings.write': ['config.write'],
	'product-kit.write': ['design-system.write'],
	'product-kit.compose': ['design-system.write'],
	'handoff.export': ['handoff.deliver'],
	'locks.force-release': ['project.admin'],
	'presets.manage': ['project.admin'],
	'members.manage': ['project.admin'],
})

/** 專案權限推出的名冊 key（成員一定有的，加上權限給的），依名冊 key 的目錄順序。 */
export function transitionalKeysOf(permissions: readonly string[]): PermissionKey[] {
	const held = new Set(permissions)
	const keys: PermissionKey[] = []
	for (const [key, source] of Object.entries(TRANSITIONAL_KEY_SOURCES) as [PermissionKey, 'member' | readonly ProjectPermissionKey[]][]) {
		if (source === 'member' || source.some(permission => held.has(permission))) keys.push(key)
	}
	return inCatalogOrder(keys)
}

/**
 * 這些名冊 key 在 `permissions` 下缺少的部分，每一項附上能給它的專案權限；全部都有時是空的。不在表裡的名冊 key 一律
 * 算缺少（沒有任何專案權限能給它）。
 */
export function missingProjectKeys(rosterKeys: readonly PermissionKey[], permissions: readonly string[]): readonly Readonly<{ key: PermissionKey; anyOf: readonly ProjectPermissionKey[] }>[] {
	const held = new Set(permissions)
	const missing: { key: PermissionKey; anyOf: readonly ProjectPermissionKey[] }[] = []
	for (const key of new Set(rosterKeys)) {
		const source = TRANSITIONAL_KEY_SOURCES[key]
		if (source === 'member') continue
		if (source === undefined || !source.some(permission => held.has(permission))) missing.push({ key, anyOf: source ?? [] })
	}
	return missing
}
