import { describe, expect, it } from 'vitest'

import { PROJECT_OPERATION_OF_ACCESS, projectStateRefusal } from '../src/application/access/policy'
import { ACCESS_OPERATIONS } from '../src/application/access/policy'
import {
	AGENT_TOKEN_UNGRANTABLE_KEYS,
	CREATOR_DEFAULT_TEMPLATES,
	PROJECT_PERMISSION_KEYS,
	ROLE_TEMPLATES,
	unionOfPermissions,
} from '../src/platform/projects/permissions'
import {
	assertProjectAllows,
	PROJECT_OPERATIONS,
	projectRefusal,
	projectStateNames,
	ProjectStateError,
	type ProjectOperation,
	type ProjectStateFlags,
} from '../src/platform/projects/state'

// 驗收依據：22 §1.1（權限是分類 × 動作、分類 ID、流程類和專案管理的 key、範本）、D130、D169、D180；範本依 D122，
// D131、D139、D146、D168 修訂；29 §8 的狀態和開放的介面（D181），§7 的封存和刪除（D136、D185）。期望值直接照 RFC 的
// 表格寫在這裡，不從實作的常數推導。

describe('permission keys (22 §1.1, D130, D169, D180)', () => {
	it('are every content category × write, approve, finalize, then the process and administration keys', () => {
		const categories = ['topic', 'semantic', 'sketch', 'ui', 'design-system', 'dictionary', 'api', 'test', 'fixture', 'config']
		const expected = [
			...categories.flatMap(category => [`${category}.write`, `${category}.approve`, `${category}.finalize`]),
			'changeset.merge', 'branch.merge', 'branch.create', 'release.tag', 'handoff.deliver', 'project.admin',
		]
		expect([...PROJECT_PERMISSION_KEYS]).toEqual(expected)
		expect(PROJECT_PERMISSION_KEYS).toHaveLength(36)
	})

	it('keeps approve, finalize, merge, branch merge and create, release tag and project administration away from Agent tokens', () => {
		// 22 §1.1 的表格（核准、定案「不能」給 Agent token）和「流程類權限：merge 變更集、分支合併、建立長期分支、建立
		// release tag，都不能給 Agent token；正式交付可以」，§1.2 的「專案管理」。
		const grantable = PROJECT_PERMISSION_KEYS.filter(key => !AGENT_TOKEN_UNGRANTABLE_KEYS.includes(key))
		expect(grantable).toEqual(['topic.write', 'semantic.write', 'sketch.write', 'ui.write', 'design-system.write', 'dictionary.write', 'api.write', 'test.write', 'fixture.write', 'config.write', 'handoff.deliver'])
	})
})

describe('role templates (22 §1.1 as revised by D131, D139, D146, D168, D180)', () => {
	const all = (category: string) => [`${category}.write`, `${category}.approve`, `${category}.finalize`]
	// 22 §1.1 的範本表，逐列照抄。
	const RFC_TEMPLATES: Readonly<Record<string, readonly string[]>> = {
		'PM': [...all('topic'), ...all('semantic'), 'handoff.deliver'],
		'UX': [...all('sketch'), ...all('ui'), ...all('dictionary'), ...all('design-system'), 'semantic.write'],
		'前端': ['ui.approve', 'ui.finalize', 'dictionary.approve', 'dictionary.finalize', ...all('api'), 'fixture.write'],
		'後端': [...all('api'), ...all('fixture'), 'semantic.write'],
		'QA': [...all('test'), ...all('fixture'), 'semantic.write'],
		'Release 負責人': ['changeset.merge', 'branch.merge', 'branch.create', 'release.tag', 'handoff.deliver'],
		'專案設定': [...all('config'), 'changeset.merge'],
		'專案管理': ['project.admin'],
	}

	it('are exactly the eight templates of the table, with exactly its keys', () => {
		expect(ROLE_TEMPLATES.map(template => template.name)).toEqual(Object.keys(RFC_TEMPLATES))
		for (const template of ROLE_TEMPLATES) expect(new Set(template.permissions), template.name).toEqual(new Set(RFC_TEMPLATES[template.name]))
	})

	it('give handoff delivery, config.finalize and design-system.finalize to someone (D168), and keep semantic approval in PM only (D139, D146)', () => {
		const holders = (key: string) => ROLE_TEMPLATES.filter(template => template.permissions.includes(key as never)).map(template => template.name)
		expect(holders('handoff.deliver')).toEqual(['PM', 'Release 負責人'])
		expect(holders('config.finalize')).toEqual(['專案設定'])
		expect(holders('design-system.finalize')).toEqual(['UX'])
		expect(holders('semantic.approve')).toEqual(['PM'])
		expect(holders('semantic.write')).toEqual(['PM', 'UX', '後端', 'QA'])
		// 專案管理不包含任何內容權限（22 §1.1）。
		expect(holders('project.admin')).toEqual(['專案管理'])
	})

	it('give the creator 專案管理 and 專案設定 by default (D131)', () => {
		expect(CREATOR_DEFAULT_TEMPLATES.map(id => ROLE_TEMPLATES.find(template => template.id === id)!.name)).toEqual(['專案管理', '專案設定'])
	})

	it('combine several roles as the union of their keys (22 §1.1)', () => {
		const ux = ROLE_TEMPLATES.find(template => template.name === 'UX')!
		const backend = ROLE_TEMPLATES.find(template => template.name === '後端')!
		const union = unionOfPermissions([ux, backend])
		expect(new Set(union)).toEqual(new Set([...ux.permissions, ...backend.permissions]))
		expect(union).toContain('ui.approve')
		expect(union).toContain('fixture.finalize')
		expect(union.filter(key => key === 'semantic.write')).toHaveLength(1)
		// 目錄順序。
		expect(union).toEqual(PROJECT_PERMISSION_KEYS.filter(key => union.includes(key)))
	})
})

