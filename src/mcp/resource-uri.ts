import { isValidPointResourceAddress, type PointResourceAddress as SpecdeskResourceAddress } from '../application/dto/point-resources'

export function pointResourceUri(address: SpecdeskResourceAddress): string {
	if (!isValidPointResourceAddress(address)) throw new TypeError('Workspace point resource key must be "workspace".')
	return 'specdesk://workspace'
}

export function parsePointResourceUri(input: string | URL): SpecdeskResourceAddress | undefined {
	let url: URL
	try { url = input instanceof URL ? input : new URL(input) }
	catch { return undefined }
	if (url.protocol !== 'specdesk:' || url.username || url.password || url.port || url.search || url.hash) return undefined
	if (url.hostname === 'workspace')
		return url.pathname === '' || url.pathname === '/' ? { kind: 'workspace', key: 'workspace' } : undefined
	return undefined
}
