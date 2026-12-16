/**
 * 登入後要回到的頁面（`/login?next=…`）。`next` 來自網址，誰都能造，所以只接受這個 Workbench 自己的路徑，不能變成
 * open redirect：
 *
 * - 一定要是以單一個 `/` 開頭的路徑；`//host`（protocol-relative）、`/\host`（瀏覽器把 `\` 當成 `/`）、帶 scheme 的網址
 *   一律不收；
 * - 不能有反斜線、控制字元、空白，也不能有編碼過的 `/`、`\` 或控制字元（`%2f`、`%5c`、`%00`–`%1f`、`%7f`），以免解碼之後
 *   才變成上面那幾種；
 * - 路徑裡不能有 `.`、`..` 段落（包括編碼過的 `%2e`）：`/.//evil.example` 這類路徑經過 `URL` 的正規化之後會變成
 *   `//evil.example`，又回到 protocol-relative；
 * - 用 `URL` 對目前的 origin 解析之後，origin 一定要相同，解析後的路徑也不能以 `//` 開頭；回傳的是解析後的 pathname、
 *   search 和 hash，不是原本的字串；
 * - 登入頁和設定密碼頁本身不當成目的地（回到那裡沒有意義，也會形成迴圈）。vue-router 比對路徑不分大小寫、會先解碼，所以
 *   這裡也先解碼、轉小寫再比較（`/LOGIN`、`/Setup-password`、`/setup%2Dpassword` 都算）。
 *
 * 任何一項不符合就回到 `fallback`（預設是首頁）。
 */
export function safeRedirectPath(next: unknown, origin: string, fallback = '/'): string {
	if (typeof next !== 'string' || next === '' || next.length > 2048) return fallback
	if (!next.startsWith('/') || next.startsWith('//')) return fallback
	// 反斜線、空白和控制字元（含 DEL、Unicode 的行和段落分隔字元）。
	if (/[\\\s]/u.test(next) || [...next].some(isControlCharacter)) return fallback
	// 編碼過的 `/`、`\` 和控制字元。
	if (/%(?:2f|5c|[01][0-9a-f]|7f)/iu.test(next)) return fallback
	// `.` 和 `..` 段落（含 `%2e`）：只看路徑，不看 query 和 fragment。
	const rawPath = next.split(/[?#]/u, 1)[0]!
	if (rawPath.split('/').some(segment => /^(?:\.|%2e){1,2}$/iu.test(segment))) return fallback
	let resolved: URL
	let base: URL
	try {
		base = new URL(origin)
		resolved = new URL(next, base)
	}
	catch {
		return fallback
	}
	if (resolved.origin !== base.origin) return fallback
	const path = resolved.pathname
	if (path.startsWith('//')) return fallback
	let comparable: string
	try { comparable = decodeURIComponent(path).toLowerCase() }
	catch { return fallback }
	const page = comparable.replace(/\/+$/u, '')
	if (page === '/login' || page.startsWith('/login/') || page === '/setup-password' || page.startsWith('/setup-password/') || page === '/setup-admin' || page.startsWith('/setup-admin/')) return fallback
	return `${path}${resolved.search}${resolved.hash}`
}

/** C0 控制字元、DEL 和 Unicode 的行、段落分隔字元。 */
function isControlCharacter(character: string): boolean {
	const code = character.codePointAt(0) ?? 0
	return code <= 0x1F || code === 0x7F || code === 0x2028 || code === 0x2029
}
