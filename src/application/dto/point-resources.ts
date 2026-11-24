/** 目前只剩 Workspace manifest 一種點讀取資源；其他種類隨後續階段的程式碼移出版控（D188）。 */
export type PointResourceKind = 'workspace'
export type PointResourceAddress = Readonly<{ kind: PointResourceKind; key: string }>

export function isPointResourceKind(value: string): value is PointResourceKind {
	return value === 'workspace'
}

export function isValidPointResourceAddress(address: PointResourceAddress): boolean {
	return address.kind === 'workspace' && address.key === 'workspace'
}
