/**
 * The one allowlist for Workbench chrome copy (roadmap R2, PRODUCT.md zh-TW terminology policy).
 *
 * Shared by the `@intlify/vue-i18n/no-raw-text` lint rule (eslint.config.js), the static guard
 * (tests/workbench-i18n-guard.test.ts) and the zh-TW browser walk
 * (tests/workbench-i18n-browser.test.ts). Anything English that is not listed here must come from
 * the chrome catalogs in app/i18n/locales, translated. Keep it tight: every entry says why.
 */

/** Domain nouns that stay English inside Chinese UI (PRODUCT.md, plus the role names). */
export const GLOSSARY_NOUNS = [
	'View', 'Variant', 'Widget', 'Review', 'Flow', 'UX', 'Spec', 'Decision', 'Evidence', 'Handoff',
	'Workspace', 'Locale', 'Asset', 'MCP',
	// PRODUCT.md adds these three to the zh-TW policy.
	'RootShell', 'Adapter', 'IR',
	// Role names.
	'Owner', 'Editor', 'Reviewer', 'Viewer',
	// Owner decision, 2026-10-06: these technical nouns also stay English in zh-TW.
	// (Checks → 「檢查」 and Catalog → 「型錄」 are translated, so they are not listed.)
	'Token', 'Agent', 'Slot', 'Runtime', 'Manifest', 'Bundle', 'Schema',
	// Owner ruling, 2026-10-11 (Discussion #139, ruling 4): Product Kit stays English, since 「套件」 means a package.
	'Product Kit',
	// Owner ruling, 2026-10-15 (Discussion #139, https://github.com/DevilTea/uiux/discussions/139#discussioncomment-18942505):
	// a kit Component stays English too, since 「元件」 is reserved for Widget.
	'Component',
	// specdesk 的 RFC 照用英文的資源名稱（11 §7、D243）：「生命週期」保留給語意節點本身的狀態，所以 Lifecycle 不翻譯。
	'Lifecycle',
	// RFC 21 §5 和計畫照用英文的 Impact（變更集影響到哪些資源的那份分析）；「影響」留給一般的說法（影響確認、受影響的資源）。
	'Impact',
	// RFC 的公式和 Predicate 照用英文（11 §2、D306）：「判斷式」不是 RFC 的用詞，Workbench 的文案和 RFC 一致（PR #136 review）。
	'Predicate',
]

/** Other English words a zh-TW string may carry, each a name or a literal rather than prose. */
export const ALLOWED_WORDS = [
	// The product's own name.
	'specdesk', 'Workbench',
	// Keyboard keys as printed on the keys (shortcut help and announcements).
	'Esc', 'Escape', 'Enter', 'Shift', 'Tab', 'Command', 'Control', 'Ctrl', 'Cmd', 'Alt', 'Option',
	// The language switcher names English in English (an endonym), as every language picker does.
	'English',
	// Proper nouns and standard terms zh-TW software keeps in Latin script.
	'Git', 'Vue', 'Playwright', 'Cookie',
	// The test format the semantic spec exports to (11 §2, D66); its keywords are themselves localized, the name is not.
	'Gherkin',
	// The HTTP auth scheme an MCP client must send literally (`Authorization: Bearer <token>`).
	'Bearer',
	// specdesk 的 RFC（docs/rfc，台灣繁體中文）照用英文的詞：專案的 slug（29 §1，端點路徑的一段）、規格 repo、merge（23）、token 和 release tag（22 §1.1、§1.2）。
	'slug', 'repo', 'merge', 'token', 'release',
	// 同一份 RFC 照用英文的 Git 操作和檔名（23 §2：push 暫時的 ref、clone 到資料目錄、建立第一個 commit，例如加上 README），P0-09 的 G0 訊息。
	'push', 'commit', 'clone', 'README',
	// 同一份 RFC 照用英文的領域名詞：Partition（20 §5、D51），P0-15 的 Workspace 設定訊息。
	'Partition',
	// 同一份 RFC 照用英文的 Lifecycle 用語：合成模型裡的 member（11 §7.2、§8），P1-20 的決策表訊息。
	'member',
	// 同一份 RFC 照用英文的「user story 草稿」（10 §2、§4），P1-09 的主題訊息。
	'user', 'story',
	// The canonical Handoff readiness claim, a literal value (PRODUCT.md terminology).
	'implementation-ready',
	// Units.
	'px',
]

