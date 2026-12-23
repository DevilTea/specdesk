#!/usr/bin/env node

/**
 * 容器映像的 smoke（P0-19；25 §2、D25、D96、D117、D120、D121、D191）。需要 docker，所以不在 `pnpm check` 裡，由 CI 的
 * `image` job 執行：
 *
 *   node scripts/smoke-image.mjs image <映像>     # docker run：設定、資料目錄、G0 到核准、實例守衛、Recreate、Git 的擁有者檢查
 *   node scripts/smoke-image.mjs compose <映像>   # deploy/ 的 compose 範例：Caddy（TLS）加上 PostgreSQL
 *
 * 對外的主機名稱（預設 `specdesk.test`，`SPECDESK_SMOKE_HOSTNAME` 可以改）要解析到 127.0.0.1，CI 寫進 /etc/hosts：
 * 從主機經過 docker 的 port 轉送進來的連線不是 loopback，所以伺服器只接受設定的 origin，不能用 127.0.0.1 當 origin。
 *
 * 每一步等待都有上限（輪詢健康檢查，不靠固定的等待時間）；所有 docker 指令都在前景執行並設定逾時。
 * 結束條件「寫入 → 核准 → merge → push」整條走完（merge 和 push 是 P0-13，見 `mergeAndPush`）。
 */

import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const hostname = process.env.SPECDESK_SMOKE_HOSTNAME || 'specdesk.test'
/** 映像的約定（Dockerfile）：服務使用者、資料目錄。 */
const SERVICE_UID = '10001'
const DATA_DIRECTORY = '/var/lib/specdesk'
const gitEnvironment = ['GIT_CONFIG_GLOBAL=/dev/null', 'GIT_CONFIG_NOSYSTEM=1', 'LC_ALL=C', 'GIT_AUTHOR_NAME=Smoke', 'GIT_AUTHOR_EMAIL=smoke@example.com', 'GIT_COMMITTER_NAME=Smoke', 'GIT_COMMITTER_EMAIL=smoke@example.com']

function log(message) {
	console.log(`[smoke-image] ${message}`)
}

/** 前景執行一個指令；`allowFailure` 時回傳結果，否則非 0 就丟出錯誤（附上輸出）。 */
function run(command, args, options = {}) {
	const result = spawnSync(command, args, { encoding: 'utf8', timeout: options.timeoutMs ?? 300_000, cwd: options.cwd, env: options.env ?? process.env, input: options.input })
	if (result.error) throw new Error(`${command} ${args.join(' ')} failed to run: ${result.error.message}`)
	if (!options.allowFailure && result.status !== 0)
		throw new Error(`${command} ${args.join(' ')} exited with ${result.status}.\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
	return result
}

const docker = (args, options) => run('docker', args, options)

/**
 * 一次性的 `docker run --rm` 容器都取名字：正常結束時 docker 自己刪掉；逾時或失敗時名字留在清單裡，`finally` 用
 * {@link removeOneOffContainers} 刪掉，不會留下還在跑的容器。
 */
const oneOffContainers = new Set()
let oneOffCount = 0
function dockerRunOnce(args, options) {
	oneOffCount += 1
	const name = `specdesk-smoke-once-${process.pid}-${oneOffCount}`
	oneOffContainers.add(name)
	const result = docker(['run', '--rm', '--name', name, ...args], options)
	oneOffContainers.delete(name)
	return result
}

function removeOneOffContainers() {
	for (const name of oneOffContainers) docker(['rm', '-f', name], { allowFailure: true })
	oneOffContainers.clear()
}

/** 輪詢 `check` 直到回傳 truthy 的值，最多 `timeoutMs`。 */
async function waitFor(description, check, timeoutMs, intervalMs = 500) {
	const deadline = Date.now() + timeoutMs
	let last
	while (Date.now() < deadline) {
		try {
			const value = await check()
			if (value) return value
		}
		catch (error) {
			last = error
		}
		await new Promise(resolve => setTimeout(resolve, intervalMs))
	}
	throw new Error(`Timed out after ${timeoutMs / 1000}s waiting for ${description}.${last ? ` Last error: ${last.message}` : ''}`)
}

function assert(condition, message) {
	if (!condition) throw new Error(message)
}

/** 任何 HTTP 狀態碼都接受（參考資料的步驟只記錄回應）。 */
const ANY_STATUS = Array.from({ length: 500 }, (_, index) => index + 100)

function firstLine(text) {
	return text.trim().split('\n')[0] ?? ''
}

/**
 * 參考資料的步驟：只記錄觀察到的結果，不判定成敗（25 §2 的 Git 擁有者檢查依這些結果轉成推得）。失敗也只記錄，不讓 smoke 失敗。
 * 在 GitHub Actions 裡同時輸出成 notice，顯示在 job 的摘要上。
 */
async function reference(title, observe) {
	let summary
	try {
		summary = await observe()
	}
	catch (error) {
		summary = `could not be observed: ${error instanceof Error ? error.message : String(error)}`
	}
	log(`reference: ${title}: ${summary}`)
	if (process.env.GITHUB_ACTIONS === 'true') console.log(`::notice title=smoke-image reference::${title}: ${summary.replaceAll('\n', ' ')}`)
}

async function assertHostnameResolves() {
	const { address } = await lookup(hostname).catch(() => ({ address: undefined }))
	assert(address === '127.0.0.1', `${hostname} must resolve to 127.0.0.1 (it resolves to ${address ?? 'nothing'}); add "127.0.0.1 ${hostname}" to /etc/hosts or set SPECDESK_SMOKE_HOSTNAME.`)
}

async function freePort() {
	const probe = createServer()
	await new Promise((resolve, reject) => {
		probe.once('error', reject)
		probe.listen(0, '127.0.0.1', resolve)
	})
	const { port } = probe.address()
	await new Promise(resolve => probe.close(resolve))
	return port
}

/** 一把只在這次 smoke 使用的 SPECDESK_SECRET_KEY（D190）。 */
function secretKey() {
	return randomBytes(32).toString('base64')
}

function escapeRegExp(text) {
	return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/** 對 `origin` 發 JSON 請求；改變狀態的請求帶 Origin（29 §3）。 */
function httpClient(origin) {
	let cookie
	async function call(method, route, body, expected = [200, 201]) {
		const headers = { origin, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(cookie ? { cookie } : {}) }
		const response = await fetch(`${origin}${route}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
		const text = await response.text()
		if (!expected.includes(response.status)) throw new Error(`${method} ${route} answered HTTP ${response.status}: ${text}`)
		return { status: response.status, headers: response.headers, body: text === '' ? undefined : JSON.parse(text) }
	}
	return {
		call,
		setCookie(value) { cookie = value },
	}
}

