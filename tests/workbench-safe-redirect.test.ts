import { describe, expect, it } from 'vitest'

import { safeRedirectPath } from '../app/utils/safe-redirect'

// 驗收依據（P0-18）：登入後回到的 `next` 只能是這個 Workbench 自己的路徑，不能變成 open redirect。`next` 來自網址，
// 誰都能造；瀏覽器把 `\` 當成 `/`，`URL` 解析時拿掉 tab 和換行，所以只看開頭是不是單一個 `/` 不夠。

const ORIGIN = 'http://127.0.0.1:3000'

describe('the sign-in page\'s next path', () => {
	it('keeps a path of this Workbench, with its query and fragment', () => {
		expect(safeRedirectPath('/projects/alpha', ORIGIN)).toBe('/projects/alpha')
		expect(safeRedirectPath('/projects/alpha/change-sets?state=all#top', ORIGIN)).toBe('/projects/alpha/change-sets?state=all#top')
		expect(safeRedirectPath('/projects/%E4%B8%AD', ORIGIN)).toBe('/projects/%E4%B8%AD')
	})

	it('refuses absolute and protocol-relative URLs', () => {
		for (const next of ['https://evil.example/', 'http://127.0.0.1:3000/', '//evil.example/', '///evil.example/', 'javascript:alert(1)', 'data:text/html,x', 'projects/alpha', ''])
			expect(safeRedirectPath(next, ORIGIN), next).toBe('/')
	})

	it('refuses paths the browser or the URL parser turns into another host', () => {
		for (const next of ['/\\evil.example', '/\\\\evil.example', '/\t/evil.example', '/\n/evil.example', '/\r/evil.example', '/ /evil.example', '/%2f/evil.example', '/%2F%2Fevil.example', '/%5cevil.example', '/%09/evil.example', '/%00'])
			expect(safeRedirectPath(next, ORIGIN), JSON.stringify(next)).toBe('/')
	})

	// PR #44 的 review：只看原本的字串不夠，`URL` 會把 `.`、`..` 段落正規化掉，`/.//evil.example` 變成 `//evil.example`。
	it('refuses dot segments, encoded or not, which normalise into a protocol-relative path', () => {
		for (const next of ['/.//evil.example', '/..//evil.example', '/%2e//evil.example', '/%2E%2e//evil.example', '/a/..//evil.example/x', '/./projects', '/projects/../login', '/projects/%2e%2e/x'])
			expect(safeRedirectPath(next, ORIGIN), next).toBe('/')
		// 名稱裡有點的段落不是 dot segment。
		expect(safeRedirectPath('/projects/a.b/..c', ORIGIN)).toBe('/projects/a.b/..c')
		expect(safeRedirectPath('/projects/x?q=../y#..', ORIGIN)).toBe('/projects/x?q=../y#..')
	})

	it('refuses the sign-in and password setup pages, which would loop', () => {
		// vue-router 比對路徑不分大小寫、先解碼，所以大小寫和編碼不同的寫法也是同一頁。
		for (const next of ['/LOGIN', '/Login/', '/Setup-password#specdesk_setup_x', '/SETUP-PASSWORD', '/setup%2Dpassword', '/login%2F'])
			expect(safeRedirectPath(next, ORIGIN), next).toBe('/')
		for (const next of ['/login', '/login?next=/x', '/setup-password', '/setup-password#token'])
			expect(safeRedirectPath(next, ORIGIN), next).toBe('/')
		expect(safeRedirectPath('/logins', ORIGIN)).toBe('/logins')
	})

	it('falls back for anything that is not one string', () => {
		expect(safeRedirectPath(undefined, ORIGIN)).toBe('/')
		expect(safeRedirectPath(['/a', '/b'], ORIGIN)).toBe('/')
		expect(safeRedirectPath(`/${'a'.repeat(3000)}`, ORIGIN)).toBe('/')
		expect(safeRedirectPath('//evil.example', ORIGIN, '/projects')).toBe('/projects')
	})
})