/**
 * Whole-text patterns that are literal by construction: no letters at all; identifiers, paths, file
 * names and code (create_view, adapter.materialization_unavailable, .specdesk/workspace.json,
 * image/svg+xml, @scope/adapter; hyphen-only forms must be lowercase so "Read-only" still fails);
 * BCP 47 tags; acronyms.
 */
export const LITERAL_PATTERNS = [
	String.raw`[^\p{L}]+`,
	String.raw`[\w@+./…:-]*[._/@+:][\w@+./…:-]*`,
	String.raw`[a-z0-9]+(?:-[a-z0-9]+)+`,
	String.raw`[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-[A-Z]{2})?`,
	String.raw`[A-Z]{2,5}s?`,
]

const NOUNS = String.raw`(?:${GLOSSARY_NOUNS.join('|')}|UX Flow)s?`

/** `no-raw-text` ignorePattern: a whole template text that may stay literal. */
export const RAW_TEXT_IGNORE_PATTERN = `^(?:${[...LITERAL_PATTERNS, NOUNS].join('|')})?$`

const WORD_ALLOWED = new Set([...GLOSSARY_NOUNS, ...GLOSSARY_NOUNS.map(noun => `${noun}s`), ...ALLOWED_WORDS])
/** Glossary nouns of more than one word (Product Kit), set aside whole before the text is split into words. */
const NOUN_PHRASES = GLOSSARY_NOUNS.filter(noun => noun.includes(' ')).map(noun => new RegExp(String.raw`\b${noun}s?\b`, 'gu'))
const LITERAL_TOKEN = new RegExp(`^(?:${LITERAL_PATTERNS.join('|')})$`, 'u')

/**
 * The English words left in a piece of UI text once names, literals and content are set aside.
 * `「…」` quotes a literal value (an example key or event name) and `specdesk <command>` is a CLI
 * command; neither is prose. `{param}` placeholders are values supplied at runtime.
 *
 * @param {string} text
 * @returns {string[]}
 */
export function untranslatedWords(text) {
	const rest = text
		.replace(/\{[^}]*\}/g, ' ')
		.replace(/「[^」]*」/g, ' ')
		.replace(/\bspecdesk [a-z][a-z-]*/g, ' ')
		.replace(/Authorization: Bearer/g, ' ')
	const prose = NOUN_PHRASES.reduce((out, phrase) => out.replace(phrase, ' '), rest)
	const words = []
	for (const raw of prose.split(/[\s，。、：；！？（）「」『』・／·•…—–,;!?()[\]"“”]+/u)) {
		const token = raw.replace(/[.:]+$/g, '')
		if (!token || !/\p{L}/u.test(token) || !/[A-Za-z]/.test(token)) continue
		if (LITERAL_TOKEN.test(token) || WORD_ALLOWED.has(token)) continue
		// camelCase or PascalCase compounds are identifiers (TextInput, widgetId).
		if (/^[A-Za-z]+$/.test(token) && /[a-z][A-Z]/.test(token)) continue
		// Single letters are shortcut keys (C, J, K).
		if (/^[A-Za-z]$/.test(token)) continue
		const word = token.replace(/^[^A-Za-z]+|[^A-Za-z]+$/g, '')
		if (!word || WORD_ALLOWED.has(word)) continue
		// A run of CJK with an embedded Latin word (rare): report only the Latin part.
		for (const latin of word.match(/[A-Za-z][A-Za-z'’-]*/g) ?? []) {
			if (!WORD_ALLOWED.has(latin) && !LITERAL_TOKEN.test(latin) && latin.length > 1) words.push(latin)
		}
	}
	return words
}
