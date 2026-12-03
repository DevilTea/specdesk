/**
 * 收原始位元組 body 的路由（D251：人在 Workbench 上傳、替換 Asset）。請求閘門（`loopback-guard.ts`）只對這兩條路由另外接受
 * `Content-Type: application/octet-stream`，其他改變狀態的請求照舊只接受 `application/json`。
 *
 * 為什麼這樣不會打開跨站請求偽造：閘門要求 JSON，是為了擋住不必 preflight 就能跨站送出的「簡單請求」（HTML 表單能送的
 * `application/x-www-form-urlencoded`、`multipart/form-data`、`text/plain`）。`application/octet-stream` 不在 CORS 的
 * safelist 裡，跨站的頁面要送就得先 preflight，而 specdesk 不回任何 CORS header，瀏覽器不會送出；HTML 表單也送不出這個類型。
 * 所以上傳不用 `multipart/form-data`（它是簡單請求的類型）。
 *
 * 路徑比對用去掉 query 的 pathname，每一段都不能是空的或 `.`、`..`（含編碼過的 `%2e`）；比不到就照一般的規則（只接受 JSON）。
 */

/** 這個請求的 body 可以是 `application/octet-stream`。 */
export function acceptsBinaryBody(method: string, path: string): boolean {
	const pathname = path.split('?', 1)[0] ?? ''
	const segments = pathname.split('/')
	if (segments[0] !== '' || segments.slice(1).some(segment => segment === '' || /^(?:\.|%2e){1,2}$/iu.test(segment))) return false
	const rest = segments.slice(1)
	// api / projects / :slug / change-sets / :changeSetId / assets [/ :assetId / content]
	if (rest.length < 6 || rest[0] !== 'api' || rest[1] !== 'projects' || rest[3] !== 'change-sets' || rest[5] !== 'assets') return false
	const upper = method.toUpperCase()
	if (rest.length === 6) return upper === 'POST'
	if (rest.length === 8 && rest[7] === 'content') return upper === 'PUT'
	return false
}
