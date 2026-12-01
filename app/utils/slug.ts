/**
 * 專案 slug 的格式（D196）：1–40 個小寫英數字和 `-`，開頭和結尾是英數字。伺服器才是權威（也擋「長得像專案 ID」和重複），
 * 這裡只給 Workbench 的表單提示用。
 */
export const SLUG_SHAPE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/u

/** 從名稱建議 slug：拿掉附加符號（Résumé → resume），只留小寫英數字，其他換成 `-`，最多 40 個字元。 */
export function suggestSlug(value: string): string {
	return value.normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 40).replace(/-+$/u, '')
}