async function waitForHealth(origin, timeoutMs, isAlive = () => true) {
	return waitFor(`${origin}/api/health to answer 200`, async () => {
		if (!isAlive()) throw new Error('the server is not running')
		const response = await fetch(`${origin}/api/health`)
		return response.status === 200 && (await response.json()).status === 'ok'
	}, timeoutMs)
}

/**
 * 結束條件「寫入 → 核准 → merge → push」（D187）：第一位平台管理員由容器裡的 CLI 建立（D117、D193），用設定連結設定密碼、登入，
 * 建立專案，對容器裡的本機 bare repo 走完 G0（D25、D26），開初始化變更集寫入 Workspace（D214）、標成可以審查、核准（D124），
 * merge 並 push 到遠端（P0-13，`mergeAndPush`）。最後再開一個已核准、還開著的變更集，回傳它的 ID（之後的步驟用它同步、
 * 確認核准在 Recreate 之後還在）。
 *
 * `cli(args)` 在容器裡執行 `specdesk <args>`，`shell(script)` 以服務使用者執行 shell。`remoteDirectory` 是容器裡放 bare
 * repo 的目錄（不在資料目錄底下，23 §2）。
 */
async function platformFlow({ origin, cli, shell, remoteDirectory }) {
	const http = httpClient(origin)
	const secure = origin.startsWith('https:')

	const created = cli(['account', 'create', 'smoke-admin', '--admin', '--name', 'Smoke Admin'])
	const setupToken = new RegExp(`${escapeRegExp(origin)}/setup-password#(specdesk_setup_[a-z2-7]{52})`, 'u').exec(created)?.[1]
	assert(setupToken, `specdesk account create printed no setup link for ${origin}:\n${created}`)
	const password = 'image smoke passphrase'
	await http.call('POST', '/api/auth/set-password', { token: setupToken, password })
	const signIn = await http.call('POST', '/api/auth/sign-in', { identifier: 'smoke-admin', password })
	const setCookie = signIn.headers.get('set-cookie') ?? ''
	assert(setCookie.startsWith('specdesk_session=') && setCookie.includes('HttpOnly'), `sign-in set no session cookie: ${setCookie}`)
	assert(secure === /;\s*Secure/iu.test(setCookie), `the session cookie ${secure ? 'lacks' : 'carries'} Secure on ${origin}: ${setCookie}`)
	http.setCookie(setCookie.split(';', 1)[0])
	const session = (await http.call('GET', '/api/session')).body
	assert(session.account?.username === 'smoke-admin' && session.account?.admin === true, `unexpected session ${JSON.stringify(session)}`)
	log(`signed in as the platform administrator the CLI created, on ${origin}`)

	// 專案的遠端：容器裡、以服務使用者建立的 bare repo，只有一個 README（沒有 Workspace），所以 G0 之後是「未初始化」。
	const remote = `${remoteDirectory}/spec.git`
	shell([
		'set -eu',
		`cd ${remoteDirectory}`,
		'rm -rf source spec.git',
		'git init -q -b main source',
		'printf "# Spec\\n" > source/README.md',
		'git -C source add README.md',
		'git -C source commit -q -m "Initial commit"',
		'git clone -q --bare source spec.git',
	].join('\n'))

	const project = (await http.call('POST', '/api/projects', { name: 'Smoke', slug: 'smoke' })).body.project
	await http.call('PUT', '/api/projects/smoke/repository', { remoteUrl: remote })
	await http.call('PUT', '/api/projects/smoke/repository/credential', { kind: 'none' })
	const verified = (await http.call('POST', '/api/projects/smoke/repository/verify')).body
	assert(verified.effectiveDefaultBranch === 'main', `G0 verify ended with ${JSON.stringify(verified)}`)
	const cloned = (await http.call('POST', '/api/projects/smoke/repository/clone')).body
	assert(cloned.project?.phase === 'uninitialized', `G0 clone left the project ${JSON.stringify(cloned.project)}`)
	assert(cli(['project', 'show', 'smoke']).includes('smoke'), 'specdesk project show did not show the project')
	log(`project ${project.id} connected to ${remote} through G0 and cloned into the data directory`)

	// 寫入：初始化變更集（D56、D131、D214）。
	const opened = (await http.call('POST', '/api/projects/smoke/change-sets', { title: 'Initialize the Workspace' })).body.changeSet
	const initialized = (await http.call('POST', `/api/projects/smoke/change-sets/${opened.id}/workspace`, { change: { op: 'initialize' } })).body
	assert(initialized.written === true, `the Workspace was not initialized in the change set: ${JSON.stringify(initialized)}`)
	const ready = (await http.call('POST', `/api/projects/smoke/change-sets/${opened.id}/ready`)).body.changeSet

	// 核准：專案建立者有「專案設定」職責，可以核准 config（初始化變更集用預設規則，允許核准自己的變更）。
	const roles = (await http.call('GET', '/api/projects/smoke/roles')).body.roles
	const settingsRole = roles.find(role => role.template === 'project-settings')
	assert(settingsRole, `no project-settings role in ${JSON.stringify(roles)}`)
	const approved = (await http.call('POST', `/api/projects/smoke/change-sets/${opened.id}/approvals`, { writeSequence: ready.writeSequence, targetGeneration: ready.targetGeneration, roleIds: [settingsRole.id] })).body
	assert(approved.evaluation?.satisfied === true, `the approval did not satisfy the rules: ${JSON.stringify(approved.evaluation)}`)
	log(`change set ${opened.id} initialized the Workspace, was marked ready and approved`)

	await mergeAndPush({ http, changeSetId: opened.id, shell, remote })

	// 專案已經是正常：再開一個變更集（啟用 UI 模組）、標成可以審查、核准，留給之後的步驟（同步、Recreate 之後的核准）。
	const next = (await http.call('POST', '/api/projects/smoke/change-sets', { title: 'Enable the UI module' })).body.changeSet
	const enabled = (await http.call('POST', `/api/projects/smoke/change-sets/${next.id}/workspace`, { change: { op: 'enable_module', module: 'ui' } })).body
	assert(enabled.written === true, `the UI module was not enabled in the change set: ${JSON.stringify(enabled)}`)
	const nextReady = (await http.call('POST', `/api/projects/smoke/change-sets/${next.id}/ready`)).body.changeSet
	const nextApproved = (await http.call('POST', `/api/projects/smoke/change-sets/${next.id}/approvals`, { writeSequence: nextReady.writeSequence, targetGeneration: nextReady.targetGeneration, roleIds: [settingsRole.id] })).body
	assert(nextApproved.evaluation?.satisfied === true, `the second change set's approval did not satisfy the rules: ${JSON.stringify(nextApproved.evaluation)}`)
	log(`change set ${next.id} (Enable the UI module) is open, ready and approved for the later steps`)
	return { http, projectId: project.id, changeSetId: next.id, remote }
}

