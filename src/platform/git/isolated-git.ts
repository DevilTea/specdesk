import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { devNull, tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'

import { sshPublicKeyFingerprint } from './ssh-key'

/**
 * 用專案自己的認證執行 `git`，和主機的 Git 設定、憑證完全隔離（D171、23 §7：不使用主機的 Git 憑證，本機部署也
 * 一樣；認證每個專案一份，加密存在資料庫）。
 *
 * 每次操作開一個 {@link GitSession}：在暫存目錄（`mkdtemp`，權限 0700）放這次要用的檔案，操作結束就刪掉。
 *
 * - **環境變數從零開始**，不繼承主機的：只帶 `PATH`；`HOME`、`XDG_CONFIG_HOME` 指到暫存目錄裡空的目錄；
 *   `GIT_CONFIG_NOSYSTEM`、`GIT_CONFIG_GLOBAL=/dev/null`、`GIT_CONFIG_SYSTEM=/dev/null` 不讀主機和使用者的 Git
 *   設定（所以 `url.<x>.insteadOf`、`credential.helper`、`core.sshCommand`、`include` 都不會生效）；
 *   `GIT_CONFIG_PARAMETERS`、`GIT_CONFIG_COUNT`、`GIT_SSH`、`GIT_SSH_COMMAND`、`GIT_ASKPASS`、`SSH_ASKPASS`、
 *   `SSH_AUTH_SOCK` 這些主機的變數一律不帶；`GIT_TERMINAL_PROMPT=0`；`LC_ALL=C` 讓錯誤訊息固定是英文，
 *   才能判斷失敗的原因。
 * - **`GIT_CEILING_DIRECTORIES`** 設成工作目錄的上一層，git 不會往上找到別的 repo、讀它的設定。clone 之前的
 *   操作都在暫存目錄裡一個新建的空 bare repo 執行（`scratchGitDir`）。
 * - **允許的傳輸方式**（`GIT_ALLOW_PROTOCOL`）：SSH 認證只開 `ssh`，HTTPS token 只開 `https`，本機 repo 只開
 *   `file`；`ext::` 這類會執行指令的傳輸一律不開。
 * - **認證輔助程式**：先用 `-c credential.helper=` 清空，HTTPS 時再用 `credential.<origin>.helper` 加一個只回答
 *   `get` 的 shell 函式，只給遠端所在的 origin；帳號和 token 從這個 git 程序的環境變數讀（命令列只有變數名稱，
 *   `ps` 看不到 token）。`http.followRedirects=initial`：照樣跟著第一個請求的轉址，所以改名的 repo 照樣能用
 *   （D203）；轉到其他 origin 時 git 用新的 URL 向認證輔助程式要帳號密碼，而輔助程式只給原本的 origin，token
 *   不會送到其他主機（23 §2〔推得：D171、D203〕）。
 * - **proxy 和 CA**：伺服器環境的 `HTTPS_PROXY`、`NO_PROXY`、`SSL_CERT_FILE`、`GIT_SSL_CAINFO` 這類變數
 *   （{@link PASSED_THROUGH_VARIABLES}）照樣交給 git，它們是部署的設定（23 §2〔推得：D171〕）。
 * - **`GIT_LITERAL_PATHSPECS=1`**：路徑參數不會被當成 pathspec 的特殊語法。
 * - **`PATH` 只留絕對路徑**：相對路徑的項目（例如 `.`）會讓 git 或 ssh 執行到工作目錄裡的程式。
 * - **暫存目錄**在資料目錄底下的 `tmp/`（{@link gitTemporaryDirectory}），伺服器啟動時清掉崩潰留下的私鑰
 *   （{@link removeLeftoverGitSessions}）。
 * - **SSH**：`GIT_SSH_COMMAND` 是固定的 `ssh -F /dev/null ...`：不讀 `~/.ssh/config` 和 `/etc/ssh/ssh_config`；
 *   只用這次寫到暫存目錄的私鑰（`IdentitiesOnly`、`IdentityAgent=none`，不用 ssh-agent）；主機金鑰只信任專案
 *   設定的 known_hosts（`UserKnownHostsFile` 指到暫存檔、`GlobalKnownHostsFile=/dev/null`、
 *   `StrictHostKeyChecking=yes`、`UpdateHostKeys=no`）；`BatchMode` 不會停下來問密碼或確認主機金鑰。
 *   主機金鑰只信任專案管理者確認過的（D201，{@link scanHostKeys}）或貼上的 known_hosts；不自動信任第一次連線。
 * - **hook**：`core.hooksPath` 指到暫存目錄裡空的目錄，clone 裡的 `.git/hooks` 不會被執行。
 *
 * 輸出裡的 token、私鑰和 URL 裡的帳號密碼一律遮掉（{@link redactGitOutput}），錯誤訊息只留最後幾行。
 */

export type GitCredentialMaterial =
	| Readonly<{ kind: 'none' }>
	| Readonly<{ kind: 'ssh'; privateKey: string; knownHosts: string }>
	/** `origin` 是遠端的 `<scheme>://<host>[:port]`：token 只回應給這個 origin（23 §2〔推得：D171〕）。 */
	| Readonly<{ kind: 'https'; username: string; token: string; origin: string }>

/**
 * `stdoutBytes` 只在呼叫時帶 `binary: true` 才有：標準輸出原樣的位元組，不經過遮蔽（只給讀本機 Git 物件用，例如
 * `cat-file --batch` 讀 Asset 的內容，P1-04；這類輸出不會有這次認證的機密）。
 */
/**
 * git 的結果。`exitCode` 是 null 時 git 沒有回答；`missingDirectory` 是其中的例外：執行 git 的目錄不存在（worktree 或整個 clone 不見了），所以
 * 裡面什麼都沒有。
 */
export type GitResult = Readonly<{ ok: true; stdout: string; stderr: string; stdoutBytes?: Buffer }> | Readonly<{ ok: false; stdout: string; stderr: string; exitCode: number | null; timedOut: boolean; missingDirectory?: true }>

/**
 * 失敗的分類：認證、主機金鑰、找不到 repo、連線、push 被拒（個別 ref）、認證通過但沒有寫入權限的 push 拒絕（`push_denied`，
 * 只在 push 時判斷，D227）、本機的狀態（clone 壞掉、缺執行檔）、其他。
 */
export type GitFailureClass = 'auth' | 'host_key' | 'not_found' | 'network' | 'rejected' | 'push_denied' | 'local' | 'other'

export type GitSessionOptions = Readonly<{
	/** 允許 `http://`（只給測試）。 */
	allowInsecureHttp?: boolean
	/** 一次 git 呼叫的逾時；預設 {@link GIT_NETWORK_TIMEOUT_MS}。 */
	timeoutMs?: number
	/** 暫存目錄的上層；伺服器給資料目錄裡的 `tmp/`（{@link gitTemporaryDirectory}），預設是系統的暫存目錄。 */
	temporaryDirectory?: string
}>

export const GIT_NETWORK_TIMEOUT_MS = 120_000
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024
const ERROR_TAIL_LINES = 8
const ERROR_TAIL_CHARACTERS = 2000

/**
 * 從伺服器環境交給 git 的變數（23 §2〔推得：D171〕）：proxy 和 CA。只有這些，主機的其他 Git 設定一律不帶。
 * curl 對大小寫兩種寫法都讀（`http_proxy` 只有小寫有效），所以兩種都傳。
 */
export const PASSED_THROUGH_VARIABLES: readonly string[] = Object.freeze([
	'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy',
	'SSL_CERT_FILE', 'SSL_CERT_DIR', 'GIT_SSL_CAINFO', 'GIT_SSL_CAPATH',
])

/** 帳號和 token 交給認證輔助程式的環境變數名稱（不是設定，只存在這次 git 程序的環境）。 */
const USERNAME_VARIABLE = 'SPECDESK_GIT_USERNAME'
const PASSWORD_VARIABLE = 'SPECDESK_GIT_PASSWORD'
const CREDENTIAL_HELPER = `!f() { test "$1" = get || exit 0; printf 'username=%s\\npassword=%s\\n' "$${USERNAME_VARIABLE}" "$${PASSWORD_VARIABLE}"; }; f`

function shellQuote(value: string): string {
	return `'${value.replaceAll('\'', '\'\\\'\'')}'`
}

/** 交給 git、ssh 的 `PATH`：只留絕對路徑的項目。 */
export function absoluteSearchPath(raw: string | undefined): string {
	const entries = (raw ?? '').split(delimiter).filter(entry => entry !== '' && isAbsolute(entry))
	return entries.length > 0 ? entries.join(delimiter) : '/usr/local/bin:/usr/bin:/bin'
}

/** 隔離 git 的暫存目錄的前綴；啟動時依前綴清掉崩潰留下的目錄。 */
const SESSION_PREFIXES = ['specdesk-git-', 'specdesk-key-', 'specdesk-scan-'] as const

/** 資料目錄裡給隔離 git 用的暫存目錄（`<SPECDESK_HOME>/tmp`，0700），不存在時建立。 */
export async function gitTemporaryDirectory(dataDirectory: string): Promise<string> {
	const directory = join(dataDirectory, 'tmp')
	await mkdir(directory, { recursive: true, mode: 0o700 })
	await chmod(directory, 0o700)
	return directory
}

/**
 * 伺服器啟動時（實例守衛之後）刪掉 `<SPECDESK_HOME>/tmp` 裡崩潰留下的 session 目錄，裡面可能還有私鑰。只刪名稱
 * 符合前綴、而且在 `before`（這個程序啟動的時間）之前建立的項目，不會刪到剛開始的操作。回傳刪掉的數量。
 */
export async function removeLeftoverGitSessions(dataDirectory: string, before: number): Promise<number> {
	let entries: string[]
	try { entries = await readdir(join(dataDirectory, 'tmp')) }
	catch { return 0 }
	let removed = 0
	for (const entry of entries) {
		if (!SESSION_PREFIXES.some(prefix => entry.startsWith(prefix))) continue
		try { if ((await lstat(join(dataDirectory, 'tmp', entry))).mtimeMs >= before) continue }
		catch { continue }
		await rm(join(dataDirectory, 'tmp', entry), { recursive: true, force: true, maxRetries: 3 })
		removed += 1
	}
	return removed
}

/** 遮掉 git 輸出裡的機密：給定的字串、PEM 私鑰區塊，以及 URL 裡的 `user:password@`。 */
export function redactGitOutput(text: string, secrets: readonly string[] = []): string {
	let result = text
	for (const secret of secrets) {
		if (secret.length >= 4) result = result.split(secret).join('[redacted]')
	}
	// 量詞都有上限：遠端送回來的輸出可能很長（例如一長串字母），沒有上限的回溯會讓遮蔽花上平方級的時間、卡住伺服器。
	result = result.replace(/-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|$)/gu, '[redacted private key]')
	result = result.replace(/([a-z][a-z0-9+.-]{0,31}:\/\/)[^/@\s:]{0,256}:[^/@\s]{0,1024}@/giu, '$1[redacted]@')
	return result
}