const flags = (overrides: Partial<ProjectStateFlags> = {}): ProjectStateFlags => ({ phase: 'ready', archived: false, credentialsFailed: false, deleted: false, ...overrides })

describe('project states (29 §8, D181)', () => {
	it('names the states as 29 §8 does, archived and credentials failure together', () => {
		expect(projectStateNames(flags({ phase: 'setup' }))).toEqual(['setup'])
		expect(projectStateNames(flags({ phase: 'uninitialized' }))).toEqual(['uninitialized'])
		expect(projectStateNames(flags())).toEqual(['ready'])
		expect(projectStateNames(flags({ credentialsFailed: true }))).toEqual(['credentials_failed'])
		expect(projectStateNames(flags({ archived: true }))).toEqual(['archived'])
		expect(projectStateNames(flags({ archived: true, credentialsFailed: true }))).toEqual(['archived', 'credentials_failed'])
		expect(projectStateNames(flags({ archived: true, deleted: true }))).toEqual(['deleted'])
	})

	// 每個狀態開放的介面。`R` 是 29 §8、§7 逐字寫明的格子，`D197` 是 owner 補定的格子，`推得` 是 29 §8 標成〔推得〕的格子。
	type Cell = 'open' | 'closed'
	const STATES = {
		setup: flags({ phase: 'setup' }),
		uninitialized: flags({ phase: 'uninitialized' }),
		ready: flags(),
		credentials_failed: flags({ credentialsFailed: true }),
		archived: flags({ archived: true }),
		deleted: flags({ deleted: true, archived: true }),
	} as const
	type State = keyof typeof STATES
	const o: Cell = 'open'
	const x: Cell = 'closed'
	//                                   setup uninit ready cred archived deleted
	const MATRIX: Readonly<Record<ProjectOperation, readonly [Cell, Cell, Cell, Cell, Cell, Cell]>> = {
		// 設定中：只顯示設定畫面、MCP「尚未設定」（R）；未初始化：沒有 Workspace 可讀（R：只開放初始化變更集的工具）；
		// 認證失效：讀取照常（R）；封存：唯讀（R）；已刪除：端點消失（R）。
		'content.read': [x, x, o, o, o, x],
		// 認證失效時暫停（D197）；封存唯讀（R）。
		'content.comment': [x, x, o, x, x, x],
		'content.write': [x, x, o, x, x, x],
		// 未初始化只開放 Workspace 配置的寫入、變更集、核准和 merge（R）。
		'config.write': [x, o, o, x, x, x],
		// 讀 Workspace 設定（P0-15）：未初始化要看得到初始化變更集要寫的設定（R：Workspace 配置的工具），認證失效時讀取照常（R），
		// 封存唯讀（R）。
		'config.read': [x, o, o, o, o, x],
		// 讀變更集（P0-11）：未初始化要看得到初始化變更集（R：變更集的工具），認證失效時讀取照常（R），封存唯讀（R）。
		'changeset.read': [x, o, o, o, o, x],
		'changeset.manage': [x, o, o, x, x, x],
		// 認證失效時核准也暫停（D197）；封存中不能 merge（R：D185、22 §3）。
		'changeset.approve': [x, o, o, x, x, x],
		'changeset.merge': [x, o, o, x, x, x],
		// 認證失效時定案也暫停（D197）。
		'thread.finalize': [x, x, o, x, x, x],
		// 22 §3：分支合併要專案狀態正常。
		'branch.merge': [x, x, o, x, x, x],
		'branch.create': [x, x, o, x, x, x],
		'release.tag': [x, x, o, x, x, x],
		// MCP：設定中一律「尚未設定」（R），封存只列讀取工具（R，連線本身開放）。
		'mcp.connect': [x, o, o, o, o, x],
		// 封存停止定期 fetch（R）；認證失效時不做定期 fetch，認證更新後恢復（29 §8〔推得：D119、D181〕）。
		'project.fetch': [x, o, o, x, x, x],
		// G0 在設定中進行（R）；認證失效由專案管理者更新認證（R）；封存時不能改 G0 設定（D197）。
		'project.setup': [o, o, o, o, x, x],
		// 新增成員、給職責、發 token：精靈裡指派職責（R：D131）；封存時不行（D197）。
		'project.admin': [o, o, o, o, x, x],
		// 縮減存取（移除成員、拿掉職責、撤銷 token）：封存時也可以（D197）。
		'project.access_reduce': [o, o, o, o, o, x],
		// 設定中的專案可以封存（D197）。
		'project.archive': [o, o, o, o, x, x],
		'project.unarchive': [x, x, x, x, o, x],
		// 只能刪除已封存的專案（R：29 §7）。
		'project.delete': [x, x, x, x, o, x],
	}

	it('covers every operation the guard knows', () => {
		expect(Object.keys(MATRIX).sort()).toEqual([...PROJECT_OPERATIONS].sort())
	})

	const columns: readonly State[] = ['setup', 'uninitialized', 'ready', 'credentials_failed', 'archived', 'deleted']
	for (const operation of PROJECT_OPERATIONS) {
		it(`opens ${operation} exactly in the states 29 §8 gives it`, () => {
			const actual = columns.map(state => projectRefusal(STATES[state], operation) === undefined ? 'open' : 'closed')
			expect(actual).toEqual([...MATRIX[operation]])
		})
	}

	it('only narrows when credentials fail on top of another phase, and archive wins the refusal code', () => {
		// 未初始化又認證失效：初始化變更集的寫入也暫停。
		expect(projectRefusal(flags({ phase: 'uninitialized', credentialsFailed: true }), 'config.write')?.code).toBe('project.credentials_invalid')
		expect(projectRefusal(flags({ phase: 'uninitialized', credentialsFailed: true }), 'content.read')?.code).toBe('project.uninitialized')
		// 封存加認證失效：讀取照常、寫入回封存。
		expect(projectRefusal(flags({ archived: true, credentialsFailed: true }), 'content.read')).toBeUndefined()
		expect(projectRefusal(flags({ archived: true, credentialsFailed: true }), 'content.write')?.code).toBe('project.archived')
		expect(projectRefusal(flags({ archived: true, credentialsFailed: true }), 'project.delete')).toBeUndefined()
		// 設定中封存之後也能刪除。
		expect(projectRefusal(flags({ phase: 'setup', archived: true }), 'project.delete')).toBeUndefined()
	})

	it('gives each refusal its code, and refuses an operation it does not know', () => {
		expect(projectRefusal(STATES.setup, 'mcp.connect')?.code).toBe('project.not_configured')
		expect(projectRefusal(STATES.uninitialized, 'content.write')?.code).toBe('project.uninitialized')
		expect(projectRefusal(STATES.credentials_failed, 'changeset.merge')?.code).toBe('project.credentials_invalid')
		expect(projectRefusal(STATES.archived, 'content.write')?.code).toBe('project.archived')
		expect(projectRefusal(STATES.ready, 'project.delete')?.code).toBe('project.not_archived')
		expect(projectRefusal(STATES.deleted, 'content.read')?.code).toBe('project.not_found')
		expect(projectRefusal(STATES.ready, 'project.unknown' as ProjectOperation)).toBeDefined()
		expect(() => assertProjectAllows(STATES.archived, 'content.write')).toThrow(ProjectStateError)
		expect(() => assertProjectAllows(STATES.archived, 'content.read')).not.toThrow()
	})

	it('maps every transitional operation to a project interface, so archived projects only read', () => {
		expect(Object.keys(PROJECT_OPERATION_OF_ACCESS).sort()).toEqual(Object.keys(ACCESS_OPERATIONS).sort())
		const archived = STATES.archived
		expect(projectStateRefusal('readPointResource', archived)).toBeUndefined()
		expect(projectStateRefusal('subscribeEvents', archived)).toBeUndefined()
		expect(projectStateRefusal('exportHandoff', archived)).toBeUndefined()
		expect(projectStateRefusal('updateAccessPresets', archived)?.code).toBe('project.archived')
		expect(projectStateRefusal('acquireLeases', archived)?.code).toBe('project.archived')
		// 名冊管理依路由分成增加和縮減存取，各自檢查（D197，admin-http.ts）。
		expect(projectStateRefusal('administerAccess', archived)).toBeUndefined()
		expect(projectStateRefusal('releaseLeases', archived)).toBeUndefined()
		expect(projectStateRefusal('readSession', undefined)).toBeUndefined()
		expect(projectStateRefusal('readPointResource', undefined)?.code).toBe('project.not_found')
	})
})