/**
 * 結束條件的後半段（P0-13）：merge 初始化變更集，確認 push 到了遠端，專案變成「正常」（29 §8、D181）。
 * - merge 的 API 回應已 merge 的變更集和目標分支上的 squash commit（D86）；
 * - 遠端的 `main` 就是那個 commit，裡面有 `.specdesk/workspace.json`；
 * - commit 的 author 和 committer 是預設的 bot 身分（D217），訊息帶 22 §4.1 的 trailer，最後一行是服務的簽章
 *   （`Specdesk-Signature`，D216）；
 * - `GET /api/projects/smoke/workspace` 的 `phase` 是 `ready`，讀到合法的設定。
 * P0-20 再接著補 D187 的其他情境（同步和衝突、改目標、備份還原、push 被拒、崩潰復原），SQLite 和 PostgreSQL 兩邊。
 */
async function mergeAndPush({ http, changeSetId, shell, remote }) {
	const merged = (await http.call('POST', `/api/projects/smoke/change-sets/${changeSetId}/merge`, {})).body
	assert(merged.changeSet?.state === 'merged' && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(merged.commit ?? '') && merged.changeSet.mergedCommit === merged.commit, `the merge did not answer a merged change set and its commit: ${JSON.stringify(merged)}`)
	const remoteMain = shell(`git -C ${remote} rev-parse refs/heads/main`).trim()
	assert(remoteMain === merged.commit, `the remote main is ${remoteMain}, not the merge commit ${merged.commit}`)
	// 檔案不在時 `cat-file -e` 的結束代碼不是 0，shell 丟出錯誤。
	shell(`git -C ${remote} cat-file -e main:.specdesk/workspace.json`)
	const raw = shell(`git -C ${remote} cat-file commit main`)
	const separator = raw.indexOf('\n\n')
	const headers = raw.slice(0, separator)
	const trailers = raw.slice(separator + 2).trimEnd().split('\n\n').at(-1).split('\n')
	assert(/^author specdesk <specdesk@specdesk\.invalid> /mu.test(headers) && /^committer specdesk <specdesk@specdesk\.invalid> /mu.test(headers), `the merge commit is not authored by the default bot identity:\n${headers}`)
	const expected = ['Specdesk-Format: 1', 'Specdesk-Kind: change-set', `Specdesk-Change-Set: ${changeSetId}`, 'Specdesk-Target: main']
	assert(expected.every((line, index) => trailers[index] === line), `the merge commit trailers do not start with ${JSON.stringify(expected)}: ${JSON.stringify(trailers)}`)
	for (const key of ['Specdesk-Author: ', 'Specdesk-Approved-By: ', 'Specdesk-Merged-By: '])
		assert(trailers.some(line => line.startsWith(key)), `the merge commit has no ${key.trim()} trailer: ${JSON.stringify(trailers)}`)
	assert(/^Specdesk-Signature: v1\.[0-9a-f]{16}\.[\w-]{43}$/u.test(trailers.at(-1) ?? ''), `the last trailer of the merge commit is not the service's signature: ${JSON.stringify(trailers.at(-1))}`)
	const settings = (await http.call('GET', '/api/projects/smoke/workspace')).body
	assert(settings.phase === 'ready' && settings.read?.state === 'valid', `the project did not become ready after the merge: ${JSON.stringify(settings)}`)
	log(`change set ${changeSetId} merged into main as ${merged.commit} and pushed to ${remote} with its trailers and signature; the project is ready`)
}