/** 錯誤輸出的最後幾行（已經遮掉機密）。 */
export function errorTail(text: string): string {
	const lines = text.split('\n').map(line => line.trimEnd()).filter(line => line.trim() !== '')
	const tail = lines.slice(-ERROR_TAIL_LINES).join('\n')
	return tail.length > ERROR_TAIL_CHARACTERS ? tail.slice(-ERROR_TAIL_CHARACTERS) : tail
}

/**
 * git 因為 repo 的擁有者不是目前的使用者而拒絕執行（`detected dubious ownership`，safe.directory 的檢查）。specdesk 不放寬
 * 這個檢查（D215）；這是本機的設定錯誤，不是 repo 壞了，也不是遠端的問題。
 */
export function isDubiousOwnership(stderr: string): boolean {
	return /detected dubious ownership in repository/iu.test(stderr)
}

/**
 * git 因為本機的檔案擁有者或權限而失敗（25 §2〔推得：D215〕）：擁有者不符（dubious ownership）、讀不到設定檔
 * （`unknown error occurred while reading the configuration files`、`unable to access '<路徑>': Permission denied`）、
 * 其他本機檔案的 `Permission denied`。這些是本機的設定錯誤：只記錄並標出，不搬開、不刪掉、不重新 clone。
 *
 * SSH 的 `Permission denied (publickey)`、`Permission denied, please try again.` 和遠端送回來的 `remote:` 訊息是認證的
 * 問題，不算在內。
 */
