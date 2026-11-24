import { isValidPointResourceAddress, type PointResourceAddress as UiuxResourceAddress } from '../application/dto/point-resources'

export function pointResourceUri(address: UiuxResourceAddress): string {
	if (!isValidPointResourceAddress(address)) throw new TypeError('Workspace point resource key must be "workspace".')
	return 'uiux://workspace'
}

export function parsePointResourceUri(input: string | URL): UiuxResourceAddress | undefined {
	let url: URL
	try { url = input instanceof URL ? input : new URL(input) }
	catch { return undefined }
	if (url.protocol !== 'uiux:' || url.username || url.password || url.port || url.search || url.hash) return undefined
	if (url.hostname === 'workspace')
		return url.pathname === '' || url.pathname === '/' ? { kind: 'workspace', key: 'workspace' } : undefined
	return undefined
}