// ---------------------------------------------------------------------------------------------------------------------
// image：docker run
// ---------------------------------------------------------------------------------------------------------------------

async function imageSmoke(image) {
	await assertHostnameResolves()
	const port = await freePort()
	const origin = `http://${hostname}:${port}`
	const work = mkdtempSync(join(tmpdir(), 'specdesk-image-smoke-'))
	const names = []
	try {
		// 映像的設定：非 root 的固定 UID、資料目錄 volume、健康檢查、tini、沒有內建的機密。
		const config = JSON.parse(docker(['image', 'inspect', image]).stdout)[0].Config
		assert(config.User === `${SERVICE_UID}:${SERVICE_UID}`, `the image runs as ${JSON.stringify(config.User)}, expected ${SERVICE_UID}:${SERVICE_UID}`)
		assert(config.Volumes && DATA_DIRECTORY in config.Volumes, `the image declares no volume ${DATA_DIRECTORY}`)
		assert(config.Healthcheck?.Test?.length > 0, 'the image has no health check')
		assert(JSON.stringify(config.Entrypoint) === JSON.stringify(['/usr/bin/tini', '--', 'specdesk']), `unexpected entrypoint ${JSON.stringify(config.Entrypoint)}`)
		assert(config.Env.includes(`SPECDESK_HOME=${DATA_DIRECTORY}`), 'SPECDESK_HOME is not the data directory volume')
		assert(!config.Env.some(entry => /^SPECDESK_(SECRET_KEY|DATABASE_URL)/u.test(entry)), 'the image carries a secret in its environment')

		// 執行環境的版本（P0-09、P0-11 的需求：Node 24.11 以上、git 2.32 以上、ssh、ssh-keygen、ssh-keyscan）。
		// dash（Ubuntu 的 sh）的 `command -v` 只看第一個參數，所以一個一個問；少一個就結束代碼非 0。
		const tools = dockerRunOnce(['--entrypoint', 'sh', image, '-c', 'set -e; node --version; git --version; id -u; id -g; for tool in ssh ssh-keygen ssh-keyscan tini; do command -v "$tool"; done']).stdout.trim().split('\n')
		const [node, git, uid, gid] = tools
		const [nodeMajor, nodeMinor] = node.slice(1).split('.').map(Number)
		const [gitMajor, gitMinor] = /git version (\d+)\.(\d+)/u.exec(git).slice(1).map(Number)
		assert(nodeMajor === 24 && nodeMinor >= 11, `the image has Node.js ${node}`)
		assert(gitMajor > 2 || (gitMajor === 2 && gitMinor >= 32), `the image has ${git}`)
		assert(uid === SERVICE_UID && gid === SERVICE_UID && tools.length === 8, `unexpected tools or user: ${tools.join(', ')}`)
		log(`image runtime: Node.js ${node}, ${git}, uid ${uid}, ssh tools and tini present`)

		// 設定不完整時拒絕啟動（P0-03）：沒有金鑰（D190）、wildcard 沒有 origin（25 §2）。
		const keyless = dockerRunOnce(['-e', `SPECDESK_PUBLIC_URL=${origin}`, image], { allowFailure: true, timeoutMs: 120_000 })
		assert(keyless.status === 2 && keyless.stderr.includes('SPECDESK_SECRET_KEY is not set'), `the container started without SPECDESK_SECRET_KEY: ${keyless.status}\n${keyless.stderr}`)
		const originless = dockerRunOnce(['-e', `SPECDESK_SECRET_KEY=${secretKey()}`, image], { allowFailure: true, timeoutMs: 120_000 })
		assert(originless.status === 2 && originless.stderr.includes('listens on every network interface'), `the container started without an origin: ${originless.status}\n${originless.stderr}`)
		log('the container refuses to start without SPECDESK_SECRET_KEY and without an origin (exit status 2)')

		// 資料目錄和遠端放在主機的暫存目錄。一開始兩者都屬於執行 smoke 的使用者（不是 10001）、權限 0777：資料目錄的
		// 擁有者不是服務使用者，伺服器要拒絕啟動（D215）；改成 10001 之後才啟動。遠端不檢查擁有者，維持 0777，容器裡的
		// 服務使用者在裡面建立 bare repo。金鑰用 _FILE 提供（29 §4）。
		const dataDirectory = join(work, 'data')
		const remoteDirectory = join(work, 'remote')
		mkdirSync(dataDirectory)
		mkdirSync(remoteDirectory)
		chmodSync(dataDirectory, 0o777)
		chmodSync(remoteDirectory, 0o777)
		const keyFile = join(work, 'secret-key')
		writeFileSync(keyFile, `${secretKey()}\n`, { mode: 0o444 })
		const containerRemote = '/srv/specdesk-smoke'
		const runArgs = [
			'-p', `127.0.0.1:${port}:3000`,
			'-v', `${dataDirectory}:${DATA_DIRECTORY}`,
			'-v', `${remoteDirectory}:${containerRemote}`,
			'-v', `${keyFile}:/run/secrets/specdesk_secret_key:ro`,
			'-e', 'SPECDESK_SECRET_KEY_FILE=/run/secrets/specdesk_secret_key',
			'-e', `SPECDESK_PUBLIC_URL=${origin}`,
			// 只給這個 smoke：遠端是容器裡的本機 bare repo（D26），正式部署不要打開。
			'-e', 'SPECDESK_ALLOW_LOCAL_REMOTES=true',
		]
		const start = (name, extra = []) => {
			names.push(name)
			docker(['run', '-d', '--name', name, ...extra, ...runArgs, image])
			return () => JSON.parse(docker(['inspect', name]).stdout)[0].State.Running === true
		}
		const exec = (name, args, options = {}) => docker(['exec', ...(options.root ? ['-u', '0'] : []), ...(options.env ?? []).flatMap(entry => ['-e', entry]), name, ...args], options)

		// 擁有者檢查（D215）：資料目錄屬於其他 UID 時拒絕啟動（狀態碼 2），說明怎麼修正，不寫入任何東西。
		const foreignHome = dockerRunOnce([...runArgs.slice(2), image], { allowFailure: true, timeoutMs: 120_000 })
		assert(foreignHome.status === 2 && foreignHome.stderr.includes('has paths that another user owns') && foreignHome.stderr.includes('chown -R 10001'), `the container started on a data directory another user owns: ${foreignHome.status}\n${foreignHome.stderr}`)
		assert(!existsSync(join(dataDirectory, 'instance.lock')), 'the refused container wrote into the data directory')
		log(`owner check: a data directory owned by uid ${statSync(dataDirectory).uid} is refused at startup (exit status 2, instance.data_directory_owner)`)
		const chownAsRoot = (path, owner) => dockerRunOnce(['-u', '0', '-v', `${path}:/target`, '--entrypoint', 'chown', image, '-R', owner, '/target'])
		chownAsRoot(dataDirectory, `${SERVICE_UID}:${SERVICE_UID}`)

		const first = 'specdesk-image-smoke-1'
		const alive = start(first)
		await waitForHealth(origin, 120_000, alive)
		const flow = await platformFlow({
			origin,
			cli: args => exec(first, ['specdesk', ...args]).stdout,
			shell: script => exec(first, ['sh', '-c', script], { env: gitEnvironment }).stdout,
			remoteDirectory: containerRemote,
		})
		await waitFor('docker to report the container healthy', () => JSON.parse(docker(['inspect', first]).stdout)[0].State.Health?.Status === 'healthy', 90_000, 1000)
		log('docker reports the container healthy (the image HEALTHCHECK)')

		// 實例守衛（D191）：同一個資料目錄啟動第二個容器會被拒絕。
		const second = dockerRunOnce([...runArgs.filter((_, index) => index > 1), image], { allowFailure: true, timeoutMs: 120_000 })
		assert(second.status === 2 && second.stderr.includes('is in use by another specdesk instance'), `a second container on the same data directory was not refused: ${second.status}\n${second.stderr}`)
		log('a second container on the same data directory is refused (instance.data_directory_held)')

		// Git 的擁有者檢查（25 §2〔推得：D25、D215〕）。
		const clone = `${DATA_DIRECTORY}/projects/${flow.projectId}/clone`
		const cloneOwner = exec(first, ['stat', '-c', '%u', clone]).stdout.trim()
		assert(cloneOwner === SERVICE_UID, `the clone is owned by uid ${cloneOwner}, expected ${SERVICE_UID}`)
		log(`owner check: the clone the server made belongs to uid ${cloneOwner}; G0, the change set and its worktree worked`)
		const asService = exec(first, ['git', '-C', clone, 'status', '--porcelain'], { env: gitEnvironment, allowFailure: true })
		assert(asService.status === 0, `git as the service user failed in the clone: ${asService.stderr}`)
		const asRoot = exec(first, ['git', '-C', clone, 'status', '--porcelain'], { root: true, env: gitEnvironment, allowFailure: true })
		assert(asRoot.status === 128 && asRoot.stderr.includes('dubious ownership'), `git as root in the service user's clone did not hit the ownership check: ${asRoot.status}\n${asRoot.stderr}`)
		log('owner check: git as uid 10001 works in the clone; git as root in the same clone is refused with "detected dubious ownership"')

		// 執行中 clone 的擁有者變了（D215）：fetch 記成本機的失敗並標出，不刪掉 clone、不重新 clone；改回來之後恢復。
		exec(first, ['chown', '-R', '4242:4242', clone], { root: true })
		await flow.http.call('POST', `/api/projects/smoke/change-sets/${flow.changeSetId}/sync`, undefined, ANY_STATUS)
		const foreignFetch = (await flow.http.call('GET', '/api/projects/smoke/repository')).body.fetch
		assert(foreignFetch?.ok === false && foreignFetch.failure === 'local', `a fetch in a clone another user owns did not fail as local: ${JSON.stringify(foreignFetch)}`)
		const keptClone = exec(first, ['sh', '-c', `test -f ${clone}/.git/HEAD && stat -c %u ${clone}`], { root: true }).stdout.trim()
		assert(keptClone === '4242', `the clone was replaced (owner ${keptClone}) instead of kept`)
		const runtimeLog = docker(['logs', first])
		assert(/dubious ownership[\s\S]*D215/u.test(`${runtimeLog.stdout}\n${runtimeLog.stderr}`), 'the server log does not explain the ownership failure')
		exec(first, ['chown', '-R', `${SERVICE_UID}:${SERVICE_UID}`, clone], { root: true })
		await flow.http.call('POST', `/api/projects/smoke/change-sets/${flow.changeSetId}/sync`)
		const recoveredFetch = (await flow.http.call('GET', '/api/projects/smoke/repository')).body.fetch
		assert(recoveredFetch?.ok === true && !recoveredFetch.recloned, `fetching did not recover after the owner was fixed: ${JSON.stringify(recoveredFetch)}`)
		log('owner check: a clone that another user owns at runtime fails the fetch as local, is kept (not deleted, not cloned again), and fetching recovers once the owner is fixed')

		// 參考資料（不判定成敗）：本機遠端屬於別的使用者時（例如從主機掛載進來的 repo），G0 的驗證會怎樣。
		await reference('a local remote owned by uid 4242', async () => {
			exec(first, ['sh', '-c', [
				'set -eu',
				`cd ${containerRemote}`,
				'rm -rf foreign-source foreign.git',
				'git init -q -b main foreign-source',
				'printf "# Foreign\\n" > foreign-source/README.md',
				'git -C foreign-source add README.md',
				'git -C foreign-source commit -q -m "Initial commit"',
				'git clone -q --bare foreign-source foreign.git',
				'chown -R 4242:4242 foreign.git',
			].join('\n')], { root: true, env: gitEnvironment })
			await flow.http.call('POST', '/api/projects', { name: 'Foreign', slug: 'foreign' })
			await flow.http.call('PUT', '/api/projects/foreign/repository', { remoteUrl: `${containerRemote}/foreign.git` })
			await flow.http.call('PUT', '/api/projects/foreign/repository/credential', { kind: 'none' })
			const foreign = await flow.http.call('POST', '/api/projects/foreign/repository/verify', undefined, ANY_STATUS)
			const foreignGit = exec(first, ['git', 'ls-remote', '--upload-pack=git-upload-pack --strict', `${containerRemote}/foreign.git`], { env: gitEnvironment, allowFailure: true })
			return `G0 verify answered HTTP ${foreign.status} ${JSON.stringify(foreign.body)}; git ls-remote as uid 10001 exited ${foreignGit.status}${foreignGit.status === 0 ? '' : ` (${firstLine(foreignGit.stderr)})`}`
		})

		// 更新（D191）：先停掉舊的容器（SIGTERM，乾淨地關閉），再用同一個資料目錄啟動新的容器（Recreate）。
		docker(['stop', '--time', '30', first], { timeoutMs: 60_000 })
		const stopped = JSON.parse(docker(['inspect', first]).stdout)[0].State
		assert(stopped.ExitCode === 0, `the container exited with ${stopped.ExitCode} after SIGTERM:\n${docker(['logs', '--tail', '50', first]).stderr}`)
		docker(['rm', first])
		names.splice(names.indexOf(first), 1)
		const recreated = 'specdesk-image-smoke-2'
		await waitForHealth(origin, 120_000, start(recreated))
		const afterRecreate = (await flow.http.call('GET', `/api/projects/smoke/change-sets/${flow.changeSetId}/approvals`)).body
		assert(afterRecreate.evaluation?.satisfied === true, `the approval did not survive the new container: ${JSON.stringify(afterRecreate)}`)
		await flow.http.call('POST', `/api/projects/smoke/change-sets/${flow.changeSetId}/sync`)
		log('Recreate: the old container stopped cleanly (exit 0); a new container on the same data directory kept the session, the change set and its approval, and fetched and synced in the existing clone')

		// 以 root 執行同一個資料目錄（D215）：資料目錄和 clone 屬於 10001，伺服器拒絕啟動（狀態碼 2），clone 原封不動。
		docker(['stop', '--time', '30', recreated], { timeoutMs: 60_000 })
		const asRoot0 = dockerRunOnce(['-u', '0', ...runArgs.slice(2), image], { allowFailure: true, timeoutMs: 120_000 })
		const ownerAfterRoot = dockerRunOnce(['-u', '0', '-v', `${dataDirectory}:${DATA_DIRECTORY}`, '--entrypoint', 'stat', image, '-c', '%u', clone]).stdout.trim()
		await reference('the server run as root on the same data directory', async () => `exit status ${asRoot0.status}; the clone is owned by uid ${ownerAfterRoot} afterwards; stderr: ${asRoot0.stderr.trim().split('\n').filter(line => line.includes('another user owns')).join(' ') || firstLine(asRoot0.stderr)}`)
		assert(asRoot0.status === 2 && asRoot0.stderr.includes('has paths that another user owns') && asRoot0.stderr.includes('instead of root'), `the server ran as root on the service user's data directory: ${asRoot0.status}\n${asRoot0.stderr}`)
		// 指引不能叫人把資料目錄改成 root 的，只建議改成映像的服務使用者。
		assert(!/chown -R 0\b/u.test(asRoot0.stderr) && asRoot0.stderr.includes(`chown -R ${SERVICE_UID}:${SERVICE_UID}`), `the guidance for root suggests the wrong owner:\n${asRoot0.stderr}`)
		assert(ownerAfterRoot === SERVICE_UID, `the clone changed owner to ${ownerAfterRoot} after the root run`)
		log('owner check: run as root, the server refuses to start on the service user\'s data directory and leaves the clone alone')

		log('Image smoke passed.')
	}
	finally {
		for (const name of names) docker(['rm', '-f', name], { allowFailure: true })
		removeOneOffContainers()
		// 容器寫進來的檔案屬於 10001（或 root），用容器刪掉，再刪暫存目錄。
		if (existsSync(work)) {
			dockerRunOnce(['-u', '0', '-v', `${work}:/work`, '--entrypoint', 'sh', image, '-c', 'rm -rf /work/data /work/remote'], { allowFailure: true })
			rmSync(work, { recursive: true, force: true })
		}
	}
}