export function isLocalConfigurationFailure(stderr: string): boolean {
	if (isDubiousOwnership(stderr)) return true
	return /unknown error occurred while reading the configuration files|unable to access '[^'\n]{0,4096}': Permission denied|^(?!remote:)[^\n]{0,4096}Permission denied(?!\s*[,(])/imu.test(stderr)
}

/**
 * push 時，認證通過、但這份認證沒有寫入權限的拒絕（23 §5 第 2 點、29 §8〔共識：D227〕）。這種拒絕發生在 receive-pack 開始
 * 之前，所以第一次 push 被拒時「確定沒有落地」（23 §5 第 5 點）；因此只認 git 自己印的、或 SSH 伺服器在連線一開始送回的
 * 那幾行，不認 receive-pack 開始之後才可能出現的文字（hook 的輸出經過 sideband，git 一律加上 `remote: `；hook 也可能把使用者
 * 寫的 commit 訊息印出來）。逾時（`timedOut`）時一律不算：程序被砍掉之前 ref 仍可能更新。
 *
 * - HTTPS：只看 git 自己那一行的 HTTP 狀態 403（{@link HTTPS_PUSH_DENIED}）。`info/refs?service=git-receive-pack` 被拒時是
 *   `fatal: unable to access '<url>': The requested URL returned error: 403`，送出 pack 的 POST 被拒時是
 *   `error: RPC failed; HTTP 403 curl 22 …`（git 2.50、2.51 實測；這兩行的格式從 2.43 到 2.56 沒有變過，錯誤字串來自 curl）。
 *   GitHub、GitLab 另外用 `remote:` 送回原因（`Permission to <repo> denied to <user>.`、`You are not allowed to push code to
 *   this project.`），只當說明，不拿來判斷。
 *   - 假設：403 只在認證已經被接受之後出現。git 先不帶認證送出請求，收到 401 才向認證輔助程式要 token 重送；token 不被接受時
 *     伺服器再回 401，git 回報 `Authentication failed`，仍然是認證失敗。GitHub、GitLab 對錯的或撤銷的 token 都回 401。
 *   - 限制：有些主機對錯的認證直接回 403（例如 AWS CodeCommit），在這裡會被當成沒有寫入權限，push 時不進入認證失效；之後的
 *     fetch 遇到 403 仍然算認證失效（不是 push 時 403 一律是認證失敗）。公開的 repo 讀取不需要認證，fetch 一直成功，這種主機上
 *     token 失效就只會表現成 push 被拒，不會進入認證失效。GitHub 的 SAML SSO 沒有授權的 token 也是 403。
 * - SSH 沒有狀態碼，只認連線一開始就被拒（git 在錯誤輸出的最後印出 `fatal: Could not read from remote repository.` 和
 *   `Please make sure you have the correct access rights` / `and the repository exists.` 兩行，只在 receive-pack 還沒有回應任何
 *   東西時出現，{@link SSH_INITIAL_CONTACT}。看的是整段輸出的結尾，不要求 `fatal:` 在行首：SSH 伺服器的訊息沒有換行結尾時，
 *   git 的這句會接在同一行後面。hook 的輸出每一行都帶 `remote: `，偽造不出沒有前綴的最後兩行）、而且 SSH 伺服器送回的是下面這幾種已知寫法之一（{@link SSH_PUSH_DENIED}；
 *   SSH 金鑰本身被拒是 ssh 印的 `Permission denied (publickey)`，仍然是認證失敗）：GitHub 的唯讀 deploy key（`ERROR: The key you
 *   are authenticating with has been marked as read only.`）和沒有寫入權限的帳號（`ERROR: Permission to <repo> denied to <user>.`），
 *   GitLab 的唯讀 deploy key（`This deploy key does not have write access to this project.`）和權限不足的帳號（`You are not
 *   allowed to push code to this project.`；gitlab-shell 自己在前面加 `remote: `，有時再加 `GitLab: ` 或 `ERROR: `）。保護分支的
 *   拒絕是 ref 層級的 `[remote rejected]`，前面已經分出去。只認 D119 列的 GitHub、GitLab；其他平台（例如 Bitbucket 的
 *   `access via a deployment key is read-only`）認不出來，照原本的規則分類（盡力而為）。
 */
