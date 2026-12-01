import { computed, inject, provide, type ComputedRef, type InjectionKey } from 'vue'
import type { Membership, ProjectView } from '../../src/platform/projects/service'
import { PROJECT_ADMIN_KEY, type ProjectPermissionKey } from '../../src/platform/projects/permissions'
import { projectRefusal, type ProjectOperation, type ProjectStateRefusal } from '../../src/platform/projects/state'
import { useResource, type Resource } from './useResource'

/** `GET /api/projects/:slug` 的回應：專案和我的成員資格（不是成員的平台管理員是 null，29 §2）。 */
export type ProjectRead = Readonly<{ project: ProjectView; membership: Membership | null }>

/**
 * 專案頁共用的資料（P0-18）：專案的外殼（`pages/projects/[slug].vue`）讀一次，用 provide 給它底下的每一頁。
 *
 * - `can(key)` 只看我的權限；`refusal(operation)` 用和伺服器同一份 `projectRefusal`（29 §8）看專案狀態。兩者都只用來
 *   隱藏或停用介面，伺服器每個請求都會重新檢查。
 * - 動作改變了專案或我的成員資格（例如 clone 完成、封存、改了自己的職責）之後呼叫 `refresh()`。
 */
export type ProjectContext = Readonly<{
	slug: ComputedRef<string>
	resource: Resource<ProjectRead>
	project: ComputedRef<ProjectView | undefined>
	membership: ComputedRef<Membership | null | undefined>
	/** 我有專案管理（`project.admin`）。 */
	isProjectAdmin: ComputedRef<boolean>
	can: (key: ProjectPermissionKey) => boolean
	refusal: (operation: ProjectOperation) => ProjectStateRefusal | undefined
	/** 專案 API 的路徑：`/api/projects/<slug>` 加上 `rest`（例如 `/members`）。 */
	api: (rest?: string) => string
	refresh: () => Promise<void>
}>

const PROJECT_CONTEXT: InjectionKey<ProjectContext> = Symbol('specdesk.project')

export function projectApiPath(slug: string, rest = ''): string {
	return `/api/projects/${encodeURIComponent(slug)}${rest}`
}

export function provideProject(slug: ComputedRef<string>, loadError: string): ProjectContext {
	const resource = useResource(
		() => $fetch<ProjectRead>(projectApiPath(slug.value), { cache: 'no-store' }),
		loadError,
	)
	const project = computed(() => resource.data.value?.project)
	const membership = computed(() => resource.data.value?.membership)
	const permissions = computed(() => new Set<string>(membership.value?.permissions ?? []))
	const context: ProjectContext = {
		slug,
		resource,
		project,
		membership,
		isProjectAdmin: computed(() => permissions.value.has(PROJECT_ADMIN_KEY)),
		can: key => permissions.value.has(key),
		refusal: (operation) => {
			const view = project.value
			if (!view) return undefined
			return projectRefusal({ phase: view.phase, archived: view.archived, credentialsFailed: view.credentialsFailed, deleted: view.states.includes('deleted') }, operation)
		},
		api: rest => projectApiPath(slug.value, rest),
		refresh: resource.refresh,
	}
	provide(PROJECT_CONTEXT, context)
	return context
}

export function useProject(): ProjectContext {
	const context = inject(PROJECT_CONTEXT)
	if (!context) throw new Error('useProject() must be used inside a project page (pages/projects/[slug].vue).')
	return context
}