// ---------------------------------------------------------------------------------------------------------------------
// compose：deploy/ 的範例，Caddy 加上 PostgreSQL
// ---------------------------------------------------------------------------------------------------------------------

function composeArgs(directory) {
	return ['compose', '--project-directory', directory, '--project-name', 'specdesk-smoke', '-f', join(directory, 'compose.yaml'), '-f', join(directory, 'compose.postgres.yaml'), '-f', join(directory, 'compose.smoke.yaml')]
}

/** Caddy 要用主機的 80 和 443。GitHub 的 runner 上偶爾已經被佔用（2026-12-23 兩次，還不知道是誰），所以記下佔用的程序再試。 */
const PORT_BUSY = /failed to bind host port.*address already in use/u
const PORT_BUSY_RETRY_MS = [5_000, 15_000, 30_000]

/** `compose up`；只有主機的 port 被佔用時才再試，並記下是誰佔著。其他失敗、試完還是被佔用時照樣失敗。 */
async function composeUp(compose) {
	const delays = [...PORT_BUSY_RETRY_MS]
	for (;;) {
		const result = compose(['up', '--detach', '--wait', '--wait-timeout', '240'], { timeoutMs: 360_000, allowFailure: true })
		if (result.status === 0) return
		if (PORT_BUSY.test(result.stderr)) await reference('host ports 80 and 443 are busy', () => portHolders())
		const delay = PORT_BUSY.test(result.stderr) ? delays.shift() : undefined
		if (delay === undefined) throw new Error(`docker compose up exited with ${result.status}.\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
		log(`a host port is already in use; trying compose up again in ${delay / 1000}s`)
		await new Promise(resolve => setTimeout(resolve, delay))
	}
}

/** 主機上佔著 80、443 的連線和程序（Linux 的 `ss`；CI 上用 sudo 才看得到別人的程序）。 */
function portHolders() {
	const args = ['-Htanp', '( sport = :80 or sport = :443 )']
	const { stdout } = process.env.GITHUB_ACTIONS === 'true' ? run('sudo', ['-n', 'ss', ...args]) : run('ss', args)
	return stdout.trim() || 'nothing is listed any more'
}

async function composeSmoke(image) {
	await assertHostnameResolves()
	const directory = mkdtempSync(join(tmpdir(), 'specdesk-compose-smoke-'))
	const compose = (args, options) => docker([...composeArgs(directory), ...args], { cwd: directory, ...options })
	let started = false
	try {
		// 照 deploy/README.md 的步驟準備：複製範例、.env、機密檔（目錄 0700、檔案 0444）、資料目錄的擁有者是 10001。
		for (const file of ['compose.yaml', 'compose.postgres.yaml', 'Caddyfile']) cpSync(join(repositoryRoot, 'deploy', file), join(directory, file))
		writeFileSync(join(directory, '.env'), [`SPECDESK_IMAGE=${image}`, `SPECDESK_DOMAIN=${hostname}`, 'CADDY_GLOBAL_OPTIONS=local_certs', ''].join('\n'))
		// 只給這個 smoke：遠端是容器裡的本機 bare repo（D26）。
		writeFileSync(join(directory, 'compose.smoke.yaml'), 'services:\n  specdesk:\n    environment:\n      SPECDESK_ALLOW_LOCAL_REMOTES: "true"\n')
		const secrets = join(directory, 'secrets')
		mkdirSync(secrets, { mode: 0o700 })
		const databasePassword = randomBytes(24).toString('hex')
		writeFileSync(join(secrets, 'specdesk_secret_key'), `${secretKey()}\n`, { mode: 0o444 })
		writeFileSync(join(secrets, 'postgres_password'), `${databasePassword}\n`, { mode: 0o444 })
		writeFileSync(join(secrets, 'specdesk_database_url'), `postgres://specdesk:${databasePassword}@postgres:5432/specdesk\n`, { mode: 0o444 })
		const data = join(directory, '.specdesk-data')
		mkdirSync(data, { mode: 0o700 })
		dockerRunOnce(['-u', '0', '-v', `${data}:/data`, '--entrypoint', 'chown', image, `${SERVICE_UID}:${SERVICE_UID}`, '/data'])

		compose(['config', '--quiet'])
		docker(['compose', '--project-directory', directory, '-f', join(directory, 'compose.yaml'), 'config', '--quiet'], { cwd: directory })
		// 正式部署的 Caddyfile（CADDY_GLOBAL_OPTIONS 留空，用 ACME）也要能解析；smoke 本身用 local_certs。
		const caddyImage = /image: (caddy:\S+)/u.exec(readFileSync(join(directory, 'compose.yaml'), 'utf8'))[1]
		dockerRunOnce(['-e', 'SPECDESK_DOMAIN=specdesk.example.com', '-e', 'CADDY_GLOBAL_OPTIONS=', '-v', `${join(directory, 'Caddyfile')}:/etc/caddy/Caddyfile:ro`, caddyImage, 'caddy', 'adapt', '--config', '/etc/caddy/Caddyfile', '--adapter', 'caddyfile'])
		started = true
		await composeUp(compose)
		log('compose up: postgres, specdesk and caddy are running and healthy')

		const certificate = join(directory, 'caddy-root.crt')
		await waitFor('Caddy to create its local CA', () => compose(['cp', 'caddy:/data/caddy/pki/authorities/local/root.crt', certificate], { allowFailure: true }).status === 0 && existsSync(certificate), 60_000, 1000)
		const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'compose-flow', directory], { stdio: 'inherit', env: { ...process.env, NODE_EXTRA_CA_CERTS: certificate }, timeout: 600_000 })
		assert(child.status === 0, `the compose flow failed (exit ${child.status ?? child.signal})`)

		const logs = compose(['logs', 'specdesk'])
		assert(/platform database postgres/u.test(`${logs.stdout}\n${logs.stderr}`), `specdesk did not use PostgreSQL:\n${logs.stdout}`)
		log('specdesk used the PostgreSQL database from SPECDESK_DATABASE_URL_FILE')
		log('Compose smoke passed.')
	}
	catch (error) {
		if (started) {
			const logs = compose(['logs', '--tail', '80'], { allowFailure: true })
			console.error(logs.stdout, logs.stderr)
		}
		throw error
	}
	finally {
		if (started) compose(['down', '--volumes', '--timeout', '30'], { allowFailure: true, timeoutMs: 120_000 })
		removeOneOffContainers()
		dockerRunOnce(['-u', '0', '-v', `${directory}:/work`, '--entrypoint', 'sh', image, '-c', 'rm -rf /work/.specdesk-data'], { allowFailure: true })
		rmSync(directory, { recursive: true, force: true })
	}
}