// 舊版 curl 在狀態碼後面多一個原因（`… returned error: 403 Forbidden`），行首已經錨定，所以結尾只看 `403\b`。
const HTTPS_PUSH_DENIED = /^(?:fatal: unable to access '[^'\n]{0,4096}': The requested URL returned error: 403\b|error: RPC failed; HTTP 403 )/mu
const SSH_INITIAL_CONTACT = /fatal: Could not read from remote repository\.\n\nPlease make sure you have the correct access rights\nand the repository exists\.\s*$/u
const SSH_PUSH_DENIED = /^(?:ERROR: The key you are authenticating with has been marked as read only\.|ERROR: Permission to \S+ denied to |(?:remote: {0,8})?(?:GitLab: )?(?:ERROR: )?(?:You are not allowed to push code to this project\.|This deploy key does not have write access to this project\.))/mu

/**
 * push 失敗時拿來分類的文字：receive-pack 開始之後，遠端（hook）的輸出經過 sideband，git 加上 `remote: `；這些文字可能是任何
 * 東西（例如 hook 把 commit 訊息印出來），不能讓它們把連線中斷或逾時的 push 判成認證失敗、找不到 repo 或主機金鑰改變（那樣會清掉
 * 結果不明的紀錄、標成認證失效，23 §5 第 5 點）。所以 `remote: ` 開頭的行只在連線一開始就被拒（{@link SSH_INITIAL_CONTACT}，
 * 這時還沒有 receive-pack、不會有 hook，例如 gitlab-shell 用 `remote: ` 送回的拒絕）時才算；HTTPS 的 `remote: ` 是錯誤回應的
 * 內容，判斷靠 git 自己那一行（`Authentication failed for`、`returned error: 404` 這些），拿掉也不影響。
 */
function pushFailureText(stderr: string): string {
	if (SSH_INITIAL_CONTACT.test(stderr)) return stderr
	return withoutRemoteLines(stderr)
}

/**
 * 只留 git 自己印的行，拿掉遠端經過 sideband 送回來的行（`remote: ` 開頭：receive-pack 和 hook 的輸出）。hook 的輸出可能是
 * 任何東西（例如照抄使用者寫的 commit 訊息或變更集標題），push 結果的判斷（分歧、刪除成功、本機的設定錯誤）不能看這些行（#60）。
 * git 在 sideband 文字的每個 `\n`、`\r` 之後都加上 `remote: `，最後一段沒有換行時也補上換行（2.50、2.51 實測），所以 hook 印不出
 * 沒有前綴的行，也接不到 git 自己那一行的後面。
 */
export function withoutRemoteLines(stderr: string): string {
	return stderr.split('\n').filter(line => !line.startsWith('remote:')).join('\n')
}

/**
 * 依 git 和 ssh 的錯誤訊息判斷失敗的原因（`LC_ALL=C`）。`push` 是 push 的失敗：認證通過、只是沒有寫入權限時回傳 `push_denied`
 * （D227，{@link HTTPS_PUSH_DENIED}、{@link SSH_PUSH_DENIED}），不算認證失敗；`remote: ` 的行照 {@link pushFailureText} 處理。
 * 其他操作（fetch、ls-remote）照舊：遇到 403 仍是認證失敗（讀不到這個 repo，D119）。
 */
