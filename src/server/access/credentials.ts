import { PROJECT_TOKEN_SCAN_PATTERN, SESSION_COOKIE_SCAN_PATTERN, SETUP_TOKEN_SCAN_PATTERN } from '../../platform/accounts/secrets'

/**
 * 以前的檔案名冊發的憑證（`specdesk_<t|i|s>_<hint>_<id>_<secret>`，base32）。名冊和它的憑證在 P0-07、P0-18 拿掉了，
 * 這個形狀只留給 log 遮蔽：舊的 log、設定或 script 裡可能還有。
 */
const CREDENTIAL_SCAN_PATTERN = /specdesk_[tis]_[a-z2-7]{4}_[a-z2-7]{10}_[a-z2-7]{52}/gu

/** 平台設定裡機密的原始字串（`registerSecretLiterals`），由長到短排列。 */
let secretLiterals: readonly string[] = []

/** 短於這個長度的字串不登記，避免把一般的短字串都遮掉。 */
const MIN_SECRET_LITERAL_LENGTH = 8

/**
 * 登記平台設定的機密（`SPECDESK_SECRET_KEY`、舊金鑰、資料庫密碼），之後 {@link redactCredentials}
 * 也會遮掉它們原樣出現的地方。伺服器載入平台設定後呼叫（P0-03）。
 */
export function registerSecretLiterals(literals: readonly string[]): void {
	const merged = new Set([...secretLiterals, ...literals.filter(literal => literal.length >= MIN_SECRET_LITERAL_LENGTH)])
	secretLiterals = Object.freeze([...merged].sort((a, b) => b.length - a.length))
}

/** 清除登記的機密（測試用）。 */
export function clearSecretLiterals(): void {
	secretLiterals = []
}

/**
 * Replaces every credential-shaped string, `Authorization` header value and `specdesk_session`
 * / `specdesk_session_*` cookie value with `<redacted>` (decision 3: secrets never appear in logs),
 * and every registered platform secret ({@link registerSecretLiterals}). 平台帳號的設定連結權杖、session cookie
 * 的值（P0-05）和專案的 token（`specdesk_tk_…`，P0-07）有固定的形狀，出現在任何地方都會遮掉。
 */
export function redactCredentials(text: string): string {
	let redacted = text
	for (const literal of secretLiterals) redacted = redacted.split(literal).join('<redacted>')
	return redacted
		.replace(CREDENTIAL_SCAN_PATTERN, '<redacted>')
		.replace(SETUP_TOKEN_SCAN_PATTERN, '<redacted>')
		.replace(PROJECT_TOKEN_SCAN_PATTERN, '<redacted>')
		.replace(SESSION_COOKIE_SCAN_PATTERN, '<redacted>')
		.replace(/(authorization["']?\s*[:=]\s*["']?)(bearer\s+)?[^\s"',;}]+/giu, (_match, prefix: string, scheme: string | undefined) => `${prefix}${scheme ?? ''}<redacted>`)
		.replace(/(specdesk_session(?:_[a-z2-7]{4})?=)[^\s;"',}]+/gu, '$1<redacted>')
}