/** compose 的流程在子程序執行，才能用 NODE_EXTRA_CA_CERTS 信任 Caddy 的本機 CA。 */
async function composeFlow(directory) {
	const origin = `https://${hostname}`
	const exec = (args, options = {}) => docker([...composeArgs(directory), 'exec', '-T', ...(options.env ?? []).flatMap(entry => ['-e', entry]), 'specdesk', ...args], { cwd: directory, ...options })
	await waitForHealth(origin, 120_000)
	log(`${origin}/api/health answers 200 through Caddy (TLS from Caddy's local CA)`)
	const redirect = await fetch(`http://${hostname}/login`, { redirect: 'manual' })
	assert([301, 302, 307, 308].includes(redirect.status) && redirect.headers.get('location')?.startsWith(`${origin}/`), `Caddy did not redirect http to https: ${redirect.status} ${redirect.headers.get('location')}`)
	await platformFlow({
		origin,
		cli: args => exec(['specdesk', ...args]).stdout,
		shell: script => exec(['sh', '-c', script], { env: gitEnvironment }).stdout,
		remoteDirectory: '/tmp',
	})
}

const [mode, argument] = process.argv.slice(2)
if (mode === 'image' && argument) await imageSmoke(argument)
else if (mode === 'compose' && argument) await composeSmoke(argument)
else if (mode === 'compose-flow' && argument) await composeFlow(argument)
else {
	console.error('Usage: node scripts/smoke-image.mjs image <image> | compose <image>')
	process.exitCode = 2
}