export function classifyGitFailure(result: Readonly<{ stderr: string; timedOut?: boolean }>, options: Readonly<{ push?: boolean }> = {}): GitFailureClass {
	// 本機的擁有者或權限錯誤（D215）：先判斷，訊息裡其他的字（例如 repo 路徑、`unable to access`）不會讓它被當成別的分類。
	// push 時不看 `remote: ` 的行：hook 印出 `detected dubious ownership` 這類文字，不能讓 push 的失敗變成本機的設定錯誤（#60）。
	const push = options.push === true
	if (isLocalConfigurationFailure(push ? withoutRemoteLines(result.stderr) : result.stderr)) return 'local'
	const text = push ? pushFailureText(result.stderr) : result.stderr
	if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|host key is known for|No [A-Z0-9]+ host key is known/iu.test(text)) return 'host_key'
	// 個別 ref 被遠端拒絕（`! [remote rejected]`、`! [rejected]`）表示已經通過認證、連上 receive-pack：分支保護、pre-receive hook
	// 或 non-fast-forward，不是認證失敗，即使平台的訊息裡有「not allowed to push」這類字眼（例如 GitLab 的保護分支，P0-13）。
	if (/^\s*! \[(?:remote )?rejected\]/mu.test(text)) return 'rejected'
	if (push && result.timedOut !== true && (HTTPS_PUSH_DENIED.test(text) || (SSH_INITIAL_CONTACT.test(text) && SSH_PUSH_DENIED.test(text)))) return 'push_denied'
	if (/Permission denied \(|Authentication failed|HTTP Basic: Access denied|could not read (?:Username|Password)|terminal prompts disabled|returned error: 40[13]\b|Invalid username or (?:password|token)|Write access to repository not granted|Permission to \S+ denied|You are not allowed to (?:push|download)|access denied|Bad credentials|invalid credentials|The provided password or token is incorrect|marked as read only|does not have write access/iu.test(text)) return 'auth'
	// 本機的狀態（clone 的 `.git` 或 `origin` 不見、找不到 ssh 執行檔）不是遠端找不到 repo，不能算認證失效。
	if (/not a git repository \(or any|'origin' does not appear to be a git repository|cannot run \S+: No such file|: command not found|: \d+: [^\s:]+: not found|unable to (?:create|write|open) |could not (?:create|lock) /imu.test(text)) return 'local'
	if (/Repository not found|repository '[^']*' not found|does not appear to be a git repository|returned error: 404\b|could not be found/iu.test(text)) return 'not_found'
	if (/\[remote rejected\]|\[rejected\]|pre-receive hook declined|protected branch|refusing to (?:update|delete)|deny(?:ing)? (?:updating|deleting)|failed to push some refs/iu.test(text)) return 'rejected'
	if (result.timedOut || /Could not resolve host|Connection refused|Connection timed out|Operation timed out|Network is unreachable|Failed to connect|Connection reset|Connection closed|unable to access|kex_exchange_identification|Could not read from remote repository/iu.test(text)) return 'network'
	return 'other'
}

export type GitSession = Readonly<{
	/** 這次操作的暫存目錄（0700），結束時整個刪掉。 */
	directory: string
	/** 空的 bare repo，給 clone 之前的操作（`ls-remote`、驗證寫入權限）用。 */
	scratchGitDir: string
	/**
	 * 執行 `git <args>`；`cwd` 預設是暫存目錄。`indexFile` 讓這次呼叫用另一個 index 檔（`GIT_INDEX_FILE`），變更集
	 * 同步時在暫時的 index 組出新的樹，不動 worktree 的 index 和檔案（P0-11）。`input` 寫進 git 的標準輸入（例如
	 * `update-ref --stdin` 一次原子地改好幾個 ref）。`binary` 時成功的結果另外帶原樣的位元組（`stdoutBytes`）。
	 */
	run(args: readonly string[], options?: Readonly<{ cwd?: string; timeoutMs?: number; indexFile?: string; input?: string; binary?: boolean }>): Promise<GitResult>
	/** 遮掉這次認證的機密。 */
	redact(text: string): string
}>

/**
 * 開一個隔離的 git session，`work` 結束後（不論成功或失敗）刪掉暫存目錄和裡面的私鑰。
 */
export async function withGitSession<T>(credential: GitCredentialMaterial, work: (session: GitSession) => Promise<T>, options: GitSessionOptions = {}): Promise<T> {
	const directory = await mkdtemp(join(options.temporaryDirectory ?? tmpdir(), 'specdesk-git-'))
	try {
		await chmod(directory, 0o700)
		const home = join(directory, 'home')
		const hooks = join(directory, 'hooks')
		await mkdir(join(home, '.config'), { recursive: true, mode: 0o700 })
		await mkdir(hooks, { mode: 0o700 })
		const secrets: string[] = []
		const env: Record<string, string> = {
			PATH: absoluteSearchPath(process.env.PATH),
			HOME: home,
			XDG_CONFIG_HOME: join(home, '.config'),
			TMPDIR: directory,
			LC_ALL: 'C',
			LANG: 'C',
			GIT_CONFIG_NOSYSTEM: '1',
			GIT_CONFIG_GLOBAL: devNull,
			GIT_CONFIG_SYSTEM: devNull,
			GIT_TERMINAL_PROMPT: '0',
			GIT_OPTIONAL_LOCKS: '0',
			GIT_ALLOW_PROTOCOL: allowedProtocols(credential, options.allowInsecureHttp === true),
			// 路徑參數一律照字面：Workspace 路徑像 `:(top)…` 時不會被當成 pathspec 的特殊語法。
			GIT_LITERAL_PATHSPECS: '1',
		}
		if (process.env.SYSTEMROOT) env.SYSTEMROOT = process.env.SYSTEMROOT
		// 部署的 proxy 和 CA 設定照樣交給 git（23 §2〔推得：D171〕）：它們不是主機的 Git 憑證。
		for (const name of PASSED_THROUGH_VARIABLES) {
			const value = process.env[name]
			if (value !== undefined && value !== '') env[name] = value
		}
		if (credential.kind === 'ssh') {
			const keyFile = join(directory, 'id_key')
			const knownHosts = join(directory, 'known_hosts')
			await writeFile(keyFile, credential.privateKey.endsWith('\n') ? credential.privateKey : `${credential.privateKey}\n`, { mode: 0o600, flag: 'wx' })
			await writeFile(knownHosts, credential.knownHosts.endsWith('\n') || credential.knownHosts === '' ? credential.knownHosts : `${credential.knownHosts}\n`, { mode: 0o600, flag: 'wx' })
			env.GIT_SSH_COMMAND = sshCommand(keyFile, knownHosts)
			env.GIT_SSH_VARIANT = 'ssh'
			secrets.push(credential.privateKey)
		}
		else {
			// 沒有 SSH 認證時也不讓 git 找主機的 ssh 設定（`ssh` 傳輸本來就沒開）。
			env.GIT_SSH_COMMAND = 'false'
		}
		const baseConfig = ['-c', 'credential.helper=', '-c', `core.hooksPath=${hooks}`, '-c', 'core.fsmonitor=false', '-c', 'submodule.recurse=false', '-c', 'http.followRedirects=initial']
		if (credential.kind === 'https') {
			env[USERNAME_VARIABLE] = credential.username
			env[PASSWORD_VARIABLE] = credential.token
			// 只給遠端所在的 origin（scheme、主機和 port 都要相同）。
			baseConfig.push('-c', `credential.${credential.origin}.helper=${CREDENTIAL_HELPER}`)
			secrets.push(credential.token)
		}
		const redact = (text: string) => redactGitOutput(text, secrets)
		const scratchGitDir = join(directory, 'scratch.git')
		const run = (args: readonly string[], runOptions: Readonly<{ cwd?: string; timeoutMs?: number; indexFile?: string; input?: string; binary?: boolean }> = {}) => {
			const cwd = runOptions.cwd ?? directory
			return execGit([...baseConfig, ...args], { cwd, env: { ...env, GIT_CEILING_DIRECTORIES: dirname(cwd), ...(runOptions.indexFile !== undefined ? { GIT_INDEX_FILE: runOptions.indexFile } : {}) }, timeoutMs: runOptions.timeoutMs ?? options.timeoutMs ?? GIT_NETWORK_TIMEOUT_MS, redact, ...(runOptions.input !== undefined ? { input: runOptions.input } : {}), ...(runOptions.binary === true ? { binary: true } : {}) })
		}
		const init = await run(['init', '--quiet', '--bare', scratchGitDir])
		if (!init.ok) throw new Error(`git could not create a scratch repository: ${errorTail(init.stderr)}`)
		return await work(Object.freeze({ directory, scratchGitDir, run, redact }))
	}
	finally {
		await rm(directory, { recursive: true, force: true, maxRetries: 3 })
	}
}

function allowedProtocols(credential: GitCredentialMaterial, allowHttp: boolean): string {
	if (credential.kind === 'ssh') return 'ssh'
	if (credential.kind === 'https') return allowHttp ? 'https:http' : 'https'
	return 'file'
}

function sshCommand(keyFile: string, knownHostsFile: string): string {
	const options = [
		'IdentitiesOnly=yes',
		'IdentityAgent=none',
		'BatchMode=yes',
		'StrictHostKeyChecking=yes',
		`UserKnownHostsFile=${knownHostsFile}`,
		`GlobalKnownHostsFile=${devNull}`,
		'UpdateHostKeys=no',
		'HashKnownHosts=no',
		'PasswordAuthentication=no',
		'KbdInteractiveAuthentication=no',
		'ControlMaster=no',
		'ControlPath=none',
		'ForwardAgent=no',
		'ForwardX11=no',
		'ClearAllForwardings=yes',
		'PKCS11Provider=none',
		'CanonicalizeHostname=no',
		'ConnectTimeout=30',
		'ServerAliveInterval=15',
		'ServerAliveCountMax=4',
		'LogLevel=ERROR',
	]
	return ['ssh', '-F', devNull, '-i', shellQuote(keyFile), ...options.flatMap(option => ['-o', shellQuote(option)])].join(' ')
}

/** 執行中的 git：停掉它，和它結束的時候。 */
const running = new Set<Readonly<{ stop: () => void; exited: Promise<void> }>>()
let halted = false

/** 停掉 git 時，SIGTERM 之後最多等多久才 SIGKILL（毫秒）。 */
export const GIT_STOP_GRACE_MS = 500

/**
 * 伺服器關閉、等不到進行中的工作結束時：停掉執行中的 git（連同它開的程序），之後的 git 一律不執行、回報失敗。先 SIGTERM，git 會刪掉自己的
 * 鎖檔（例如 worktree 的 `index.lock`，留著的話之後的寫入和同步都會失敗）；{@link GIT_STOP_GRACE_MS} 之後還在的才 SIGKILL。回傳的 promise
 * 在它們都結束之後完成：釋放資料庫租約和資料目錄之後，這個程序的 git 就不會再改 clone 或推到遠端。push 被停掉和程序崩潰一樣是結果不明，
 * 下次啟動照遠端確定（23 §5 第 5 點）。
 */
export async function haltGit(): Promise<void> {
	halted = true
	const stopping = [...running]
	for (const git of stopping) git.stop()
	await Promise.all(stopping.map(git => git.exited))
}

/** 恢復執行 git（同一個程序再啟動 runtime 的測試）。 */
export function resumeGit(): void {
	halted = false
}

/**
 * 執行一次 git。git 在自己的程序群組裡執行（`detached`），逾時時整個群組一起停掉（先 SIGTERM，再 SIGKILL）：git 會再開 `git-remote-https`、`ssh`，本機遠端
 * 時還有 `git-receive-pack` 和它的 hook，只砍 git 本身的話它們會繼續跑，push 可能在回報失敗之後才落地（P0-13，23 §5 第 5 點）。
 *
 * 被停掉的（逾時、關閉）和沒有執行的，`exitCode` 一定是 null：git 沒有回答，不能當成「不存在」或「不是」
 * （執行的目錄不存在時除外，見 {@link GitResult}）。
 */
function execGit(args: readonly string[], options: Readonly<{ cwd: string; env: Record<string, string>; timeoutMs: number; redact: (text: string) => string; input?: string; binary?: boolean }>): Promise<GitResult> {
	if (halted) return Promise.resolve({ ok: false, stdout: '', stderr: 'git was not run because the server is shutting down', exitCode: null, timedOut: false })
	return new Promise((resolve) => {
		let expired = false
		let overflow = false
		let settled = false
		let exitCode: number | null | undefined
		const stdout: Buffer[] = []
		const stderr: Buffer[] = []
		let size = 0
		const child = spawn('git', [...args], { cwd: options.cwd, env: options.env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] })
		let stopped = false
		let kill: NodeJS.Timeout | undefined
		let ended!: () => void
		const entry = { exited: new Promise<void>((done) => { ended = done }), stop: () => {
			if (stopped || exitCode !== undefined) return
			stopped = true
			signalGroup(child.pid, 'SIGTERM')
			kill = setTimeout(signalGroup, GIT_STOP_GRACE_MS, child.pid, 'SIGKILL')
		} }
		if (child.pid !== undefined) running.add(entry)
		const timer = setTimeout(() => {
			expired = true
			entry.stop()
		}, options.timeoutMs)
		let grace: NodeJS.Timeout | undefined
		const collect = (into: Buffer[]) => (chunk: Buffer) => {
			size += chunk.length
			if (size > MAX_OUTPUT_BYTES) {
				overflow = true
				signalGroup(child.pid, 'SIGKILL')
				return
			}
			into.push(chunk)
		}
		child.stdout.on('data', collect(stdout))
		child.stderr.on('data', collect(stderr))
		const finish = (result: GitResult) => {
			if (settled) return
			settled = true
			running.delete(entry)
			clearTimeout(kill)
			ended()
			clearTimeout(timer)
			clearTimeout(grace)
			resolve(result)
		}
		const complete = async (code: number | null) => {
			// 停掉時它開的程序也要結束了才回報：讓它們也刪掉自己的鎖檔，不理 SIGTERM 的到時間會被砍掉。
			if (stopped) await groupGone(child.pid)
			const bytes = Buffer.concat(stdout)
			const err = options.redact(Buffer.concat(stderr).toString('utf8'))
			if (code === 0 && !expired && !overflow) {
				// 二進位的輸出不轉成文字（轉成 UTF-8 再遮蔽沒有意義，也可能很大）。
				if (options.binary === true) finish({ ok: true, stdout: '', stderr: err, stdoutBytes: bytes })
				else finish({ ok: true, stdout: options.redact(bytes.toString('utf8')), stderr: err })
				return
			}
			const out = options.redact(bytes.toString('utf8'))
			finish({
				ok: false,
				stdout: out,
				stderr: expired ? `${err}\ngit timed out after ${Math.round(options.timeoutMs / 1000)} seconds` : overflow ? `${err}\ngit wrote more output than allowed` : err,
				exitCode: stopped ? null : code,
				timedOut: expired,
			})
		}
		child.on('error', (error: NodeJS.ErrnoException) => {
			// 目錄不存在和找不到 git 都是 ENOENT。
			if (error.code === 'ENOENT' && !existsSync(options.cwd)) finish({ ok: false, stdout: '', stderr: 'git could not be run because its working directory does not exist', exitCode: null, timedOut: false, missingDirectory: true })
			else finish({ ok: false, stdout: '', stderr: error.code === 'ENOENT' ? 'git could not be run (is it installed and on PATH?)' : options.redact(error.message), exitCode: null, timedOut: false })
		})
		// git 結束時逾時就不再算：之後才關掉的 stdio 不會變成逾時。輸出通常在 `close` 時讀完；git 開的子程序脫離了它的程序群組、
		// 還握著 pipe 時，`close` 不會來，等一小段時間之後照 git 的結束碼回報（不等那個子程序）。
		child.on('exit', (code) => {
			exitCode = code
			clearTimeout(timer)
			grace = setTimeout(() => {
				child.stdout.destroy()
				child.stderr.destroy()
				void complete(code)
			}, EXIT_GRACE_MS)
		})
		child.on('close', (code) => {
			void complete(exitCode !== undefined ? exitCode : code)
		})
		// 程序已經結束（例如執行檔不存在）時寫入會失敗，結果由上面的事件回報。
		child.stdin.on('error', () => {})
		child.stdin.end(options.input)
	})
}

