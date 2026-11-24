export function useSpecdeskClient() {
	async function readResource<T>(kind: string, key: string): Promise<T | undefined> {
		try {
			// The Access presets file has its own route, read over HTTP only.
			if (kind === 'access-presets') return await $fetch<T>('/api/access-presets') as unknown as T
			// 點讀取資源目前只剩 Workspace manifest；其他種類隨後續階段的程式碼移出版控（D188）。
			return await $fetch<T>(`/api/resources/${encodeURIComponent(kind)}/${encodeURIComponent(key)}`) as unknown as T
		}
		catch (cause) {
			const error = cause as { status?: number; statusCode?: number }
			if (error?.status === 404 || error?.statusCode === 404) return undefined
			throw cause
		}
	}

	return {
		readResource,
	}
}