/** git 結束之後，等它的 stdout、stderr 關閉的時間（毫秒）。 */
const EXIT_GRACE_MS = 1000

/** 送訊號給 git 的整個程序群組（git 是群組的 leader）；群組已經不在時什麼都不做。 */
function signalGroup(pid: number | undefined, signal: 'SIGTERM' | 'SIGKILL'): void {
	if (pid === undefined) return
	try {
		process.kill(process.platform === 'win32' ? pid : -pid, signal)
	}
	catch (error) {
		// 群組已經不在（ESRCH）時什麼都不做；砍不了整個群組（EPERM，例如群組裡有不能砍的程序）時至少砍 git 本身。
		if ((error as NodeJS.ErrnoException).code !== 'EPERM') return
		try {
			process.kill(pid, signal)
		}
		catch {
			// 已經結束。
		}
	}
}

/** 等 git 的程序群組裡都沒有程序了；SIGKILL 之後最多再等一秒。 */
async function groupGone(pid: number | undefined): Promise<void> {
	if (pid === undefined || process.platform === 'win32') return
	for (const until = performance.now() + GIT_STOP_GRACE_MS + 1000; performance.now() < until;) {
		// 沒有這個群組（ESRCH），或只剩還沒回收的程序（macOS 回 EPERM）。
		try { process.kill(-pid, 0) }
		catch { return }
		await new Promise(resolve => setTimeout(resolve, 10))
	}
}

export type ScannedHostKey = Readonly<{
	/** 金鑰種類，例如 `ssh-ed25519`。 */
	keyType: string
	/** `SHA256:<base64>`，和 `ssh-keygen -l`、GitHub／GitLab 公布的指紋同一種寫法。 */
	fingerprint: string
	/** known_hosts 的一行（`<host>` 或 `[<host>]:<port>`、種類、金鑰）。 */
	line: string
}>

/**
 * 連到遠端取得 SSH 主機金鑰（D201：精靈顯示指紋，專案管理者確認後才儲存）。用 `ssh-keyscan`，環境變數從零開始
 * （它不讀 ssh 的設定檔）；回傳去重之後的金鑰，不儲存任何東西。連不上或沒有金鑰時回傳空陣列。
 */
export async function scanHostKeys(host: string, port: number | undefined, options: Readonly<{ timeoutSeconds?: number; temporaryDirectory?: string }> = {}): Promise<readonly ScannedHostKey[]> {
	if (host.startsWith('-')) return []
	const directory = await mkdtemp(join(options.temporaryDirectory ?? tmpdir(), 'specdesk-scan-'))
	try {
		const args = ['-T', String(options.timeoutSeconds ?? 10), ...(port !== undefined && port !== 22 ? ['-p', String(port)] : []), host]
		const output = await new Promise<string>((resolve) => {
			execFile('ssh-keyscan', args, { env: { PATH: absoluteSearchPath(process.env.PATH), HOME: directory, LC_ALL: 'C' }, cwd: directory, timeout: ((options.timeoutSeconds ?? 10) + 5) * 1000, encoding: 'utf8', maxBuffer: 1024 * 1024 }, (_error, stdout) => resolve(stdout ?? ''))
		})
		const keys = new Map<string, ScannedHostKey>()
		for (const raw of output.split('\n')) {
			const line = raw.trim()
			if (line === '' || line.startsWith('#')) continue
			const fields = line.split(/\s+/u)
			const fingerprint = fields.length >= 3 ? sshPublicKeyFingerprint(`${fields[1]} ${fields[2]}`) : undefined
			if (!fingerprint || !/^(?:ssh-|ecdsa-|sk-)[\w@.-]+$/u.test(fields[1]!)) continue
			keys.set(fingerprint, { keyType: fields[1]!, fingerprint, line: `${fields[0]} ${fields[1]} ${fields[2]}` })
		}
		return [...keys.values()]
	}
	finally {
		await rm(directory, { recursive: true, force: true, maxRetries: 3 })
	}
}

/**
 * 匯入的私鑰的公鑰和指紋：寫到暫存檔（0600），用 `ssh-keygen -y -P ''` 讀出公鑰，結束就刪掉。有 passphrase、
 * 格式不對時回傳 undefined（第一版只接受沒有 passphrase 的 key，23 §7）。
 */
export async function inspectPrivateKey(privateKey: string, options: Pick<GitSessionOptions, 'temporaryDirectory'> = {}): Promise<Readonly<{ publicKey: string; fingerprint: string }> | undefined> {
	const directory = await mkdtemp(join(options.temporaryDirectory ?? tmpdir(), 'specdesk-key-'))
	try {
		await chmod(directory, 0o700)
		const keyFile = join(directory, 'id_key')
		await writeFile(keyFile, privateKey, { mode: 0o600, flag: 'wx' })
		const publicKey = await new Promise<string | undefined>((resolve) => {
			execFile('ssh-keygen', ['-y', '-P', '', '-f', keyFile], { env: { PATH: absoluteSearchPath(process.env.PATH), HOME: directory, LC_ALL: 'C' }, timeout: 10_000, encoding: 'utf8' }, (error, stdout) => {
				resolve(error ? undefined : stdout.trim())
			})
		})
		if (!publicKey) return undefined
		const fingerprint = sshPublicKeyFingerprint(publicKey)
		return fingerprint ? { publicKey, fingerprint } : undefined
	}
	finally {
		await rm(directory, { recursive: true, force: true, maxRetries: 3 })
	}
}
