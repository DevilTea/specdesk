import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from 'playwright'
import { generateUuidV7 } from '../src/domain/uuid-v7'
import type { JsonObject } from '../src/domain/validation'
import { FileNativePersistence } from '../src/persistence'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { PRODUCT_RESOURCE_COLLECTIONS, PRODUCT_RESOURCE_DOCUMENTS } from '../src/product/workspace-collections'
import { PRODUCT_WORKSPACE_SCHEMA_POLICY } from '../src/product/workspace-schema'
import { createPasswordAccount, signIn, uniqueUsername, type TestAccount } from './support/accounts'
import { write } from './support/expressions'
import { createBareRepository, type BareRepository } from './support/g0'
import { git, makeDirectoryOutsideGit } from './support/git'
import { keyViewOf } from './support/lifecycle-elements'
import { createCurrentWorkspace } from './support/workspace-layout'
import { startWorkbenchServer, type WorkbenchServer } from './support/workbench-server'

/**
 * Workbench 的語意規格畫面（W-03i1；P1-26）。驗收依據：P1-26「從大綱樹打開 Rule，看到它的錨點和決策表；矩陣能用 Feature 篩選；沒啟用的模組
 * 不顯示欄位；畫面上沒有籠統的『經過檢查』字樣」，11 §6〔共識：D116、D142、D264、D265、D312〕，名詞出現在大綱（D363）。
 *
 * 打真正的伺服器：平台管理員用本機的 bare repo 建立專案，main 上有一小份規格（和 platform-projects-semantic-views.test.ts 同一份形狀），
 * `dev` 是還沒有規格的長期分支。資料和接線（來源、權限、分頁）在 platform-projects-semantic-views.test.ts；這裡只看畫面。
 *
 * 結構化的內文（W-03i2；P1-26「Lifecycle 的狀態圖、折疊圖、可用事件表；決策表和區域；名詞；公式；例子表」，D306、D328、D347、D360）：
 * main 上那一份看 Lifecycle、沒有缺口的決策表、enum 名詞和一致的例子表；長期分支 `fees` 多了金額名詞、帶公式和 Predicate 的 Rule、
 * 有一列寫錯的例子表，和一張有缺口的決策表（main 的內容不動，前面幾個測試數的列數才不會變）。
 */

const rule = (alias: string, parent: string, statement: string, extra: JsonObject = {}): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent, statement, ...extra } })
const scenario = (alias: string, title: string, demonstrates: readonly string[], extra: JsonObject = {}): SemanticOperation => ({ op: 'create', kind: 'scenario', alias, data: { title, when: ['使用者刷卡'], then: ['門打開'], demonstrates: [...demonstrates], ...extra } })

const DOOR = { subject: { title: '門', summary: '開和關' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } } }
const ACCESS_TABLE: JsonObject = {
	key: 'access',
	inputs: ['role'],
	outputs: [{ key: 'allowed', type: { type: 'enum', values: ['yes', 'no'] } }],
	hitPolicy: 'unique',
	rules: [{ key: 'admin', when: { role: 'admin' }, then: { allowed: 'yes' } }, { key: 'guest', when: { role: 'guest' }, then: { allowed: 'no' } }],
}
/**
 * 門禁（Feature f）：r1 的 permission 錨點在門的 `open` 事件；r2 是決策表（角色 × 允許）；r3 的 invariant 錨點在門的 `opened` 狀態；r4 只有
 * 文字。訪客登記（Feature x）：x1 只有文字，放在「訪客」這一章（門禁沒有分章）。Scenario s1 示範 r1（走門的 Lifecycle），是門禁的關鍵情境；s5
 * 示範 r2（帶例子表）。Story st 的動機是門禁。操作 openDoor 沒有例子列測它（操作的結果目標都是缺口，D491 (2)）。
 */
const SEED: readonly SemanticOperation[] = [
	{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: keyViewOf(DOOR as never) },
	{ op: 'create', kind: 'noun', alias: 'tmp:role', data: { key: 'role', title: '角色', definition: '使用者的角色。', type: { type: 'enum', values: ['admin', 'guest'] } } },
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '門禁', summary: '誰能開門。', keyScenarios: ['tmp:s1'] } },
	rule('tmp:r1', 'tmp:f', '只有住戶能開門。', { anchors: [{ lifecycleId: 'tmp:door', event: 'open', kind: 'permission' }] }),
	rule('tmp:r2', 'tmp:f', '依{{ref:role}}決定：管理員可以開門，訪客不行。', { decisionTable: ACCESS_TABLE }),
	rule('tmp:r3', 'tmp:f', '門開著時才回報可通過。', { anchors: [{ lifecycleId: 'tmp:door', state: 'opened', kind: 'invariant' }] }),
	rule('tmp:r4', 'tmp:f', '進出要留下紀錄。'),
	{ op: 'chapters', list: [{ alias: 'tmp:visitors', title: '訪客' }] },
	{ op: 'create', kind: 'feature', alias: 'tmp:x', data: { title: '訪客登記', summary: '訪客的資料。', chapter: 'tmp:visitors' } },
	rule('tmp:x1', 'tmp:x', '訪客要留下 {{number:1 組}}聯絡方式。'),
	scenario('tmp:s1', '住戶刷卡開門', ['tmp:r1'], { eventPath: { lifecycleId: 'tmp:door', events: ['open'] } }),
	scenario('tmp:s5', '依角色開門', ['tmp:r2'], { given: ['{{ref:role}}是 {{value:role}}'], examples: { inputs: ['role'], expects: ['access.allowed'], rows: [
		{ title: '管理員', source: 'requirement', values: { role: 'admin' }, expect: { 'access.allowed': 'yes' } },
		{ title: '訪客', source: 'requirement', values: { role: 'guest' }, expect: { 'access.allowed': 'no' } },
	] } }),
	{ op: 'create', kind: 'operation', alias: 'tmp:openDoor', data: { key: 'openDoor', title: '開門', outcomes: [{ key: 'opened', code: 'OPENED', title: '開了', kind: 'success' }, { key: 'rejected', code: 'REJECTED', title: '拒絕', kind: 'failure' }] } },
	{ op: 'create', kind: 'story', alias: 'tmp:st', data: { title: '管好出入口', actor: '管理員', goal: '控制誰能進門', value: '辦公室安全', motivates: ['tmp:f'] } },
]

const money = (value: string): JsonObject => ({ literal: { type: 'money', currency: 'TWD', value } })
/**
 * `fees` 分支多出來的內容，都在訪客登記（Feature x）底下：押金（金額名詞）；手續費的 Rule（Predicate「免收」讀押金，公式「手續費」讀
 * 「免收」）；它的例子表三列，第三列的預期故意寫錯（押金 600 免收，預期卻寫 100），而且門檻 500 的下面那一側（499）沒有例子；訪客證的
 * Rule 是一張只回答管理員的決策表（訪客是缺口）；訪客證編號（有樣式的文字名詞）和讀它的 Rule；折抵金額（可以不給的名詞）、讀它的決策表和例子列，來訪紀錄（有可以不給的欄位的清單）。情境 opens 示範 r2、測操作 openDoor，預期 opened（沒有 Rule 錨定它，算出唯一的成功 opened，通過）。
 */
const fees = (feature: string): readonly SemanticOperation[] => [
	{ op: 'create', kind: 'noun', alias: 'tmp:deposit', data: { key: 'deposit', title: '押金', definition: '訪客押的金額。', type: { type: 'money', currency: 'TWD', scale: 0, min: '0' } } },
	rule('tmp:fee', feature, '押金滿 500 元免收手續費，否則收 100 元。', { expression: {
		formulas: { fee: { title: '手續費', type: { type: 'money', currency: 'TWD', scale: 0, min: '0' }, expression: { op: 'if', condition: { predicate: 'waived' }, then: money('0'), else: money('100') } } },
		predicates: { waived: { title: '免收', predicate: { op: 'gte', args: [{ noun: 'deposit' }, money('500')] } } },
	} }),
	{ op: 'create', kind: 'scenario', alias: 'tmp:fees', data: { title: '手續費的例子', when: ['訪客登記'], then: ['看到手續費'], demonstrates: ['tmp:fee'], examples: { inputs: ['deposit'], expects: ['fee'], rows: [
		{ title: '剛好免收', source: 'requirement', values: { deposit: '500' }, expect: { fee: '0' } },
		{ title: '要收', source: 'requirement', values: { deposit: '0' }, expect: { fee: '100' } },
		{ title: '寫錯的', source: 'requirement', values: { deposit: '600' }, expect: { fee: '100' } },
	] } } },
	{ op: 'create', kind: 'scenario', alias: 'tmp:opens', data: { title: '管理員開門', when: ['呼叫 {{ref:openDoor}}'], then: ['門打開'], demonstrates: [ids.r2!], examples: { inputs: ['role'], expects: [{ outcome: true }], rows: [
		{ title: '管理員', source: 'requirement', values: { role: 'admin' }, expect: { outcome: 'opened' } },
	] } } },
	{ op: 'create', kind: 'noun', alias: 'tmp:passCode', data: { key: 'passCode', title: '訪客證編號', definition: '印在訪客證上的編號。', type: { type: 'text', pattern: '[A-Z]{2}[0-9]+', maxLength: 10 } } },
	rule('tmp:typed', feature, '輸入的編號不分大小寫，和訪客證上的相同才放行。', { expression: { predicates: { codeMatches: { title: '編號相同', predicate: { op: 'all', args: [
		{ op: 'matches', args: [{ noun: 'passCode' }], pattern: 'VT.*' },
		{ op: 'eq', args: [{ op: 'foldCase', arg: { noun: 'passCode' }, letters: 'ascii' }, { literal: { type: 'text', value: 'vt01' } }] },
	] } } }, properties: { foldsTheSame: { title: '換過大小寫的相同', assume: { op: 'matches', args: [{ noun: 'passCode' }], pattern: 'VT[^0-4a-z]+' }, holds: { op: 'eq', args: [{ op: 'foldCase', arg: { noun: 'passCode' }, letters: 'unicode' }, { op: 'foldCase', arg: { noun: 'passCode' }, letters: 'unicode' }] } } } } }),
	{ op: 'create', kind: 'noun', alias: 'tmp:voucher', data: { key: 'voucher', title: '折抵金額', definition: '訪客帶來的折價券，可以沒有。', type: { type: 'integer', min: '1', max: '100', optional: true } } },
	{ op: 'create', kind: 'noun', alias: 'tmp:visits', data: { key: 'visits', title: '來訪紀錄', definition: '每次來訪。', type: { type: 'list', maxItems: 5, ordered: true, fields: [{ key: 'host', type: { type: 'text' } }, { key: 'minutes', type: { type: 'integer', min: '0', optional: true } }] } } },
	rule('tmp:voucherRule', feature, '有折價券才少收。', { decisionTable: { key: 'voucherLevel', inputs: ['voucher'], outputs: [{ key: 'level', type: { type: 'enum', values: ['none', 'some'] } }], hitPolicy: 'unique', rules: [
		{ key: 'without', when: { voucher: { absent: true } }, then: { level: 'none' } },
		{ key: 'with', when: { voucher: { absent: false } }, then: { level: 'some' } },
	] } }),
	{ op: 'create', kind: 'scenario', alias: 'tmp:vouchers', data: { title: '帶不帶折價券', given: ['折抵金額是 {{value:voucher}}'], when: ['訪客登記'], then: ['看到金額'], demonstrates: ['tmp:voucherRule'], examples: { inputs: ['voucher'], expects: ['voucherLevel.level'], rows: [
		{ title: '沒帶', source: 'requirement', values: { voucher: null }, expect: { 'voucherLevel.level': 'none' } },
		{ title: '有帶', source: 'requirement', values: { voucher: '30' }, expect: { 'voucherLevel.level': 'some' } },
	] } } },
	{ op: 'create', kind: 'noun', alias: 'tmp:receipt', data: { key: 'receipt', title: '收據', definition: '登記之後給訪客的收據。', type: { type: 'record', fields: [{ key: 'deposit', title: '押金', type: { noun: 'deposit' } }, { key: 'refund', title: '退費', type: { type: 'record', optional: true, fields: [{ key: 'amount', title: '金額', type: { noun: 'deposit' } }, { key: 'voucher', type: { noun: 'voucher' } }] } }] } } },
	{ op: 'create', kind: 'noun', alias: 'tmp:luggage', data: { key: 'luggage', title: '行李', definition: '寄放的行李。', type: { type: 'record', fields: [{ key: 'bags', title: '袋子', type: { type: 'list', maxItems: 3, fields: [{ key: 'weight', title: '重量', type: { type: 'integer', min: '0', max: '99' } }, { key: 'tags', type: { type: 'list', optional: true, fields: [{ key: 'code', type: { type: 'text' } }] } }] } }] } } },
	rule('tmp:luggageRule', feature, '超過 20 公斤的袋子要另外放。', { expression: { formulas: { heavy: { title: '太重的袋數', type: { type: 'integer' }, expression: { op: 'count', list: { noun: 'luggage', follow: ['bags'] }, where: { op: 'gt', args: [{ field: 'weight' }, { literal: { type: 'integer', value: '20' } }] } } } } } }),
	{ op: 'create', kind: 'scenario', alias: 'tmp:luggages', data: { title: '有一袋太重', given: ['行李是 {{value:luggage}}'], when: ['寄放行李'], then: ['太重的有 {{value:heavy}} 袋'], demonstrates: ['tmp:luggageRule'], examples: { inputs: ['luggage'], expects: ['heavy'], rows: [
		{ title: '兩袋', source: 'requirement', values: { luggage: { bags: [{ weight: '21', tags: [{ code: 'A1' }] }, { weight: '5' }] } }, expect: { heavy: '1' } },
	] } } },
	rule('tmp:receiptRule', feature, '有退費才要簽名。', { expression: { predicates: { signs: { title: '要簽名', predicate: { op: 'isPresent', args: [{ noun: 'receipt', follow: ['refund'] }] } } } } }),
	{ op: 'create', kind: 'scenario', alias: 'tmp:receipts', data: { title: '有沒有退費', given: ['收據是 {{value:receipt}}'], when: ['訪客離開'], then: ['看要不要簽名'], demonstrates: ['tmp:receiptRule'], examples: { inputs: ['receipt'], expects: ['signs'], rows: [
		{ title: '沒有退費', source: 'requirement', values: { receipt: { deposit: '100' } }, expect: { signs: false } },
		{ title: '有退費', source: 'requirement', values: { receipt: { deposit: '600', refund: { amount: '600' } } }, expect: { signs: true } },
	] } } },
	{ op: 'create', kind: 'noun', alias: 'tmp:written', data: { key: 'writtenReceipt', title: '填寫的收據', definition: '還沒檢查的收據。', type: { noun: 'tmp:receipt', loosen: ['deposit', 'refund.voucher'] } } },
	{ op: 'create', kind: 'noun', alias: 'tmp:envelope', data: { key: 'envelope', title: '信封', definition: '裝收據。', type: { type: 'record', fields: [{ key: 'inside', type: { noun: 'receipt', loosen: ['deposit'] } }] } } },
	rule('tmp:receiptShape', feature, '收據一定有押金，折抵金額可以沒有。', { anchors: [{ nounId: 'receipt', kind: 'shape', fields: ['deposit', 'refund.voucher'] }] }),
	rule('tmp:pass', feature, '只有管理員的訪客證不用審核。', { decisionTable: { key: 'pass', inputs: ['role'], outputs: [{ key: 'review', type: { type: 'enum', values: ['skip', 'needed'] } }], hitPolicy: 'unique', rules: [{ key: 'admin', when: { role: 'admin' }, then: { review: 'skip' } }] } }),
]

/**
 * `effects` 分支多出來的內容（D463；設計 research/logic-extension.md §4.2），掛在訪客登記（Feature x）底下：換發訪客證的操作，效果移除、改、新增清單的筆，也改一個純量；
 * 另一個結果把整份清單換成公式。發訪客證的操作有一條只錨在它上面的 Rule 和一個用到它的情境（D550 (3)(9)）。main 和 `fees` 的內容不動，前面幾個測試數的操作和列數才不會變。
 */
const effects = (feature: string): readonly SemanticOperation[] => [
	{ op: 'create', kind: 'noun', alias: 'tmp:passes', data: { key: 'passes', title: '訪客證清單', definition: '發出去的訪客證。', type: { type: 'list', maxItems: 5, identity: 'code', fields: [{ key: 'code', title: '編號', type: { type: 'integer', min: '0', max: '9' } }, { key: 'uses', title: '次數', type: { type: 'integer', min: '0', max: '9' } }] } } },
	{ op: 'create', kind: 'noun', alias: 'tmp:lost', data: { key: 'lost', title: '遺失的編號', definition: '回報遺失的訪客證。', type: { type: 'integer', min: '0', max: '9' } } },
	{ op: 'create', kind: 'noun', alias: 'tmp:renewals', data: { key: 'renewals', title: '換發狀態', definition: '有沒有換發過。', type: { type: 'enum', values: ['none', 'renewed'] } } },
	{ op: 'create', kind: 'operation', alias: 'tmp:renewPass', data: { key: 'renewPass', title: '換發訪客證', params: ['lost'], outcomes: [{ key: 'renewed', code: 'RENEWED', title: '已換發', kind: 'success', changes: ['passes', 'renewals'] }, { key: 'cleaned', code: 'CLEANED', title: '只清理', kind: 'success', changes: ['passes'] }] } },
	{ op: 'create', kind: 'noun', alias: 'tmp:passNumber', data: { key: 'passNumber', title: '新的編號', definition: '系統編的新編號。', type: { type: 'text' } } },
	{ op: 'create', kind: 'noun', alias: 'tmp:gate', data: { key: 'gate', title: '領證的門', definition: '系統安排在哪個門領。', type: { type: 'enum', values: ['east', 'west'] } } },
	{ op: 'create', kind: 'operation', alias: 'tmp:issuePass', data: { key: 'issuePass', title: '發訪客證', outcomes: [{ key: 'issued', code: 'ISSUED', title: '已發', kind: 'success', choices: [{ noun: 'passNumber', fresh: true }, 'gate'] }, { key: 'closed', code: 'CLOSED', title: '不在開放時間', kind: 'failure' }] } },
	rule('tmp:openHours', feature, '開放時間才發訪客證。', { anchors: [{ operationId: 'issuePass', kind: 'condition', outcome: 'closed' }] }),
	scenario('tmp:afterHours', '下班後來領', ['tmp:openHours'], { when: ['呼叫 {{ref:issuePass}}'], then: ['看到不在開放時間'] }),
	// 示範 Feature 本身、什麼都沒引用的情境：「只看相關」時一個項目都不剩（D550 (3)）。
	scenario('tmp:lookAround', '只是來看看', [feature]),
	rule('tmp:gateChoice', feature, '只在東門領。', {
		anchors: [{ operationId: 'issuePass', kind: 'choice', outcome: 'issued', predicate: 'eastGate' }],
		expression: { predicates: { eastGate: { predicate: { op: 'eq', args: [{ noun: 'gate' }, { literal: { type: 'enum', value: 'east' } }] } } } },
	}),
	rule('tmp:renewal', feature, '換發時移除遺失的那一張，用過的歸零，再發一張新的。', {
		anchors: ['renewed', 'cleaned'].map(outcome => ({ operationId: 'renewPass', kind: 'effect', outcome })),
		expression: {
			formulas: { kept: { title: '留下的', type: { noun: 'passes' }, expression: { op: 'collect', list: 'passes' } } },
			effects: [
				{ outcome: 'renewed', set: {
					passes: { edit: {
						remove: { as: 'gone', where: { op: 'eq', args: [{ field: 'code', of: 'gone' }, { noun: 'lost' }] } },
						change: { as: 'used', where: { op: 'gt', args: [{ field: 'uses', of: 'used' }, { literal: { type: 'integer', value: '3' } }] }, set: { uses: { literal: { type: 'integer', value: '0' } } } },
						add: [{ record: { code: { noun: 'lost' }, uses: { literal: { type: 'integer', value: '1' } } } }],
					} },
					renewals: { literal: { type: 'enum', value: 'renewed' } },
				} },
				{ outcome: 'cleaned', set: { passes: { formula: 'kept' } } },
			],
		},
	}),
	// 狀態模型的欄位（17 §9.4）：一個操作改四個名詞，一開始分別是沒有值、有值、沒有寫，和建立主體的時候才寫；天氣由外面決定。
	{ op: 'create', kind: 'noun', alias: 'tmp:lockerId', data: { key: 'lockerId', title: '櫃號', definition: '哪一個置物櫃。', type: { type: 'text' } } },
	{ op: 'create', kind: 'lifecycle', alias: 'tmp:locker', data: { ...keyViewOf({ ...DOOR, subject: { title: '置物櫃', summary: '開和關' } } as never), per: { nounId: 'lockerId' } } as never },
	{ op: 'create', kind: 'noun', alias: 'tmp:holder', data: { key: 'holder', title: '借用人', definition: '現在借用的人。', type: { type: 'text', optional: true }, initial: null, per: { lifecycleId: 'tmp:locker' } } },
	{ op: 'create', kind: 'noun', alias: 'tmp:lent', data: { key: 'lent', title: '借出次數', definition: '總共借過幾次。', type: { type: 'integer', min: '0' }, initial: '0', per: 'system' } },
	{ op: 'create', kind: 'noun', alias: 'tmp:floor', data: { key: 'floor', title: '樓層', definition: '最後借出的樓層。', type: { type: 'integer', min: '0' } } },
	{ op: 'create', kind: 'noun', alias: 'tmp:weather', data: { key: 'weather', title: '天氣', definition: '外面有沒有下雨。', type: { type: 'boolean' }, outside: 'free' } },
	{ op: 'create', kind: 'operation', alias: 'tmp:openLocker', data: { key: 'openLocker', title: '開一個置物櫃', params: ['lockerId'], outcomes: [
		{ key: 'lentOut', code: 'LENT', title: '借出了', kind: 'success', creates: 'tmp:locker', whenExists: 'inUse', changes: ['holder', 'lent', 'floor'] },
		{ key: 'inUse', code: 'IN_USE', title: '有人在用', kind: 'failure' },
	] } },
	rule('tmp:stated', feature, '借出次數不會變成負的。'),
]

let server: WorkbenchServer
let browser: Browser
let admin: TestAccount
let remote: BareRepository
let slug: string
let engineHome: string
let ids: Readonly<Record<string, string>>

beforeAll(async () => {
	server = await startWorkbenchServer()
	browser = await chromium.launch({ headless: true })
	admin = { ...await createPasswordAccount({ home: server.home, admin: true }), nickname: 'admin' }
	engineHome = await makeDirectoryOutsideGit('specdesk-spec-browser-engine-')
	let engine!: FileNativePersistence
	remote = await createBareRepository({ prepare: async (workTree) => {
		engine = new FileNativePersistence({ worktreeRoot: workTree, dataDirectory: engineHome, schemaPolicy: PRODUCT_WORKSPACE_SCHEMA_POLICY, collections: PRODUCT_RESOURCE_COLLECTIONS, documents: PRODUCT_RESOURCE_DOCUMENTS })
		await createCurrentWorkspace(engine, { branches: { longLived: ['main', 'dev', 'fees', 'effects'], changeSetTargets: ['main', 'dev'], branchMerges: [], defaultTarget: 'main', archive: 'main' } })
		git(workTree, 'add', '-A')
		git(workTree, 'commit', '-q', '-m', 'workspace')
		git(workTree, 'branch', 'dev')
		const result = await write(engine, SEED)
		ids = Object.fromEntries(Object.entries(result.aliases).map(([alias, id]) => [alias.slice(4), id]))
	} })
	// dev 停在還沒有規格的 commit。
	git(remote.workTree, 'push', '-q', 'origin', 'dev')
	// fees 從 main 分出去，多寫一批內容；工作目錄再切回 main。
	git(remote.workTree, 'checkout', '-q', '-b', 'fees')
	const more = await write(engine, fees(ids.x!))
	ids = { ...ids, ...Object.fromEntries(Object.entries(more.aliases).map(([alias, id]) => [alias.slice(4), id])) }
	git(remote.workTree, 'add', '-A')
	git(remote.workTree, 'commit', '-q', '-m', 'fees')
	git(remote.workTree, 'push', '-q', 'origin', 'fees')
	git(remote.workTree, 'checkout', '-q', 'main')
	// effects 也從 main 分出去。
	git(remote.workTree, 'checkout', '-q', '-b', 'effects')
	const changing = await write(engine, effects(ids.x!))
	ids = { ...ids, ...Object.fromEntries(Object.entries(changing.aliases).map(([alias, id]) => [alias.slice(4), id])) }
	// 主張還不能用工具寫（17 §9.1），直接改檔案：畫面照樣要看得懂。
	const stated = join(remote.workTree, '.specdesk', 'semantic', 'rules', `${ids.stated}.json`)
	await writeFile(stated, `${JSON.stringify({ ...JSON.parse(await readFile(stated, 'utf8')) as JsonObject, expression: { claims: { [generateUuidV7()]: { key: 'neverTwice', title: '同一個櫃子不會借兩次', kind: 'absence', for: [ids.lockerId], after: { happens: { operationId: ids.openLocker, with: { [ids.lockerId!]: { noun: ids.lockerId } } } }, never: { op: 'lt', args: [{ noun: ids.lent }, { literal: { type: 'integer', value: '0' } }] } } } } }, null, '\t')}\n`)
	git(remote.workTree, 'add', '-A')
	git(remote.workTree, 'commit', '-q', '-m', 'effects')
	git(remote.workTree, 'push', '-q', 'origin', 'effects')
	git(remote.workTree, 'checkout', '-q', 'main')
	slug = `sp-${uniqueUsername('s').slice(-6)}`
	expect((await api('POST', '/api/projects', { name: 'Spec screens', slug })).status).toBe(201)
	for (const [method, path, body] of [['PUT', 'repository', { remoteUrl: remote.path }], ['PUT', 'repository/credential', { kind: 'none' }], ['POST', 'repository/verify'], ['POST', 'repository/clone']] as const) {
		const response = await api(method, `/api/projects/${slug}/${path}`, body)
		expect(response.status, `${method} ${path}: ${await response.clone().text()}`).toBe(200)
	}
	// 另外拿 PM 職責：開變更集（預覽用）。
	const roles = await (await api('GET', `/api/projects/${slug}/roles`)).json() as { roles: { id: string; template: string | null }[] }
	const roleIds = roles.roles.filter(role => ['project-admin', 'project-settings', 'pm'].includes(role.template ?? '')).map(role => role.id)
	expect((await api('PATCH', `/api/projects/${slug}/members/${admin.id}`, { roleIds })).status).toBe(200)
}, 90_000)

afterAll(async () => {
	await browser?.close()
	await server?.close()
	await remote?.dispose()
	if (engineHome) await rm(engineHome, { recursive: true, force: true })
})

async function api(method: string, path: string, body?: unknown): Promise<Response> {
	const cookie = await signIn(server.origin, admin)
	return fetch(`${server.origin}${path}`, { method, headers: { cookie: `${cookie.name}=${cookie.value}`, origin: server.origin, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
}

async function signedIn(): Promise<{ context: BrowserContext; page: Page }> {
	const cookie = await signIn(server.origin, admin)
	const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' })
	await context.addInitScript(() => {
		localStorage.setItem('nuxt-color-mode', 'light')
		localStorage.setItem('specdesk.workbench.locale', 'en-US')
		// 既有的斷言看的是作者模式的完整內容；閱讀模式另外測。
		// 這段在每次載入頁面時都會跑：只在還沒選過時設定，測試裡切換的選擇才留得住（重新載入、打開別的節點）。
		if (localStorage.getItem('specdesk.workbench.specMode') === null) localStorage.setItem('specdesk.workbench.specMode', 'author')
	})
	await context.addCookies([{ ...cookie, url: server.origin, httpOnly: true, sameSite: 'Lax' }])
	return { context, page: await context.newPage() }
}

async function close(context: BrowserContext, page: Page): Promise<void> {
	await page.unrouteAll({ behavior: 'ignoreErrors' })
	await context.close()
}

const go = (page: Page, path: string) => page.goto(`${server.origin}${path}`, { waitUntil: 'networkidle' })
const head = (branch: string) => git(remote.path, 'rev-parse', `refs/heads/${branch}`).trim()
/** 一組元素的某個屬性，照畫面上的順序。 */
const attributes = (page: Page, selector: string, name: string) => page.locator(selector).evaluateAll((items, attribute) => items.map(item => item.getAttribute(attribute)), name)
const search = (page: Page) => new URL(page.url()).searchParams
/** 一組元素的文字（`textContent`，SVG 裡的文字也讀得到），前後空白去掉、中間的空白併成一個。 */
const texts = async (page: Page, selector: string) => (await page.locator(selector).allTextContents()).map(text => text.replace(/\s+/gu, ' ').trim())
/** 打開一個來源的一個節點，等節點的內容讀到。 */
/**
 * 狀態圖上沒有被底蓋住的事件名稱：每個名稱後面要墊一塊和背景同色的底，蓋住整個名稱（字和字縫），而且畫在所有線之後，從名稱上穿過的線
 * 看不到（homelab 比對 #218）。
 */
async function uncoveredLabels(diagram: Locator): Promise<string[]> {
	return diagram.evaluate((svg) => {
		const lines = [...svg.querySelectorAll('[data-spec-state-edge-line]')]
		const found: string[] = []
		for (const group of svg.querySelectorAll('[data-spec-state-edge]')) {
			const text = group.querySelector('text') as SVGTextElement | null
			const box = svg.querySelector(`[data-spec-state-edge-label-box="${CSS.escape(group.getAttribute('data-spec-state-edge-key') ?? '')}"]`) as SVGRectElement | null
			const name = text?.textContent?.trim() ?? ''
			if (!text || !box) {
				found.push(`${name}: no box`)
				continue
			}
			const [inner, outer] = [text.getBBox(), box.getBBox()]
			if (outer.x > inner.x || outer.y > inner.y || outer.x + outer.width < inner.x + inner.width || outer.y + outer.height < inner.y + inner.height) found.push(`${name}: box smaller than the name`)
			if (lines.some(line => !(line.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING))) found.push(`${name}: box drawn before a line`)
			if (!(box.compareDocumentPosition(text) & Node.DOCUMENT_POSITION_FOLLOWING)) found.push(`${name}: box drawn over the name`)
		}
		return found
	})
}

async function openNode(page: Page, id: string, branch?: string): Promise<Locator> {
	await go(page, `/projects/${slug}/spec?${branch ? `branch=${branch}&` : ''}node=${id}`)
	const node = page.locator(`[data-spec-node][data-spec-node-id="${id}"]`)
	await node.locator('[data-spec-node-heading]').waitFor({ timeout: 15_000 })
	return node
}
/**
 * 打開一個可以收合的區塊（`SpecSection`）；已經展開就不動。分析的細節（例子怎麼用到 Rule、折疊圖、可用事件表）預設收合，使用者按過的選擇
 * 記在瀏覽器，同一個測試裡後面的節點會沿用。
 */
async function expand(section: Locator): Promise<void> {
	const toggle = section.locator('[data-spec-section-toggle]').first()
	if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click()
	await expect.poll(() => section.getAttribute('data-spec-section-open')).toBe('true')
}
/** 一行只有一個籠統的字（「Checked」「Verified」「Passed」），沒寫檢查了什麼（D265）。 */
const GENERIC_CHECK = /^\s*(?:checked|verified|validated|passed|ok)\s*$/imu

describe('semantic spec screens in the Workbench (P1-26, 11 §6)', () => {
	it('opens a Rule from the outline tree and shows its anchors, its decision table and what it relates to', async () => {
		const { context, page } = await signedIn()
		try {
			await go(page, `/projects/${slug}`)
			// 版面：一般的分頁是置中的欄，Spec 分頁用滿內容區的寬度。
			await page.locator('[data-project-tabs]').waitFor({ timeout: 15_000 })
			expect(await page.locator('[data-project-width]').getAttribute('data-project-width')).toBe('centered')
			await page.locator(`[data-project-tabs] a[href="/projects/${slug}/spec"]`).click()
			await page.locator('[data-spec-outline]').waitFor({ timeout: 15_000 })
			expect(await page.locator('[data-project-width]').getAttribute('data-project-width')).toBe('full')
			// 沒有指定來源時是新變更集的預設目標分支（這裡是 main，不是照名稱排第一的 dev）；畫面寫出看的是哪一份和它的 commit（D83、D84）。
			expect(await page.locator('[data-spec-source]').getAttribute('data-spec-source-kind')).toBe('branch')
			expect((await page.locator('[data-spec-source-branch]').innerText()).trim()).toBe('main')
			expect((await page.locator('[data-spec-source-commit]').innerText()).trim()).toBe(head('main').slice(0, 8))
			// 文字段落限制行寬，但來源框裡撐開的說明不受限，commit 仍然排在框的右邊。
			const sourceBox = (await page.locator('[data-spec-source]').boundingBox())!
			const commitBox = (await page.locator('[data-spec-source-commit]').boundingBox())!
			expect(sourceBox.x + sourceBox.width - (commitBox.x + commitBox.width)).toBeLessThan(48)
			// 規格大綱（11 §6〔共識：D457、D460〕）：使用者目標區在最前面（Story 連到它推動的 Feature）；正文照章的順序是章 → Feature → Rule，
			// 未分章在正文最後；Scenario 不在大綱裡；附錄 A 詞彙表、附錄 B 狀態模型（D363），有操作時另外有操作的附錄。
			expect(await attributes(page, '[data-spec-outline-group]', 'data-spec-outline-group')).toEqual(['goals', 'chapter', 'ungrouped', 'glossary', 'lifecycles', 'operations'])
			const story = page.locator(`[data-spec-outline-story="${ids.st}"]`)
			expect(await attributes(page, `[data-spec-outline-story="${ids.st}"] [data-spec-outline-goal-feature]`, 'data-spec-outline-goal-feature')).toEqual([ids.f])
			expect(await story.locator('[data-spec-outline-rule]').count()).toBe(0)
			// 沒有下一層的列（Story、Rule、名詞）沒有展開按鈕；Feature 有。
			expect(await page.locator(`[data-spec-outline-toggle="${ids.st}"], [data-spec-outline-toggle="${ids.r1}"], [data-spec-outline-toggle="${ids.role}"]`).count()).toBe(0)
			expect(await page.locator('[data-spec-outline-group="chapter"] h4').innerText()).toBe('訪客')
			expect(await attributes(page, '[data-spec-outline-group="chapter"] [data-spec-outline-feature]', 'data-spec-outline-feature')).toEqual([ids.x])
			expect(await page.locator('[data-spec-outline-group="ungrouped"] h4').innerText()).toBe('Ungrouped')
			const body = page.locator(`[data-spec-outline-group="ungrouped"] [data-spec-outline-feature="${ids.f}"]`)
			expect(await attributes(page, `[data-spec-outline-group="ungrouped"] [data-spec-outline-feature="${ids.f}"] [data-spec-outline-rule]`, 'data-spec-outline-rule')).toEqual([ids.r1, ids.r2, ids.r3, ids.r4])
			expect(await page.locator('[data-spec-outline] [data-spec-outline-kind="scenario"]').count()).toBe(0)
			expect(await page.locator(`[data-spec-outline-group="glossary"] [data-spec-outline-node="${ids.role}"]`).innerText()).toContain('角色')
			expect(await page.locator('[data-spec-outline-group="glossary"] h4').innerText()).toBe('Appendix A: Glossary')
			expect(await page.locator(`[data-spec-outline-group="lifecycles"] [data-spec-outline-node="${ids.door}"]`).innerText()).toContain('門')
			expect(await page.locator('[data-spec-outline-group="lifecycles"] h4').innerText()).toBe('Appendix B: State models')
			// 詞彙表的篩選比對名稱和 key（D460 第 (9) 點）。
			const filter = page.locator('input[data-spec-outline-glossary-filter], [data-spec-outline-glossary-filter] input').first()
			await filter.fill('ROLE')
			expect(await page.locator(`[data-spec-outline-group="glossary"] [data-spec-outline-node="${ids.role}"]`).count()).toBe(1)
			await filter.fill('沒有這個')
			await page.locator('[data-spec-outline-glossary-empty]').waitFor()
			await filter.fill('')
			// 收合再展開一個 Feature。
			await body.locator(`[data-spec-outline-toggle="${ids.f}"]`).click()
			await expect.poll(() => body.locator('[data-spec-outline-rule]').count()).toBe(0)
			await body.locator(`[data-spec-outline-toggle="${ids.f}"]`).click()
			await body.locator(`[data-spec-outline-rule="${ids.r1}"]`).waitFor()

			// 大綱的一列是真的連結：帶著 Ctrl 點開新分頁，這一頁不動。
			const r1Link = page.locator(`[data-spec-outline-node="${ids.r1}"]`).first()
			expect(new URL(await r1Link.getAttribute('href') ?? '', server.origin).searchParams.get('node')).toBe(ids.r1)
			const newTabRequest = context.waitForEvent('request', request => request.isNavigationRequest() && new URL(request.url()).searchParams.get('node') === ids.r1)
			await Promise.all([newTabRequest, r1Link.click({ modifiers: ['ControlOrMeta'] })])
			expect(search(page).get('node')).not.toBe(ids.r1)

			// 打開 r1：錨點（種類、Lifecycle、顯示字串）。
			await r1Link.focus()
			await page.keyboard.press('Enter')
			const node = page.locator(`[data-spec-node][data-spec-node-id="${ids.r1}"]`)
			await node.waitFor({ timeout: 15_000 })
			expect(search(page).get('node')).toBe(ids.r1)
			expect(await node.locator('[data-spec-node-heading]').innerText()).toContain('只有住戶能開門。')
			expect(await attributes(page, '[data-spec-anchor]', 'data-spec-anchor-kind')).toEqual(['permission'])
			expect((await node.locator('[data-spec-anchor] [data-spec-anchor-display]').innerText()).trim()).toBe('open')
			expect(await node.locator('[data-spec-anchor]').innerText()).toContain('門')
			expect(await page.locator(`[data-spec-outline-node="${ids.r1}"]`).first().getAttribute('aria-current')).toBe('true')
			// 摘要：種類、名稱和所屬的 Feature 在最上面；錨點是預設展開的區塊，標題旁邊寫出幾個。
			const summary = node.locator('[data-spec-node-summary]')
			expect(await summary.locator('[data-spec-node-heading]').count()).toBe(1)
			expect(await summary.locator(`[data-spec-node-link="${ids.f}"]`).innerText()).toContain('門禁')
			const anchorSection = node.locator('[data-spec-anchors]')
			expect(await anchorSection.getAttribute('data-spec-section-open')).toBe('true')
			expect((await anchorSection.locator('[data-spec-section-summary]').innerText()).trim()).toBe('1')
			// 收合錨點：內容不顯示、元素還在；再展開。
			await anchorSection.locator('[data-spec-section-toggle]').click()
			expect(await anchorSection.locator('[data-spec-section-toggle]').getAttribute('aria-expanded')).toBe('false')
			expect(await node.locator('[data-spec-anchor]').isVisible()).toBe(false)
			expect(await node.locator('[data-spec-anchor]').count()).toBe(1)
			await expand(anchorSection)
			expect(await node.locator('[data-spec-anchor]').isVisible()).toBe(true)
			// 寬螢幕的大綱固定在畫面上；收合之後節點的欄變寬，重新載入還是收合，再展開回來。
			const panel = page.locator('[data-spec-outline-panel]')
			expect(await panel.evaluate(element => getComputedStyle(element).position)).toBe('sticky')
			const narrow = (await node.boundingBox())!.width
			await page.locator('[data-spec-outline-panel-toggle]').click()
			expect(await panel.getAttribute('data-spec-outline-panel-open')).toBe('false')
			expect(await page.locator('[data-spec-outline-panel-toggle]').getAttribute('aria-expanded')).toBe('false')
			expect(await page.locator('[data-spec-outline]').isVisible()).toBe(false)
			await expect.poll(async () => (await node.boundingBox())!.width).toBeGreaterThan(narrow + 200)
			await page.reload({ waitUntil: 'networkidle' })
			await node.locator('[data-spec-node-heading]').waitFor({ timeout: 15_000 })
			expect(await panel.getAttribute('data-spec-outline-panel-open')).toBe('false')
			await page.locator('[data-spec-outline-panel-toggle]').click()
			await page.locator('[data-spec-outline]').waitFor()
			expect(await panel.getAttribute('data-spec-outline-panel-open')).toBe('true')
			// 局部關聯圖：一層是它的 Feature、錨定的 Lifecycle、示範它的 Scenario；兩層多出 Feature 另外連到的節點（D142）。
			const relations = page.locator('[data-spec-relations]')
			await relations.locator('[data-spec-relations-list]').waitFor({ timeout: 15_000 })
			const near = await attributes(page, '[data-spec-relations-node]', 'data-spec-relations-node')
			expect([...near].sort()).toEqual([ids.f, ids.door, ids.s1].sort())
			expect(await relations.locator('[data-spec-relations-point]').count()).toBe(4)
			await relations.locator('[data-spec-relations-depth="2"]').click()
			await relations.locator(`[data-spec-relations-node="${ids.st}"]`).waitFor({ timeout: 15_000 })
			expect(await relations.locator(`[data-spec-relations-node="${ids.st}"]`).getAttribute('data-spec-relations-distance')).toBe('2')

			// 打開 r2：決策表照輸入欄、輸出欄、每一列排出來。
			await page.locator(`[data-spec-outline-node="${ids.r2}"]`).first().click()
			const table = page.locator(`[data-spec-node][data-spec-node-id="${ids.r2}"] [data-spec-decision-table]`)
			await table.waitFor({ timeout: 15_000 })
			expect((await table.locator('[data-spec-table-input] bdi').allInnerTexts()).map(text => text.trim())).toEqual(['role'])
			expect((await table.locator('[data-spec-table-output] bdi').allInnerTexts()).map(text => text.trim())).toEqual(['allowed'])
			// 表頭的「條件」「結果」和欄名分兩行排，文字（螢幕閱讀器、複製）中間要有空格，不黏成「條件role」。
			for (const header of await table.locator('[data-spec-table-input], [data-spec-table-output]').allTextContents()) expect(header.trim()).toMatch(/\S\s+(?:role|allowed)$/u)
			const rows = (await table.locator('[data-spec-table-row]').allInnerTexts()).map(text => text.split(/\s+/u).filter(Boolean))
			expect(rows).toEqual([['admin', 'admin', 'yes'], ['guest', 'guest', 'no']])
			// 從節點走到別的節點：r2 的 Scenario。
			await page.locator(`[data-spec-node] [data-spec-node-link="${ids.s5}"]`).first().click()
			await page.locator(`[data-spec-node][data-spec-node-id="${ids.s5}"] [data-spec-steps]`).waitFor({ timeout: 15_000 })
			expect(await page.locator('[data-spec-page]').innerText()).not.toMatch(GENERIC_CHECK)
		}
		finally { await close(context, page) }
	}, 180_000)

	it('shows the traceability matrix with only the Scenario and Lifecycle columns, kind and level apart, and filters by Feature', async () => {
		const { context, page } = await signedIn()
		try {
			await go(page, `/projects/${slug}/spec`)
			await page.locator('[data-spec-view="matrix"]').click()
			const matrix = page.locator('[data-spec-matrix]')
			await matrix.locator('[data-spec-matrix-row]').first().waitFor({ timeout: 15_000 })
			expect(search(page).get('view')).toBe('matrix')
			// 沒啟用的模組沒有欄（D46）：第一階段只有 Scenario 和 Lifecycle。
			expect(await attributes(page, '[data-spec-matrix-column]', 'data-spec-matrix-column')).toEqual(['rule', 'evidence', 'scenario', 'lifecycle'])
			expect(await attributes(page, '[data-spec-matrix-row]', 'data-spec-matrix-row')).toEqual([ids.r1, ids.r2, ids.r3, ids.r4, ids.x1])
			expect(await attributes(page, '[data-spec-matrix-row]', 'data-spec-matrix-status')).toEqual(['covered', 'covered', 'covered', 'gap', 'gap'])
			expect(await matrix.locator('[data-spec-matrix-summary]').innerText()).toContain('Rules: 5 · With a basis: 3 · Gaps: 2')
			// 正規化覆蓋率（W-07，D402）：比例一行，statement 有數字卻沒有決策表、公式或 Predicate 的 Rule 有標記和提示。
			expect((await matrix.locator('[data-spec-matrix-normalization]').innerText()).trim()).toBe('Normalization: 3 of 5 rules have structured content')
			expect(await attributes(page, '[data-spec-matrix-normalization-hint]', 'data-spec-matrix-normalization-hint')).toHaveLength(1)
			expect((await matrix.locator(`[data-spec-matrix-row="${ids.x1}"] [data-spec-matrix-normalization-hint]`).innerText()).trim()).toBe('Number not checked')
			// 依據的種類和證據層級是兩個分開的標示（D312）。
			const r2 = matrix.locator(`[data-spec-matrix-row="${ids.r2}"]`)
			expect(await r2.locator('[data-spec-evidence-kind]').evaluateAll(items => items.map(item => item.getAttribute('data-spec-evidence-kind')))).toEqual(['scenario', 'decision_table'])
			expect(await r2.locator('[data-spec-evidence-level]').evaluateAll(items => items.map(item => item.getAttribute('data-spec-evidence-level')))).toEqual(['examples', 'proved'])
			expect((await r2.locator('[data-spec-evidence-kind="decision_table"]').innerText()).trim()).toBe('Decision table')
			expect((await r2.locator('[data-spec-evidence-level="proved"]').innerText()).trim()).toBe('Level: proved')
			// 每條有依據的 Rule 標出最強的層級，摘要依最強層級數（D451 (6)）；缺口沒有。
			expect((await r2.locator('[data-spec-matrix-strongest]').innerText()).trim()).toBe('Strongest level: proved')
			const strongest = await attributes(page, '[data-spec-matrix-strongest]', 'data-spec-matrix-strongest')
			expect(strongest).toHaveLength(3)
			const LEVEL_LABELS = { structure: 'structurally correct', examples: 'examples evaluate consistently', sampled: 'sampling passed', bounded: 'holds within a limited size', proved: 'proved' } as const
			const counted = Object.entries(LEVEL_LABELS).map(([level, text]) => `${text}: ${strongest.filter(item => item === level).length}`).join(' · ')
			expect((await matrix.locator('[data-spec-matrix-levels]').innerText()).trim()).toBe(`Rules with a basis by strongest level: ${counted}`)
			// 範例的目標、命中和斷言（D455 第 (1) 點）：r2 的決策表分支依結果數，沒有目標的 Rule 寫「只有文字」；細節列出每個目標的結果和有關的情境列。
			expect((await r2.locator('[data-spec-matrix-targets]').innerText()).trim()).toBe('Example targets: Passed: 2')
			expect((await matrix.locator(`[data-spec-matrix-row="${ids.r4}"] [data-spec-matrix-targets]`).innerText()).trim()).toBe('Text only: no target the examples can check (not modeled, or check it by hand)')
			expect((await matrix.locator('[data-spec-matrix-targets-summary]').innerText()).trim()).toBe('Example targets: Passed: 2 · Rules with text only: 4')
			// 操作的結果目標（D491 (2)、D492 (1)）：摘要下面列整個 Workspace 的，沒有通過的列的結果是缺口；一個操作用單數。
			const operations = matrix.locator('[data-spec-matrix-operations]')
			expect((await operations.locator('summary').innerText()).trim()).toBe('Operation outcome targets: 1 operation · Not hit: 2 · gaps (outcomes without a passing row): 2')
			await operations.locator('summary').click()
			expect(await operations.locator('[data-spec-matrix-outcome]').evaluateAll(items => items.map(item => [item.getAttribute('data-spec-matrix-outcome'), item.getAttribute('data-spec-matrix-target-result')]))).toEqual([['opened', 'not_hit'], ['rejected', 'not_hit']])
			expect((await operations.locator('[data-spec-matrix-outcome="opened"]').innerText()).trim()).toBe('opened: Not hit: coverage gap')
			expect(await r2.locator('[data-spec-matrix-target]').evaluateAll(items => items.map(item => [item.getAttribute('data-spec-matrix-target'), item.getAttribute('data-spec-matrix-target-result')]))).toEqual([['decision_branch', 'passed'], ['decision_branch', 'passed']])
			await r2.locator('[data-spec-matrix-details] summary').click()
			expect(await r2.locator('[data-spec-matrix-target]').first().innerText()).toContain('Decision table branch admin: Expected values through it match')
			expect(await r2.locator('[data-spec-matrix-target]').first().innerText()).toContain('依角色開門: Passed (rows: 1)')
			// 空格就是缺口。
			expect(await matrix.locator('[data-spec-matrix-gap]').count()).toBe(2)
			expect(await matrix.locator(`[data-spec-matrix-row="${ids.r4}"] [data-spec-evidence]`).count()).toBe(0)
			// permission 錨點的事件可達不是依據，另外寫出來；每個檢查標示寫的是實際檢查了什麼（D264、D265）。
			const r1 = matrix.locator(`[data-spec-matrix-row="${ids.r1}"]`)
			expect(await r1.locator('[data-spec-anchor-status]').getAttribute('data-spec-anchor-status')).toBe('event_reachable')
			expect(await r1.locator('[data-spec-matrix-cell="lifecycle"]').innerText()).toContain('Event reachable (not a basis)')
			// Lifecycle 格的檢查標示就寫在那一格裡（11 §6），不是只收在「檢查的細節」。
			expect((await r1.locator('[data-spec-matrix-cell="lifecycle"] [data-spec-mark="anchored_event_on_derived_path"]').innerText()).trim()).toBe('The anchored event appears on a derived path')
			expect((await r1.locator('[data-spec-matrix-cell="scenario"] [data-spec-mark="event_path_replay"]').innerText()).trim()).toBe('The event path replayed on the Lifecycle')
			const marks = await matrix.locator('[data-spec-mark]').allInnerTexts()
			expect(marks.length).toBeGreaterThan(0)
			for (const mark of marks) expect(mark.trim().split(/\s+/u).length, mark).toBeGreaterThan(3)
			expect(await page.locator('[data-spec-page]').innerText()).not.toMatch(GENERIC_CHECK)

			// 用 Feature 篩選：只剩那個 Feature 的 Rule，網址帶著篩選。
			await matrix.locator('[data-spec-matrix-filter]').click()
			await page.getByRole('option', { name: '訪客登記', exact: true }).click()
			await expect.poll(() => attributes(page, '[data-spec-matrix-row]', 'data-spec-matrix-row'), { timeout: 15_000 }).toEqual([ids.x1])
			expect(search(page).get('feature')).toBe(ids.x)
			expect(await matrix.locator('[data-spec-matrix-summary]').innerText()).toContain('Whole Workspace. Rules: 5 · With a basis: 3 · Gaps: 2')
			expect((await matrix.locator('[data-spec-matrix-normalization]').innerText()).replace(/\s+/gu, ' ').trim()).toBe('Normalization: 0 of 1 rules have structured content Whole Workspace: 3 of 5')
			expect(await matrix.locator('[data-spec-matrix-levels]').innerText()).toContain('Whole Workspace: structurally correct')
			await matrix.locator('[data-spec-matrix-filter]').click()
			await page.getByRole('option', { name: 'All features', exact: true }).click()
			await expect.poll(() => page.locator('[data-spec-matrix-row]').count(), { timeout: 15_000 }).toBe(5)
			expect(search(page).has('feature')).toBe(false)
			// 篩選放在網址上：直接打開帶篩選的連結。
			await go(page, `/projects/${slug}/spec?view=matrix&feature=${ids.f}`)
			await expect.poll(() => attributes(page, '[data-spec-matrix-row]', 'data-spec-matrix-row'), { timeout: 15_000 }).toEqual([ids.r1, ids.r2, ids.r3, ids.r4])
			// 從矩陣走到 Rule 的節點檢視。
			await page.locator(`[data-spec-matrix-rule-link="${ids.r3}"]`).click()
			// 節點檢視的外框先出現，內容讀到才有：等錨點出來再看。
			await page.locator(`[data-spec-node][data-spec-node-id="${ids.r3}"] [data-spec-anchor]`).first().waitFor({ timeout: 15_000 })
			expect(await attributes(page, '[data-spec-anchor]', 'data-spec-anchor-kind')).toEqual(['invariant'])
		}
		finally { await close(context, page) }
	}, 180_000)

	it('reads another long-lived branch and previews an open change set', async () => {
		const { context, page } = await signedIn()
		try {
			// dev 還沒有規格：大綱是空的，寫出來。
			await go(page, `/projects/${slug}/spec`)
			await page.locator('[data-spec-outline]').waitFor({ timeout: 15_000 })
			await page.locator('[data-spec-source-branch]').click()
			await page.getByRole('option', { name: 'dev', exact: true }).click()
			await page.locator('[data-spec-outline-empty]').waitFor({ timeout: 15_000 })
			expect(search(page).get('branch')).toBe('dev')
			expect((await page.locator('[data-spec-source-commit]').innerText()).trim()).toBe(head('dev').slice(0, 8))

			// 開啟中的變更集：詳細頁有「預覽規格」，進去看的是變更集的內容。
			const opened = await api('POST', `/api/projects/${slug}/change-sets`, { title: 'Door rules' })
			expect(opened.status, await opened.clone().text()).toBe(201)
			const changeSetId = (await opened.json() as { changeSet: { id: string } }).changeSet.id
			await go(page, `/projects/${slug}/change-sets/${changeSetId}`)
			await page.locator('[data-change-set-spec-preview]').click()
			await page.locator('[data-spec-outline]').waitFor({ timeout: 15_000 })
			expect(search(page).get('changeSetId')).toBe(changeSetId)
			expect(await page.locator('[data-spec-source]').getAttribute('data-spec-source-kind')).toBe('change-set')
			expect(await page.locator('[data-spec-source-change-set]').innerText()).toContain('Door rules')
			// 手機寬度：說明自己一行，按鈕換到下一行，不擠成一直欄。
			const viewport = page.viewportSize()!
			await page.setViewportSize({ width: 375, height: 812 })
			const help = (await page.locator('[data-spec-source-help]').boundingBox())!
			const back = (await page.locator('[data-spec-source-back]').boundingBox())!
			expect(help.width).toBeGreaterThan(250)
			expect(back.y).toBeGreaterThanOrEqual(help.y + help.height)
			await page.setViewportSize(viewport)
			await page.locator(`[data-spec-outline-feature="${ids.f}"] [data-spec-outline-rule="${ids.r4}"]`).waitFor({ timeout: 15_000 })
			// 預覽裡的連結留在預覽裡。
			await page.locator(`[data-spec-outline-node="${ids.r4}"]`).first().click()
			await page.locator(`[data-spec-node][data-spec-node-id="${ids.r4}"]`).waitFor({ timeout: 15_000 })
			expect(search(page).get('changeSetId')).toBe(changeSetId)
			await page.locator('[data-spec-source-back]').click()
			await page.waitForURL(url => url.pathname.endsWith(`/change-sets/${changeSetId}`), { timeout: 15_000 })
		}
		finally { await close(context, page) }
	}, 180_000)

	it('shows only what the current query read: no rows of the previous filter while the next one loads or fails, no late or newer-commit page appended', async () => {
		const { context, page } = await signedIn()
		try {
			// 控制矩陣的讀取：第一頁可以擋住、換成失敗，或假裝還有下一頁；下一頁擋到放行為止，內容是一列畫面上沒有的 Rule。
			type Matrix = { rows: { rule: { id: string } }[]; gitCommit: string; [key: string]: unknown }
			const LATE = '01a2755a-0000-7000-8000-00000000beef'
			const control: { hold?: Promise<void>; fail?: string; more: boolean; pageGate: Promise<void>; pageCommit?: string } = { more: false, pageGate: Promise.resolve() }
			await page.route(url => url.pathname === `/api/projects/${slug}/semantic/traceability`, async (route) => {
				const url = new URL(route.request().url())
				const feature = url.searchParams.get('feature')
				if (url.searchParams.get('offset') !== '0') {
					await control.pageGate
					url.searchParams.set('offset', '0')
					const response = await route.fetch({ url: url.toString() })
					const body = await response.json() as Matrix
					const rest: Record<string, unknown> = { ...body }
					delete rest.nextOffset
					await route.fulfill({ response, json: { ...rest, rows: [{ ...body.rows[0]!, rule: { ...body.rows[0]!.rule, id: LATE } }], ...(control.pageCommit ? { gitCommit: control.pageCommit } : {}) } })
					return
				}
				if (feature !== null && feature === control.fail) {
					await route.fulfill({ status: 404, json: { code: 'semantic.node_not_found', message: 'No such Feature in this source.' } })
					return
				}
				if (feature === ids.x && control.hold) await control.hold
				const response = await route.fetch()
				const body = await response.json() as Matrix
				await route.fulfill({ response, json: control.more ? { ...body, nextOffset: 100, total: body.rows.length + 1 } : body })
			})
			await go(page, `/projects/${slug}/spec?view=matrix`)
			const matrix = page.locator('[data-spec-matrix]')
			const shown = () => attributes(page, '[data-spec-matrix-row]', 'data-spec-matrix-row')
			const pick = async (name: string) => {
				await matrix.locator('[data-spec-matrix-filter]').click()
				await page.getByRole('option', { name, exact: true }).click()
			}
			const everything = [ids.r1, ids.r2, ids.r3, ids.r4, ids.x1]
			const doors = [ids.r1, ids.r2, ids.r3, ids.r4]
			await expect.poll(shown, { timeout: 15_000 }).toEqual(everything)

			// 換了篩選、新的還沒讀回來：上一個篩選的列和摘要不留在畫面上；讀回來才顯示。
			let release = (): void => {}
			control.hold = new Promise<void>((resolve) => { release = resolve })
			await pick('訪客登記')
			await expect.poll(shown, { timeout: 15_000 }).toEqual([])
			expect(await matrix.locator('[data-spec-matrix-summary]').count()).toBe(0)
			expect(await matrix.locator('[data-load-error]').count()).toBe(0)
			release()
			await expect.poll(shown, { timeout: 15_000 }).toEqual([ids.x1])
			delete control.hold

			// 這個篩選讀取失敗：寫出錯誤，不拿別的篩選的列來顯示；篩選的選單還在，可以換回去。
			await pick('All features')
			await expect.poll(shown, { timeout: 15_000 }).toEqual(everything)
			control.fail = ids.x!
			await pick('訪客登記')
			await matrix.locator('[data-load-error]').waitFor({ timeout: 15_000 })
			expect(await shown()).toEqual([])
			delete control.fail
			await pick('All features')
			await expect.poll(shown, { timeout: 15_000 }).toEqual(everything)
			expect(await matrix.locator('[data-load-error]').count()).toBe(0)

			// 按了「載入更多」、還沒回來就換篩選：晚回來的那一頁不接到新的篩選後面。
			control.more = true
			await pick('門禁')
			await expect.poll(shown, { timeout: 15_000 }).toEqual(doors)
			let releasePage = (): void => {}
			control.pageGate = new Promise<void>((resolve) => { releasePage = resolve })
			await matrix.locator('[data-spec-matrix-more]').click()
			control.more = false
			await pick('All features')
			await expect.poll(shown, { timeout: 15_000 }).toEqual(everything)
			const late = page.waitForResponse(response => new URL(response.url()).searchParams.get('offset') === '100', { timeout: 15_000 })
			releasePage()
			await late
			await page.waitForTimeout(600)
			expect(await shown()).toEqual(everything)

			// 下一頁讀到的是另一個 commit（來源在兩頁之間往前走了）：不接上去，整份從第一頁重讀。
			control.more = true
			control.pageGate = Promise.resolve()
			control.pageCommit = 'f'.repeat(40)
			await pick('門禁')
			await expect.poll(shown, { timeout: 15_000 }).toEqual(doors)
			const reread = page.waitForResponse((response) => {
				const url = new URL(response.url())
				return url.pathname.endsWith('/semantic/traceability') && url.searchParams.get('offset') === '0'
			}, { timeout: 15_000 })
			await matrix.locator('[data-spec-matrix-more]').click()
			await reread
			await page.waitForTimeout(600)
			expect(await shown()).toEqual(doors)
			// 同一個 commit 的下一頁照常接在後面。
			delete control.pageCommit
			await matrix.locator('[data-spec-matrix-more]').click()
			await expect.poll(shown, { timeout: 15_000 }).toEqual([...doors, LATE])

			// 一打開就是讀不到的篩選（例如連結裡的 Feature 後來不在了）：還沒讀到任何一份，篩選的選單也在，可以換回全部。
			control.more = false
			control.fail = ids.x!
			await go(page, `/projects/${slug}/spec?view=matrix&feature=${ids.x}`)
			await matrix.locator('[data-load-error]').waitFor({ timeout: 15_000 })
			expect(await shown()).toEqual([])
			delete control.fail
			await pick('All features')
			await expect.poll(shown, { timeout: 15_000 }).toEqual(everything)
			expect(search(page).has('feature')).toBe(false)
		}
		finally { await close(context, page) }
	}, 180_000)

	it('reads the outline once, shows the last one right away on coming back, and keeps it only until the new read says otherwise (#427)', async () => {
		const { context, page } = await signedIn()
		try {
			let reads = 0
			let held: Promise<void> | undefined
			let fails = false
			await page.route(url => url.pathname === `/api/projects/${slug}/semantic`, async (route) => {
				reads += 1
				await held
				if (fails) await route.fulfill({ status: 409, json: { code: 'semantic.source_unavailable', message: 'The source cannot be read right now.' } })
				else await route.fallback()
			})
			const node = page.locator(`[data-spec-outline-node="${ids.r1}"]`).first()
			const leave = async () => {
				await page.locator('[data-project-tab="inbox"]').click()
				await page.locator('[data-inbox]').waitFor({ timeout: 15_000 })
			}
			const back = () => page.locator('[data-project-tab="spec"]').click()
			await go(page, `/projects/${slug}/spec`)
			await node.waitFor({ timeout: 15_000 })
			expect(reads).toBe(1)

			// 回來時新的讀取還沒有結果，上次的大綱已經在畫面上；commit 相同，讀完之後列不重畫。
			await leave()
			let release = () => {}
			held = new Promise<void>((resolve) => { release = resolve })
			await back()
			await node.waitFor({ timeout: 15_000 })
			await expect.poll(() => reads, { timeout: 15_000 }).toBe(2)
			await node.evaluate((element) => { element.setAttribute('data-same-element', 'true') })
			const answered = page.waitForResponse(response => new URL(response.url()).pathname === `/api/projects/${slug}/semantic`)
			release()
			await answered
			await page.waitForLoadState('networkidle')
			expect(await node.getAttribute('data-same-element')).toBe('true')

			// 帶著節點回來、來源已經往前走：大綱讀到之前只有上次的樹，不寫舊的 commit，也不先顯示新的節點內容。
			const MOVED = 'f'.repeat(40)
			await node.click()
			const content = page.locator(`[data-spec-node][data-spec-node-id="${ids.r1}"]`)
			await content.waitFor({ timeout: 15_000 })
			await leave()
			let nodeReads = 0
			const moving = (url: URL) => url.pathname.startsWith(`/api/projects/${slug}/semantic`)
			await page.route(moving, async (route) => {
				if (new URL(route.request().url()).pathname === `/api/projects/${slug}/semantic`) await held
				else if (route.request().url().includes(`/nodes/${ids.r1}`)) nodeReads += 1
				const response = await route.fetch()
				await route.fulfill({ response, json: { ...await response.json() as Record<string, unknown>, gitCommit: MOVED } })
			})
			held = new Promise<void>((resolve) => { release = resolve })
			await page.goBack()
			await node.waitFor({ timeout: 15_000 })
			expect(await page.locator('[data-spec-source-commit]').count()).toBe(0)
			expect(await content.count()).toBe(0)
			expect(nodeReads).toBe(0)
			release()
			await content.locator('[data-spec-node-heading]').waitFor({ timeout: 15_000 })
			expect((await page.locator('[data-spec-source-commit]').innerText()).trim()).toBe(MOVED.slice(0, 8))
			await page.waitForLoadState('networkidle')
			expect(nodeReads).toBe(1)
			await page.unroute(moving)

			// 回來時讀不到：寫出錯誤，不拿上次的內容頂替。
			await leave()
			held = undefined
			fails = true
			await back()
			await page.locator('[data-spec-outline-error]').waitFor({ timeout: 15_000 })
			expect(await page.locator('[data-spec-outline]').count()).toBe(0)
		}
		finally { await close(context, page) }
	}, 120_000)

	it('writes the commit that is on screen: when a panel reads a newer commit than the outline, the outline is read again', async () => {
		const { context, page } = await signedIn()
		try {
			// 來源「往前走了」之後，每一個讀取回來的 commit 都換成新的那一個；大綱的讀取可以換成失敗。
			let moved: string | undefined
			let outlineFails = false
			await page.route(url => url.pathname === `/api/projects/${slug}/semantic` || url.pathname.startsWith(`/api/projects/${slug}/semantic/`), async (route) => {
				if (outlineFails && new URL(route.request().url()).pathname === `/api/projects/${slug}/semantic`) {
					await route.fulfill({ status: 409, json: { code: 'semantic.source_unavailable', message: 'The source cannot be read right now.' } })
					return
				}
				if (moved === undefined) {
					await route.fallback()
					return
				}
				const response = await route.fetch()
				if (!response.ok()) {
					await route.fulfill({ response })
					return
				}
				await route.fulfill({ response, json: { ...await response.json() as Record<string, unknown>, gitCommit: moved } })
			})
			const MOVED = 'f'.repeat(40)
			await go(page, `/projects/${slug}/spec`)
			await page.locator('[data-spec-outline]').waitFor({ timeout: 15_000 })
			const commit = async () => (await page.locator('[data-spec-source-commit]').innerText()).trim()
			expect(await commit()).toBe(head('main').slice(0, 8))
			// 打開一個節點：節點讀到的是新的 commit，大綱跟著重讀，畫面寫的 commit 就是節點顯示的那一個。
			moved = MOVED
			await page.locator(`[data-spec-outline-node="${ids.r1}"]`).first().click()
			await page.locator(`[data-spec-node][data-spec-node-id="${ids.r1}"] [data-spec-anchor]`).first().waitFor({ timeout: 15_000 })
			await expect.poll(commit, { timeout: 15_000 }).toBe(MOVED.slice(0, 8))
			// 大綱還在，節點也還開著。
			expect(await page.locator(`[data-spec-outline-node="${ids.r1}"]`).first().getAttribute('aria-current')).toBe('true')
			await page.locator('[data-spec-relations-list]').waitFor({ timeout: 15_000 })

			// 來源又往前走，這次大綱重讀失敗：寫出錯誤，已經讀到的大綱和打開的節點都還在；重試成功後 commit 跟上。
			const AGAIN = 'e'.repeat(40)
			moved = AGAIN
			outlineFails = true
			await page.locator(`[data-spec-outline-node="${ids.r3}"]`).first().click()
			await page.locator(`[data-spec-node][data-spec-node-id="${ids.r3}"] [data-spec-anchor]`).first().waitFor({ timeout: 15_000 })
			await page.locator('[data-spec-outline-error]').waitFor({ timeout: 15_000 })
			expect(await page.locator(`[data-spec-outline-node="${ids.r3}"]`).first().getAttribute('aria-current')).toBe('true')
			expect(await attributes(page, '[data-spec-anchor]', 'data-spec-anchor-kind')).toEqual(['invariant'])
			expect(await commit()).toBe(MOVED.slice(0, 8))
			outlineFails = false
			await page.locator('[data-spec-outline-error]').getByRole('button', { name: 'Retry', exact: true }).click()
			await expect.poll(commit, { timeout: 15_000 }).toBe(AGAIN.slice(0, 8))
			expect(await page.locator('[data-spec-outline-error]').count()).toBe(0)
			expect(await page.locator(`[data-spec-node][data-spec-node-id="${ids.r3}"] [data-spec-anchor]`).count()).toBe(1)

			// 矩陣檢視也一樣：矩陣讀到更新的 commit、大綱重讀失敗時，錯誤寫在畫面上（不會默默留著舊的 commit），重試之後跟上。
			const THIRD = 'd'.repeat(40)
			moved = THIRD
			outlineFails = true
			await page.locator('[data-spec-view="matrix"]').click()
			await page.locator('[data-spec-matrix-row]').first().waitFor({ timeout: 15_000 })
			await page.locator('[data-spec-outline-error]').waitFor({ timeout: 15_000 })
			expect(await commit()).toBe(AGAIN.slice(0, 8))
			expect(await page.locator('[data-spec-matrix-row]').count()).toBe(5)
			outlineFails = false
			await page.locator('[data-spec-outline-error]').getByRole('button', { name: 'Retry', exact: true }).click()
			await expect.poll(commit, { timeout: 15_000 }).toBe(THIRD.slice(0, 8))
			expect(await page.locator('[data-spec-outline-error]').count()).toBe(0)
			expect(await page.locator('[data-spec-matrix-row]').count()).toBe(5)
		}
		finally { await close(context, page) }
	}, 180_000)

	it('shows a Lifecycle as a model check, a state diagram with the same content as a table, the fold and the enabled events on demand', async () => {
		const { context, page } = await signedIn()
		try {
			const node = await openNode(page, ids.door!)
			// 模型檢查：寫出做了哪兩項、做到哪裡，找到的東西一筆一筆列出來；有東西時不寫「兩項都沒有發現問題」。
			const check = node.locator('[data-spec-lifecycle-check]')
			await check.waitFor({ timeout: 15_000 })
			expect(await check.getAttribute('data-spec-lifecycle-status')).toBe('complete')
			expect(await check.innerText()).toContain('The model definition and its assertions were both checked within the budget.')
			expect(await check.innerText()).not.toContain('Neither found a problem.')
			expect((await attributes(page, '[data-spec-lifecycle-check] [data-spec-finding]', 'data-spec-finding')).sort()).toEqual(['lifecycle.event_wording_missing', 'lifecycle.event_wording_missing', 'lifecycle.state_wording_missing', 'lifecycle.state_wording_missing'])
			// 狀態圖：一個 member 一張；圖是輔助（aria-hidden），兩個狀態、兩條轉換、一個起點。
			expect(await node.locator('[data-spec-lifecycle-diagram]').count()).toBe(1)
			const diagram = node.locator('[data-spec-lifecycle-diagram] [data-spec-state-diagram]')
			expect(await diagram.getAttribute('aria-hidden')).toBe('true')
			expect((await texts(page, '[data-spec-lifecycle-diagram] [data-spec-state-node]')).sort()).toEqual(['closed', 'opened'])
			expect((await texts(page, '[data-spec-lifecycle-diagram] [data-spec-state-edge]')).sort()).toEqual(['close', 'open'])
			expect(await diagram.locator('[data-spec-state-start]').count()).toBe(1)
			await expect.poll(() => uncoveredLabels(diagram), { timeout: 15_000 }).toEqual([])
			// 同樣的內容在圖底下的表格：每個狀態一列，寫出起始狀態和每一條轉換。
			const states = node.locator('[data-spec-lifecycle-state]')
			expect(await texts(page, '[data-spec-lifecycle-state] th code')).toEqual(['closed', 'opened'])
			expect(await states.nth(0).locator('th').innerText()).toContain('Initial')
			expect(await states.nth(1).locator('th').innerText()).not.toContain('Initial')
			expect(await texts(page, '[data-spec-lifecycle-state]:nth-child(1) [data-spec-lifecycle-transition] code')).toEqual(['open', 'opened'])
			expect(await texts(page, '[data-spec-lifecycle-state]:nth-child(2) [data-spec-lifecycle-transition] code')).toEqual(['close', 'closed'])
			// 沒有宣告折疊：照實寫，不畫空的圖。
			expect(await node.locator('[data-spec-lifecycle-folded] [data-spec-lifecycle-folded-none]').count()).toBe(1)
			expect(await node.locator('[data-spec-lifecycle-folded] [data-spec-state-diagram]').count()).toBe(0)
			// 可用事件表按了才算：每個可達狀態一列，每個事件一欄，寫出會到哪個狀態或「不能發生」。
			// 折疊圖和可用事件表是預設收合的區塊。
			expect(await node.locator('[data-spec-lifecycle-folded]').getAttribute('data-spec-section-open')).toBe('false')
			const enabled = node.locator('[data-spec-lifecycle-enabled]')
			expect(await enabled.getAttribute('data-spec-section-open')).toBe('false')
			await expand(enabled)
			expect(await enabled.locator('[data-spec-lifecycle-enabled-table]').count()).toBe(0)
			await enabled.locator('[data-spec-lifecycle-enabled-load]').click()
			const table = enabled.locator('[data-spec-lifecycle-enabled-table]')
			await table.waitFor({ timeout: 15_000 })
			expect(await texts(page, '[data-spec-lifecycle-enabled-table] thead th code')).toEqual(['open', 'close'])
			expect(await texts(page, '[data-spec-lifecycle-enabled-row] th code')).toEqual(['closed', 'opened'])
			const rows = table.locator('[data-spec-lifecycle-enabled-row]')
			expect((await rows.nth(0).locator('td').nth(0).locator('code').innerText()).trim()).toBe('opened')
			expect((await rows.nth(0).locator('td').nth(1).innerText()).trim()).toBe('Cannot happen')
			expect((await rows.nth(1).locator('td').nth(0).innerText()).trim()).toBe('Cannot happen')
			expect((await rows.nth(1).locator('td').nth(1).locator('code').innerText()).trim()).toBe('closed')
			expect(await enabled.locator('[data-spec-lifecycle-enabled-load]').count()).toBe(0)
			expect(await page.locator('[data-spec-page]').innerText()).not.toMatch(GENERIC_CHECK)
		}
		finally { await close(context, page) }
	}, 180_000)

	it('shows what the decision table checker found and the regions, a noun with its type and who references it, and each example cell as consistent', async () => {
		const { context, page } = await signedIn()
		try {
			// r2 的決策表：完整分析，沒有缺口、沒有矛盾，各自寫成一句；每個結果值和每一列的區域收在可以展開的清單裡。
			const rule = await openNode(page, ids.r2!)
			// 沒有標示的數字（W-08，D413）：statement 的文字裡沒有數字時不顯示這一塊。
			expect(await rule.locator('[data-spec-node-unmarked-numbers]').count()).toBe(0)
			const check = rule.locator('[data-spec-decision-check]')
			await check.waitFor({ timeout: 15_000 })
			expect(await check.getAttribute('data-spec-decision-status')).toBe('complete')
			expect(await check.innerText()).toContain('Full analysis: every combination of inputs was examined.')
			expect(await attributes(page, '[data-spec-decision-existence]', 'data-spec-decision-existence')).toEqual(['gap', 'contradiction'])
			expect(await attributes(page, '[data-spec-decision-existence]', 'data-spec-decision-exists')).toEqual(['none', 'none'])
			expect(await check.locator('[data-spec-decision-existence="gap"]').innerText()).toContain('No gap: every combination of inputs is answered by a row.')
			expect(await check.locator('[data-spec-decision-existence="contradiction"]').innerText()).toContain('No contradiction')
			expect(await check.locator('[data-spec-decision-gaps]').count()).toBe(0)
			expect(await check.locator('[data-spec-decision-groups]').count()).toBe(0)
			expect(await check.locator('[data-spec-finding]').count()).toBe(0)
			const outputs = check.locator('[data-spec-decision-outputs]')
			await outputs.locator('summary').click()
			await outputs.locator('[data-spec-region]').first().waitFor()
			expect(await outputs.locator('[data-spec-region]').count()).toBe(2)
			expect(await texts(page, '[data-spec-decision-outputs] [data-spec-region-box] td')).toEqual(['admin', 'guest'])
			expect(await outputs.innerText()).toContain('yes')
			const regions = check.locator('[data-spec-decision-rule-regions]')
			await regions.locator('summary').click()
			await regions.locator('[data-spec-region]').first().waitFor()
			// 每一列：命中的區域和決定結果的區域各一個。
			expect(await regions.locator('[data-spec-region]').count()).toBe(4)
			expect(await check.locator('[data-spec-decision-guards]').count()).toBe(0)
			// 這條 Rule 沒有公式和 Predicate：例子上沒有值可以列，照實寫。
			// 例子怎麼用到這條 Rule 是預設收合的區塊；沒有沒涵蓋的地方時，標題旁邊不寫東西。
			const examples = rule.locator('[data-spec-rule-examples]')
			expect(await examples.getAttribute('data-spec-section-open')).toBe('false')
			await expand(examples)
			await examples.locator('[data-spec-rule-examples-empty]').waitFor({ timeout: 15_000 })
			expect(await examples.locator('[data-spec-rule-examples-summary]').count()).toBe(0)
			expect(await examples.locator('[data-spec-rule-examples-values]').count()).toBe(0)
			expect(await rule.locator('[data-spec-definitions]').count()).toBe(0)
			expect(await page.locator('[data-spec-page]').innerText()).not.toMatch(GENERIC_CHECK)

			// 名詞「角色」：型別的摘要、enum 的值、交給下游的 JSON Schema，和引用它的節點（決策表的欄、例子表的欄和值）。
			const noun = await openNode(page, ids.role!)
			await noun.locator('[data-spec-noun-type]').waitFor({ timeout: 15_000 })
			expect((await noun.locator('[data-spec-noun-summary]').innerText()).trim()).toBe('enum(2)')
			expect(await texts(page, '[data-spec-noun-values] li code')).toEqual(['admin', 'guest'])
			const schema = noun.locator('[data-spec-noun-schema]')
			await schema.locator('summary').click()
			expect(JSON.parse(await schema.locator('pre').innerText())).toEqual({ type: 'string', enum: ['admin', 'guest'] })
			expect(await attributes(page, '[data-spec-noun-referenced] [data-spec-noun-reference]', 'data-spec-noun-reference')).toEqual([ids.r2, ids.s5])
			expect(await noun.locator(`[data-spec-noun-reference="${ids.r2}"]`).innerText()).toContain('decision table column')
			expect(await noun.locator(`[data-spec-noun-reference="${ids.s5}"]`).innerText()).toContain('example table column')
			expect(await noun.locator(`[data-spec-noun-reference="${ids.s5}"]`).innerText()).toContain('example table value')
			// 從「被誰引用」走到那個 Scenario。
			await noun.locator(`[data-spec-noun-reference="${ids.s5}"] [data-spec-node-link="${ids.s5}"]`).click()
			const scenario = page.locator(`[data-spec-node][data-spec-node-id="${ids.s5}"]`)
			const table = scenario.locator('[data-spec-examples]')
			await table.waitFor({ timeout: 15_000 })
			// 例子表：輸入欄和預期欄並排，每一格預期標出一致；一致時不另外寫算出的值；位置寫出它給齊輸入的決策表。
			expect(await table.locator('[data-spec-examples-not-evaluated]').count()).toBe(0)
			expect(await texts(page, '[data-spec-examples-input] bdi')).toEqual(['role'])
			expect(await texts(page, '[data-spec-examples-expect] bdi')).toEqual(['access.allowed'])
			for (const header of await table.locator('[data-spec-examples-input], [data-spec-examples-expect]').allTextContents()) expect(header.trim()).toMatch(/\S\s+(?:role|access\.allowed)$/u)
			expect(await table.locator('[data-spec-examples-row]').count()).toBe(2)
			expect(await attributes(page, '[data-spec-examples-cell]', 'data-spec-examples-status')).toEqual(['consistent', 'consistent'])
			expect(await table.locator('[data-spec-examples-cell]').nth(0).innerText()).toContain('yes')
			expect(await table.locator('[data-spec-examples-cell]').nth(0).innerText()).toContain('Consistent')
			expect(await table.locator('[data-spec-examples-actual]').count()).toBe(0)
			expect(await table.locator('[data-spec-examples-position] [data-spec-examples-table]').count()).toBe(2)
			expect(await table.locator('[data-spec-examples-position]').nth(0).innerText()).toContain('not in an impossible combination')
			expect(await page.locator('[data-spec-page]').innerText()).not.toMatch(GENERIC_CHECK)
		}
		finally { await close(context, page) }
	}, 180_000)

	it('shows a gap with its inputs, formulas beside the statement with their values on the examples, a suggested row, and a mismatching example cell', async () => {
		const { context, page } = await signedIn()
		try {
			// 有缺口的決策表：寫出有缺口、一個實際的例子，和沒有列回答的輸入；checker 的診斷照代碼列出來。
			const pass = await openNode(page, ids.pass!, 'fees')
			expect((await page.locator('[data-spec-source-branch]').innerText()).trim()).toBe('fees')
			const check = pass.locator('[data-spec-decision-check]')
			await check.waitFor({ timeout: 15_000 })
			expect(await check.getAttribute('data-spec-decision-status')).toBe('complete')
			expect(await attributes(page, '[data-spec-decision-existence]', 'data-spec-decision-exists')).toEqual(['exists', 'none'])
			expect(await check.locator('[data-spec-decision-existence="gap"]').innerText()).toContain('Gap: some combination of inputs is answered by no row.')
			expect(await texts(page, '[data-spec-decision-existence="gap"] [data-spec-region-box] td')).toEqual(['guest'])
			expect(await texts(page, '[data-spec-decision-gaps] [data-spec-region-box] td')).toEqual(['guest'])
			expect(await attributes(page, '[data-spec-decision-check] [data-spec-finding]', 'data-spec-finding')).toEqual(['decision_table.gap'])
			expect(await page.locator('[data-spec-page]').innerText()).not.toMatch(GENERIC_CHECK)

			// 金額名詞：摘要、幣別、其他設定，和引用它的節點（公式和例子表）。
			const deposit = await openNode(page, ids.deposit!, 'fees')
			await deposit.locator('[data-spec-noun-type]').waitFor({ timeout: 15_000 })
			expect((await deposit.locator('[data-spec-noun-summary]').innerText()).trim()).toBe('money TWD(0)')
			expect(await deposit.locator('[data-spec-noun-type]').innerText()).toContain('Currency')
			expect(await deposit.locator('[data-spec-noun-setting]').count()).toBe(2)
			expect(await deposit.locator('[data-spec-noun-values]').count()).toBe(0)
			expect(await attributes(page, '[data-spec-noun-referenced] [data-spec-noun-reference]', 'data-spec-noun-reference')).toEqual([ids.receipt, ids.fee, ids.fees])
			expect(await deposit.locator(`[data-spec-noun-reference="${ids.receipt}"]`).innerText()).toContain('type of a noun’s field')
			expect(await deposit.locator(`[data-spec-noun-reference="${ids.fee}"]`).innerText()).toContain('formula or Predicate')

			// 文字的樣式（D497）：寫成一句話，附工具產生的符合和不符合的例子；名詞和用 `matches` 的 Predicate 都有。
			const code = await openNode(page, ids.passCode!, 'fees')
			const patterns = code.locator('[data-spec-noun-patterns]')
			await patterns.waitFor({ timeout: 15_000 })
			expect((await patterns.locator('[data-spec-pattern-source]').innerText()).trim()).toBe('[A-Z]{2}[0-9]+')
			expect((await patterns.locator('[data-spec-pattern-text]').innerText()).trim()).toBe('uppercase letter, exactly 2 times, then digit, 1 or more times')
			for (const value of await texts(page, '[data-spec-noun-patterns] [data-spec-pattern-examples="matching"] code')) expect(value).toMatch(/^[A-Z]{2}[0-9]+$/u)
			expect(await patterns.locator('[data-spec-pattern-examples="matching"] code').count()).toBeGreaterThan(0)
			for (const value of await texts(page, '[data-spec-noun-patterns] [data-spec-pattern-examples="failing"] code')) expect(value).not.toMatch(/^[A-Z]{2}[0-9]+$/u)
			expect(await patterns.locator('[data-spec-pattern-examples="failing"] code').count()).toBeGreaterThan(0)
			const typed = await openNode(page, ids.typed!, 'fees')
			await typed.locator('[data-spec-definition-patterns]').waitFor({ timeout: 15_000 })
			expect(await texts(page, '[data-spec-definition-patterns] [data-spec-pattern-source]')).toEqual(['VT.*'])
			expect(await texts(page, '[data-spec-definitions-compare] [data-spec-definition-text]')).toEqual(['編號相同 ⇔ (訪客證編號 matches the pattern /VT.*/ and 訪客證編號 ignoring A–Z case = vt01)'])

			// 性質自己的樣式和用到的 Unicode 資料的版本（D500）；定義只用 `ascii`，沒有版本。
			expect(await texts(page, '[data-spec-property-patterns] [data-spec-pattern-source]')).toEqual(['VT[^0-4a-z]+'])
			expect(await texts(page, '[data-spec-property-patterns] [data-spec-pattern-text]')).toEqual(['“VT”, then character other than (lowercase letter or character from “0” to “4”), 1 or more times'])
			expect(await texts(page, '[data-spec-data-versions]')).toEqual(['Letter case is ignored with the Unicode 17.0.0 data.'])

			// 帶公式和 Predicate 的 Rule：人寫的 statement 和由結構產生的文字並排（D306）；型別、依賴、每個主張驗到哪裡。
			const fee = await openNode(page, ids.fee!, 'fees')
			// 沒有標示的數字（W-08，D413）：statement 文字裡的 500、100 列在 Rule 的檢視。
			expect(await texts(page, `[data-spec-node][data-spec-node-id="${ids.fee}"] [data-spec-node-unmarked-numbers] li`)).toEqual(['500', '100'])
			const definitions = fee.locator('[data-spec-definitions]')
			await definitions.waitFor({ timeout: 15_000 })
			expect(await definitions.locator('[data-spec-definitions-compare]').innerText()).toContain('押金滿 500 元免收手續費，否則收 100 元。')
			expect(await texts(page, '[data-spec-definitions-compare] [data-spec-definition-text]')).toEqual(['手續費 = if 免收 then 0 TWD else 100 TWD', '免收 ⇔ 押金 ≥ 500 TWD'])
			expect(await attributes(page, '[data-spec-definition]', 'data-spec-definition-kind')).toEqual(['formula', 'predicate'])
			expect(await texts(page, '[data-spec-definition] [data-spec-definition-type]')).toEqual(['money TWD(0)', 'boolean'])
			const formula = definitions.locator('[data-spec-definition][data-spec-definition-kind="formula"]')
			// 公式直接讀 Predicate「免收」（同一條 Rule，不是連結），間接讀到名詞「押金」（連到名詞）。
			expect(await formula.locator('[data-spec-definition-depends="direct"]').innerText()).toContain('waived')
			expect(await formula.locator('[data-spec-definition-depends="direct"] a').count()).toBe(0)
			expect(await formula.locator(`[data-spec-definition-depends="indirect"] [data-spec-node-link="${ids.deposit}"]`).innerText()).toContain('押金')
			expect(await definitions.locator(`[data-spec-definition-kind="predicate"] [data-spec-definition-depends="direct"] [data-spec-node-link="${ids.deposit}"]`).count()).toBe(1)
			// 證明在背景算（D499）：頁面先出來，算完自己補上。
			await definitions.locator('[data-spec-definition-check]').nth(2).waitFor({ timeout: 30_000 })
			expect(await attributes(page, '[data-spec-definition][data-spec-definition-kind="formula"] [data-spec-definition-check]', 'data-spec-check-claim')).toEqual(['range', 'defined'])
			expect(await attributes(page, '[data-spec-definition] [data-spec-definition-check]', 'data-spec-check-status')).toEqual(['proved', 'proved', 'proved'])
			expect(await formula.locator('[data-spec-check-claim="range"]').innerText()).toContain('The result stays within the declared range')
			expect(await formula.locator('[data-spec-check-claim="range"]').innerText()).toContain('Proved')

			// 在例子上的值：每一列例子一列，公式和 Predicate 各一欄。
			const examples = fee.locator('[data-spec-rule-examples]')
			// 例子還有沒涵蓋的地方：收起來也寫在標題旁邊。
			expect((await examples.locator('[data-spec-rule-examples-summary]').innerText()).trim()).toBe('The examples do not cover 1 place yet')
			await expand(examples)
			await examples.locator('[data-spec-rule-examples-values]').waitFor({ timeout: 15_000 })
			expect(await examples.locator('[data-spec-rule-examples-row]').count()).toBe(3)
			expect(await texts(page, '[data-spec-rule-examples-values] thead th code')).toEqual(['fee', 'waived'])
			expect(await texts(page, '[data-spec-rule-examples-row] [data-spec-rule-examples-value]')).toEqual(['0', 'true', '100', 'false', '0', 'true'])
			expect(await examples.locator(`[data-spec-rule-examples-row] [data-spec-node-link="${ids.fees}"]`).count()).toBe(1)
			// 邊界：幾列走到這條 Rule、門檻兩側都有例子的有幾個、宣告的範圍兩端有例子的有幾個。
			expect(await examples.locator('[data-spec-rule-examples-boundaries]').innerText()).toContain('Example rows that reach this rule: 3. Thresholds with examples on both sides: 0/1. Ends of declared ranges with an example: 2/2.')
			// 例子還沒涵蓋的地方帶著建議的例子列（只顯示，不儲存）。
			expect(await attributes(page, '[data-spec-rule-examples-findings] [data-spec-finding]', 'data-spec-finding')).toEqual(['example.boundary_uncovered'])
			const suggested = examples.locator('[data-spec-rule-examples-findings] [data-spec-suggested-row]')
			await suggested.first().waitFor({ timeout: 30_000 })
			expect(await suggested.count()).toBe(1)
			expect(await suggested.innerText()).toContain('Suggested example row')
			expect(await suggested.innerText()).toContain('boundary')
			expect(await suggested.innerText()).toContain('押金')
			expect(await suggested.innerText()).toContain('499')
			expect(await examples.locator('[data-spec-rule-examples-findings]').innerText()).toContain('Suggestions are only shown, not saved.')
			// 例子夠不夠強（spec mutation）按了才算：改了幾處、例子分得出幾處，分不出來的那一處寫出改了什麼。
			const mutation = examples.locator('[data-spec-rule-examples-mutation]')
			expect(await mutation.locator('[data-spec-mutation-status]').count()).toBe(0)
			await mutation.locator('[data-spec-rule-examples-mutation-run]').click()
			await mutation.locator('[data-spec-mutation-status]').waitFor({ timeout: 30_000 })
			expect(await mutation.locator('[data-spec-mutation-status]').getAttribute('data-spec-mutation-status')).toBe('complete')
			expect(await mutation.locator('[data-spec-mutation-status]').innerText()).toContain('Small changes tried: 6. Noticed by an example: 5. Not noticed: 1. Changed nothing: 0. Not decided: 0.')
			expect(await attributes(page, '[data-spec-rule-examples-mutation] [data-spec-finding]', 'data-spec-finding')).toEqual(['example.weak'])
			expect(await texts(page, '[data-spec-rule-examples-mutation] [data-spec-finding] p code')).toEqual(['500 TWD', '499 TWD'])
			expect(await mutation.locator('[data-spec-suggested-row]').first().innerText()).toContain('499')
			expect(await page.locator('[data-spec-page]').innerText()).not.toMatch(GENERIC_CHECK)

			// 例子表：第三列的預期和算出來的不同，那一格標成矛盾，寫出算出的值和診斷的代碼。
			await examples.locator(`[data-spec-rule-examples-row] [data-spec-node-link="${ids.fees}"]`).click()
			const scenario = page.locator(`[data-spec-node][data-spec-node-id="${ids.fees}"]`)
			const table = scenario.locator('[data-spec-examples]')
			await table.waitFor({ timeout: 15_000 })
			expect(search(page).get('branch')).toBe('fees')
			expect(await attributes(page, '[data-spec-examples-cell]', 'data-spec-examples-status')).toEqual(['consistent', 'consistent', 'mismatch'])
			const wrong = table.locator('[data-spec-examples-cell][data-spec-examples-status="mismatch"]')
			expect(await wrong.innerText()).toContain('100')
			expect(await wrong.innerText()).toContain('Mismatch')
			expect((await wrong.locator('[data-spec-examples-actual] bdi').innerText()).trim()).toBe('0')
			expect((await wrong.locator('code').innerText()).trim()).toBe('example.mismatch')
			expect(await table.locator('[data-spec-examples-actual]').count()).toBe(1)
			// 輸入欄是名詞：連到名詞的節點檢視。
			expect(await table.locator('[data-spec-examples-input] a').count()).toBe(1)
			expect(await page.locator('[data-spec-page]').innerText()).not.toMatch(GENERIC_CHECK)
			// 操作的結果目標（D492 (1)）：通過的結果不標缺口，沒命中的才標（伺服器給的 `gap`）。
			await go(page, `/projects/${slug}/spec?branch=fees`)
			await page.locator('[data-spec-view="matrix"]').click()
			const operations = page.locator('[data-spec-matrix] [data-spec-matrix-operations]')
			await operations.locator('summary').waitFor({ timeout: 15_000 })
			await operations.locator('summary').click()
			expect(await operations.locator('[data-spec-matrix-outcome]').evaluateAll(items => items.map(item => [item.getAttribute('data-spec-matrix-outcome'), item.getAttribute('data-spec-matrix-target-result')]))).toEqual([['opened', 'passed'], ['rejected', 'not_hit']])
			const opened = (await operations.locator('[data-spec-matrix-outcome="opened"]').innerText()).trim()
			expect(opened.split('\n')).toEqual(['opened: The computed outcome matches the outcome column', '管理員開門: Passed (rows: 1)'])
			expect(opened).not.toContain('coverage gap')
			expect((await operations.locator('[data-spec-matrix-outcome="rejected"]').innerText()).trim()).toBe('rejected: Not hit: coverage gap')
		}
		finally { await close(context, page) }
	}, 180_000)

	it('shows what each outcome does to its nouns: items removed, changed and added, a whole list replaced and a value set, on the Rule and on the operation (D463)', async () => {
		const { context, page } = await signedIn()
		try {
			const node = await openNode(page, ids.renewal!, 'effects')
			await node.locator('[data-spec-rule-effects] [data-spec-effect]').first().waitFor({ timeout: 15_000 })
			expect(await attributes(page, '[data-spec-rule-effects] [data-spec-effect-kind]', 'data-spec-effect-kind')).toEqual(['items', 'value', 'whole'])
			expect(await texts(page, '[data-spec-rule-effects] [data-spec-effect] > p')).toEqual(['After the outcome “已換發”', 'After the outcome “只清理”'])
			expect(await texts(page, '[data-spec-rule-effects] [data-spec-effect-remove]')).toEqual([expect.stringMatching(/^Remove every item where.*編號.*遺失的編號/u)])
			expect(await texts(page, '[data-spec-rule-effects] [data-spec-effect-change]')).toEqual([expect.stringMatching(/^Change every item where.*次數.*3.*次數 becomes\s*0$/u)])
			expect(await texts(page, '[data-spec-rule-effects] [data-spec-effect-add]')).toEqual([expect.stringMatching(/^Add an item\s*編號:\s*遺失的編號\s*次數:\s*1$/u)])
			await openNode(page, ids.renewPass!, 'effects')
			await page.locator('[data-spec-outcome-effects]').first().waitFor({ timeout: 15_000 })
			expect(await attributes(page, '[data-spec-outcome-effects] [data-spec-effect-kind]', 'data-spec-effect-kind')).toEqual(['items', 'value', 'whole'])
			expect(await attributes(page, '[data-spec-outcome-effects] [data-spec-effect] > a', 'data-spec-node-link')).toEqual([ids.renewal, ids.renewal])
		}
		finally { await close(context, page) }
	}, 90_000)

	it('shows what the system picks in an outcome and the Rule that limits it, in both languages (D524)', async () => {
		const { context, page } = await signedIn()
		try {
			for (const [locale, labels] of [['en-US', ['Picked by the system', '(new identity)', 'Picked value']], ['zh-TW', ['系統自己挑', '（新的識別值）', '系統挑的值']]] as const) {
				await context.addInitScript(value => localStorage.setItem('specdesk.workbench.locale', value), locale)
				await openNode(page, ids.issuePass!, 'effects')
				const picked = page.locator('[data-spec-outcome-choices]')
				await picked.waitFor({ timeout: 15_000 })
				expect(await attributes(page, '[data-spec-outcome-choices] a', 'data-spec-node-link')).toEqual([ids.passNumber, ids.gate])
				expect(await picked.innerText()).toContain(labels[0])
				expect(await texts(page, '[data-spec-choice-fresh]')).toEqual([labels[1]])
				const node = await openNode(page, ids.gateChoice!, 'effects')
				const anchor = node.locator('[data-spec-anchor][data-spec-anchor-kind="choice"]')
				await anchor.waitFor({ timeout: 15_000 })
				expect(await anchor.innerText()).toContain(labels[2])
			}
		}
		finally { await close(context, page) }
	}, 90_000)

	it('tells no first value from one nobody wrote, says whose data it is and what decides it, and what an outcome gives when the subject exists already, in both languages (17 §9.4)', async () => {
		const { context, page } = await signedIn()
		try {
			const copy = {
				'en-US': { none: 'No value', unknown: 'Not written (unknown)', system: 'One for the whole system', each: (name: string) => `One for each ${name}`, free: 'Decided outside; can change at any time', exists: 'returns “inUse” when it already exists' },
				'zh-TW': { none: '沒有值', unknown: '沒有寫（不知道）', system: '整個系統一份', each: (name: string) => `每一個${name}各有一份`, free: '由外面決定，隨時可能變', exists: '已經有了時回「inUse」' },
			}
			for (const locale of ['en-US', 'zh-TW'] as const) {
				const labels = copy[locale]
				await context.addInitScript(value => localStorage.setItem('specdesk.workbench.locale', value), locale)
				const shown = async (id: string) => {
					const state = (await openNode(page, id, 'effects')).locator('[data-spec-state]')
					await state.waitFor({ timeout: 15_000 })
					return (await state.locator('dd').allInnerTexts()).map(text => text.trim())
				}
				expect(await shown(ids.holder!)).toEqual([labels.each('置物櫃'), labels.none])
				expect(await attributes(page, '[data-spec-state-per] a', 'data-spec-node-link')).toEqual([ids.locker])
				expect(await shown(ids.lent!)).toEqual([labels.system, '0'])
				expect(await shown(ids.floor!)).toEqual([labels.unknown])
				expect(await shown(ids.weather!)).toEqual([labels.free])
				expect(await shown(ids.locker!)).toEqual([labels.each('櫃號')])
				// 只當參數的名詞沒有「一開始」，不顯示這一塊。
				expect(await (await openNode(page, ids.lockerId!, 'effects')).locator('[data-spec-state]').count()).toBe(0)
				const operation = await openNode(page, ids.openLocker!, 'effects')
				await operation.locator('[data-spec-outcome-when-exists]').waitFor({ timeout: 15_000 })
				expect(await texts(page, '[data-spec-outcome-when-exists]')).toEqual([labels.exists])
			}
		}
		finally { await close(context, page) }
	}, 120_000)

	it('shows a claim as a sentence with its conditions beside the Rule (17 §9.4)', async () => {
		const { context, page } = await signedIn()
		try {
			const node = await openNode(page, ids.stated!, 'effects')
			const claim = node.locator('[data-spec-claim]')
			await claim.waitFor({ timeout: 15_000 })
			expect(await claim.getAttribute('data-spec-claim-kind')).toBe('absence')
			expect(await claim.innerText()).toContain('同一個櫃子不會借兩次')
			expect(await claim.locator('[data-spec-claim-unchecked]').innerText()).toBe('Not checked yet')
			expect(await attributes(page, '[data-spec-claim-for] a', 'data-spec-node-link')).toEqual([ids.lockerId])
			expect(await attributes(page, '[data-spec-claim-condition]', 'data-spec-claim-condition')).toEqual(['after', 'never'])
			expect(await texts(page, '[data-spec-claim-condition="after"]')).toEqual(['開一個置物櫃 has just happened (櫃號 = 櫃號)'])
			expect(await texts(page, '[data-spec-claim-condition="never"]')).toEqual(['借出次數 < 0'])
		}
		finally { await close(context, page) }
	}, 60_000)

	it('says no value where a value may be left out: the noun, its fields, a decision table cell, an example row and the filled step (D498 (1))', async () => {
		const { context, page } = await signedIn()
		try {
			const noun = await openNode(page, ids.voucher!, 'fees')
			await noun.locator('[data-spec-noun-optional]').waitFor({ timeout: 15_000 })
			expect((await noun.locator('[data-spec-noun-summary]').innerText()).trim()).toBe('optional integer')
			expect(await noun.locator('[data-spec-noun-optional]').innerText()).toContain('No value is not the same as 0')
			const list = await openNode(page, ids.visits!, 'fees')
			await list.locator('[data-spec-noun-fields]').waitFor({ timeout: 15_000 })
			expect(await texts(page, '[data-spec-noun-field-optional]')).toEqual(['may be left out'])

			const table = await openNode(page, ids.voucherRule!, 'fees')
			await table.locator('[data-spec-table-row]').first().waitFor({ timeout: 15_000 })
			const rows = await texts(page, '[data-spec-table-row]')
			expect(rows[0]).toContain('No value')
			expect(rows[1]).toContain('Has a value')
			expect(await table.locator('[data-spec-decision-check]').getAttribute('data-spec-decision-status')).toBe('complete')

			const scenario = await openNode(page, ids.vouchers!, 'fees')
			await scenario.locator('[data-spec-examples-row]').first().waitFor({ timeout: 15_000 })
			expect((await texts(page, '[data-spec-examples-row]'))[0]).toContain('No value')
			expect(await attributes(page, '[data-spec-examples-cell]', 'data-spec-examples-status')).toEqual(['consistent', 'consistent'])
			// 閱讀模式：填好第一列的步驟，和決策表寫成一句的例子。
			await scenario.locator('[data-spec-mode-switch] [data-spec-mode="reading"]').click()
			await scenario.locator('[data-spec-step-filled]').first().waitFor({ timeout: 15_000 })
			expect(await texts(page, '[data-spec-step-filled]')).toEqual(['No value'])
			const reading = await openNode(page, ids.voucherRule!, 'fees')
			const example = reading.locator('[data-spec-reading-rule-example] [data-spec-rule-example]')
			await example.waitFor({ timeout: 15_000 })
			expect((await example.locator('[data-spec-rule-example-when]').innerText()).replace(/\s+/gu, ' ')).toContain('has no value')
			await reading.locator('[data-spec-mode="author"]').click()
		}
		finally { await close(context, page) }
	}, 120_000)
	it('shows a record: every field with its whole path and the noun it borrows, and records in example rows (D498 (3))', async () => {
		const { context, page } = await signedIn()
		try {
			const noun = await openNode(page, ids.receipt!, 'fees')
			const fields = noun.locator('[data-spec-noun-fields]')
			await fields.waitFor({ timeout: 15_000 })
			const text = (await fields.innerText()).replace(/\s+/gu, ' ')
			for (const part of ['refund.amount', 'refund.voucher', '= 押金', '= 折抵金額']) expect(text).toContain(part)
			expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-7/u)
			// 自己可以不給的（退費），和沿用的名詞可以不給的（折抵金額）。
			expect(await texts(page, '[data-spec-noun-field-optional]')).toEqual(['may be left out', 'may be left out'])

			const scenario = await openNode(page, ids.receipts!, 'fees')
			await scenario.locator('[data-spec-examples-row]').first().waitFor({ timeout: 15_000 })
			const rows = await texts(page, '[data-spec-examples-row]')
			expect(rows[0]).not.toContain('refund')
			expect(rows[1]).toContain('refund')
			expect(rows.join()).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-7/u)
			expect(await attributes(page, '[data-spec-examples-cell]', 'data-spec-examples-status')).toEqual(['consistent', 'consistent'])
			await scenario.locator('[data-spec-mode-switch] [data-spec-mode="reading"]').click()
			await scenario.locator('[data-spec-step-filled]').first().waitFor({ timeout: 15_000 })
			const reading = await openNode(page, ids.receiptRule!, 'fees')
			await reading.locator('[data-spec-reading-rule-example]').first().waitFor({ timeout: 15_000 })
			await reading.locator('[data-spec-mode="author"]').click()

			// 放寬自另一個名詞的型別（11 §2「`loosen`」）：原本的名詞、放寬的欄位；欄位的型別放寬時寫在欄位旁。
			const written = await openNode(page, ids.written!, 'fees')
			const from = written.locator('[data-spec-noun-loosened-from]')
			await from.waitFor({ timeout: 15_000 })
			expect((await from.innerText()).trim()).toBe('收據')
			expect((await written.locator('[data-spec-noun-loosened-fields] code').innerText()).trim()).toBe('deposit, refund.voucher')
			// 順序有意義的清單（11 §2「順序和相同」）用一句話說明，不列成設定；沒有宣告的不顯示。
			expect(await written.locator('[data-spec-noun-ordered]').count()).toBe(0)
			const visits = await openNode(page, ids.visits!, 'fees')
			await visits.locator('[data-spec-noun-ordered]').waitFor({ timeout: 15_000 })
			expect((await visits.locator('[data-spec-noun-ordered]').innerText()).trim()).toContain('each item has a position')
			expect(await visits.locator('[data-spec-noun-setting]').allInnerTexts()).toEqual(['5'])
			const envelope = await openNode(page, ids.envelope!, 'fees')
			await envelope.locator('[data-spec-noun-field-loosen]').waitFor({ timeout: 15_000 })
			expect((await envelope.locator('[data-spec-noun-field-loosen]').innerText()).trim()).toBe('loosened here: deposit')

			// 錨在名詞的形狀上的 Rule（11 §7.3）：名詞和欄位；追溯矩陣的依據、目標，和依據只有形狀的條數。
			const shape = await openNode(page, ids.receiptShape!, 'fees')
			const anchor = shape.locator('[data-spec-anchor]')
			await anchor.waitFor({ timeout: 15_000 })
			expect((await anchor.innerText()).replace(/\s+/gu, ' ').trim()).toMatch(/^Shape 收據 fields ?deposit, refund\.voucher$/u)
			await shape.locator('[data-spec-mode-switch] [data-spec-mode="reading"]').click()
			const example = shape.locator('[data-spec-rule-example-at="fields"]')
			await example.waitFor({ timeout: 15_000 })
			expect((await example.innerText()).replace(/\s+/gu, ' ').trim()).toMatch(/收據.*about 押金, 退費 › voucher$/u)
			await shape.locator('[data-spec-mode="author"]').click()
			await go(page, `/projects/${slug}/spec?branch=fees`)
			await page.locator('[data-spec-view="matrix"]').click()
			const row = page.locator(`[data-spec-matrix-row="${ids.receiptShape}"]`)
			await row.waitFor({ timeout: 15_000 })
			expect((await row.locator('[data-spec-evidence]').innerText()).replace(/\s+/gu, ' ').trim()).toBe('Data shape Level: structurally correct')
			expect((await row.locator('[data-spec-matrix-targets]').innerText()).trim()).toBe('Example targets: Not hit: 1')
			expect((await page.locator('[data-spec-matrix-shape-only]').innerText()).trim()).toBe('· 1 of them with a shape only (declared only)')
		}
		finally { await close(context, page) }
	}, 120_000)

	it('shows a list inside a record: its fields with their whole path, and the values in example rows (D508)', async () => {
		const { context, page } = await signedIn()
		try {
			const noun = await openNode(page, ids.luggage!, 'fees')
			const fields = noun.locator('[data-spec-noun-fields]')
			await fields.waitFor({ timeout: 15_000 })
			expect(await texts(page, '[data-spec-noun-fields] li code:first-child')).toEqual(['bags', 'bags.weight', 'bags.tags', 'bags.tags.code'])
			const text = (await fields.innerText()).replace(/\s+/gu, ' ')
			expect(text).toContain('list maxItems 3')

			const rule = await openNode(page, ids.luggageRule!, 'fees')
			await rule.getByText('行李.袋子').first().waitFor({ timeout: 15_000 })
			expect(await rule.innerText()).not.toMatch(/\[object Object\]/u)

			const scenario = await openNode(page, ids.luggages!, 'fees')
			await scenario.locator('[data-spec-examples-row]').first().waitFor({ timeout: 15_000 })
			const rows = await texts(page, '[data-spec-examples-row]')
			for (const part of ['weight', '21', 'A1']) expect(rows[0]).toContain(part)
			expect(rows.join()).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-7|\[object Object\]/u)
			expect(await attributes(page, '[data-spec-examples-cell]', 'data-spec-examples-status')).toEqual(['consistent'])
			await scenario.locator('[data-spec-mode-switch] [data-spec-mode="reading"]').click()
			await scenario.locator('[data-spec-step-filled]').first().waitFor({ timeout: 15_000 })
			expect((await texts(page, '[data-spec-step-filled]')).join(' ')).not.toMatch(/\[object Object\]/u)
			await scenario.locator('[data-spec-mode="author"]').click()
		}
		finally { await close(context, page) }
	}, 120_000)
	it('shows a Feature as the Feature page: the Story sentence, a scenario switcher that lights up the related Rules, nouns and Lifecycle path, and correctness first (D457, D460)', async () => {
		const { context, page } = await signedIn()
		try {
			// 作者模式（這個瀏覽器先記成作者模式）：同一頁，加上正確性摘要（先講正確性，覆蓋次要）和識別碼。
			let node = await openNode(page, ids.f!)
			const featurePage = node.locator('[data-spec-feature-page]')
			await featurePage.waitFor({ timeout: 15_000 })
			expect(await featurePage.getAttribute('data-spec-feature-page-mode')).toBe('author')
			expect(await node.locator('[data-spec-feature-correctness]').innerText()).toMatch(/^Correctness: \d+ verified, \d+ with a mismatch, \d+ partly verified, \d+ text only$/u)
			expect(await node.locator('[data-spec-feature-coverage]').innerText()).toMatch(/^Coverage: \d+ of 4 rules have accepted evidence$/u)
			await node.locator('[data-spec-node-identity]').waitFor({ state: 'attached' })
			// 切到閱讀模式，重新載入還是閱讀模式（選擇記在瀏覽器）；作者的資訊不在頁上。
			await node.locator('[data-spec-mode-switch] [data-spec-mode="reading"]').click()
			await expect.poll(() => featurePage.getAttribute('data-spec-feature-page-mode')).toBe('reading')
			await page.reload({ waitUntil: 'networkidle' })
			node = page.locator(`[data-spec-node][data-spec-node-id="${ids.f}"]`)
			await node.locator('[data-spec-feature-page][data-spec-feature-page-mode="reading"]').waitFor({ timeout: 15_000 })
			expect(await node.locator('[data-spec-node-identity]').count()).toBe(0)
			expect(await node.locator('[data-spec-feature-correctness]').count()).toBe(0)
			// 頁首：summary，再來 Story 的句子（只有角色是連到 Story 的連結）。
			expect(await node.locator('[data-spec-reading-summary]').innerText()).toContain('誰能開門。')
			expect(await node.locator('[data-spec-reading-stories] li').first().innerText()).toContain('控制誰能進門')
			expect((await node.locator(`[data-spec-reading-stories] [data-spec-node-link="${ids.st}"]`).innerText()).trim()).toBe('管理員')
			// 局部關聯圖是第 3 層：按了才展開。
			expect(await page.locator('[data-spec-relations]').count()).toBe(0)
			await page.locator('[data-spec-reading-relations]').click()
			await page.locator('[data-spec-relations]').waitFor()

			// 切換器：「全部」（預設）和關鍵情境 s1 的分頁；其他情境（s5）在選單裡。
			expect(await attributes(page, '[data-spec-feature-tab]', 'data-spec-feature-tab')).toEqual(['all', ids.s1])
			expect(await node.locator('[data-spec-feature-tab="all"]').getAttribute('aria-pressed')).toBe('true')
			expect(await node.locator('[data-spec-feature-menu]').innerText()).toContain('Other scenario (1)')
			// 「全部」：Rule 照 rank 全部列出，不亮也不淡；每條一個正確性標記（圖示加文字）。r2 的兩個分支都有通過的列；r4 只有文字。
			expect(await attributes(page, '[data-spec-reading-rule]', 'data-spec-reading-rule')).toEqual([ids.r1, ids.r2, ids.r3, ids.r4])
			expect(await attributes(page, '[data-spec-feature-rule]', 'data-spec-feature-relation')).toEqual(['off', 'off', 'off', 'off'])
			expect(await node.locator(`[data-spec-feature-rule="${ids.r2}"] [data-spec-rule-mark]`).getAttribute('data-spec-rule-mark')).toBe('verified')
			expect((await node.locator(`[data-spec-feature-rule="${ids.r2}"] [data-spec-rule-mark]`).innerText()).trim()).toBe('Verified by examples')
			expect(await node.locator(`[data-spec-feature-rule="${ids.r4}"] [data-spec-rule-mark]`).getAttribute('data-spec-rule-mark')).toBe('text_only')
			expect(await node.locator('[data-spec-feature-only-related]').count()).toBe(0)
			expect(await node.locator(`[data-spec-feature-noun="${ids.role}"]`).count()).toBe(1)
			expect(await node.locator(`[data-spec-feature-lifecycle="${ids.door}"]`).count()).toBe(1)

			// 切到 s1：它示範的 r1 是強關聯，錨在它走過的「開著」狀態上的 r3 是弱關聯（帶「路徑經過」）；其他變淡，給螢幕閱讀器的文字寫出無關。
			await node.locator(`[data-spec-feature-tab="${ids.s1}"]`).click()
			expect(await node.locator(`[data-spec-feature-tab="${ids.s1}"]`).getAttribute('aria-pressed')).toBe('true')
			expect(await node.locator('[data-spec-feature-scenario]').getAttribute('data-spec-feature-scenario-id')).toBe(ids.s1)
			expect(await attributes(page, '[data-spec-feature-rule]', 'data-spec-feature-relation')).toEqual(['strong', 'none', 'weak', 'none'])
			expect((await node.locator(`[data-spec-feature-rule="${ids.r1}"] [data-spec-feature-tag]`).innerText()).trim()).toBe('Demonstrated by the scenario')
			expect((await node.locator(`[data-spec-feature-rule="${ids.r3}"] [data-spec-feature-tag]`).innerText()).trim()).toBe('On the path')
			expect(await node.locator(`[data-spec-feature-rule="${ids.r2}"] .sr-only`).innerText()).toContain('not related to this scenario')
			// 變淡的項目文字對比照 WCAG 1.4.3 至少 4.5:1（review 第 4 點：原本的 opacity 疊在 muted 文字上不到）。
			expect(await minimumContrast(page, `[data-spec-feature-rule="${ids.r2}"]`)).toBeGreaterThanOrEqual(4.5)
			expect(await minimumContrast(page, `[data-spec-feature-noun="${ids.role}"]`)).toBeGreaterThanOrEqual(4.5)
			// 狀態圖上走過的路徑：關著 → open → 開著，畫在門的 Lifecycle 底下。
			const lifecycle = node.locator(`[data-spec-feature-lifecycle="${ids.door}"]`)
			expect(await lifecycle.getAttribute('data-spec-feature-relation')).toBe('used')
			expect(await lifecycle.locator('[data-spec-reading-path]').getAttribute('data-spec-reading-path-status')).toBe('walked')
			expect(await texts(page, `[data-spec-feature-lifecycle="${ids.door}"] [data-spec-reading-state]`)).toEqual(['closed', 'opened'])
			expect(await node.locator(`[data-spec-feature-noun="${ids.role}"]`).getAttribute('data-spec-feature-relation')).toBe('none')
			// 「只看相關」：變淡的收起來，強弱兩種都留。
			const onlyRelated = node.locator('[data-spec-feature-only-related]')
			await onlyRelated.click()
			expect(await onlyRelated.getAttribute('aria-pressed')).toBe('true')
			await expect.poll(() => attributes(page, '[data-spec-feature-rule]', 'data-spec-feature-rule')).toEqual([ids.r1, ids.r3])
			expect(await node.locator(`[data-spec-feature-noun="${ids.role}"]`).count()).toBe(0)
			await onlyRelated.click()

			// 從選單切到 s5：它示範的 r2 亮起，它步驟引用的名詞「角色」亮起；s5 沒有 eventPath，門的 Lifecycle 變淡。
			await node.locator('[data-spec-feature-menu]').click()
			await page.getByRole('menuitem', { name: '依角色開門' }).click()
			await expect.poll(() => node.locator('[data-spec-feature-scenario]').getAttribute('data-spec-feature-scenario-id')).toBe(ids.s5)
			// 選單的按鈕打開選單，不是開關：不帶 aria-pressed，選到的情境寫在按鈕上。
			expect(await node.locator('[data-spec-feature-menu]').getAttribute('aria-pressed')).toBeNull()
			expect(await node.locator('[data-spec-feature-menu]').innerText()).toContain('Other scenario:')
			expect(await attributes(page, '[data-spec-feature-rule]', 'data-spec-feature-relation')).toEqual(['none', 'strong', 'none', 'none'])
			expect(await node.locator(`[data-spec-feature-noun="${ids.role}"]`).getAttribute('data-spec-feature-relation')).toBe('used')
			expect(await lifecycle.getAttribute('data-spec-feature-relation')).toBe('none')
			// 閱讀模式沒有單一情境的結果和「為什麼檢查不了」。
			expect(await node.locator('[data-spec-feature-result]').count()).toBe(0)
			expect(await node.locator('[data-spec-feature-hint]').count()).toBe(0)

			// 作者模式（同一個情境）：亮起的 r2 旁寫這個情境的列的結果，以列為單位（D457 的例子）；只有文字的 r4、沒有 eventPath 的 s5 寫為什麼檢查不了。
			await node.locator('[data-spec-mode="author"]').click()
			await expect.poll(() => node.locator('[data-spec-feature-page]').getAttribute('data-spec-feature-page-mode')).toBe('author')
			expect(await node.locator(`[data-spec-feature-rule="${ids.r2}"] [data-spec-feature-result]`).innerText()).toBe('This scenario\'s rows (2): Passed (rows: 2)')
			expect(await node.locator(`[data-spec-feature-rule="${ids.r4}"] [data-spec-feature-hint="text-only"]`).innerText()).toBe('This rule is only text; its correctness is not modeled.')
			expect(await node.locator('[data-spec-feature-hint="no-event-path"]').innerText()).toBe('This scenario has no eventPath; its state path is not verified.')
			expect(await page.locator('[data-spec-page]').innerText()).not.toMatch(GENERIC_CHECK)

			// 窄畫面：切換器換成一個下拉選單。
			await page.setViewportSize({ width: 390, height: 844 })
			await node.locator('[data-spec-feature-select]').waitFor()
			expect(await node.locator('[data-spec-feature-tabs]').isVisible()).toBe(false)
		}
		finally { await close(context, page) }
	}, 120_000)

	it('lists the operations of a Feature, lights up the one a scenario uses, and names the operation and outcome of a Rule anchored on it, on desktop and phone, in both languages (D550 (3)(8)(9))', async () => {
		const { context, page } = await signedIn()
		try {
			await context.addInitScript(() => localStorage.setItem('specdesk.workbench.specMode', 'reading'))
			for (const { locale, viewport, labels } of [
				{ locale: 'zh-TW', viewport: { width: 1440, height: 900 }, labels: { heading: '操作', used: '這個情境用到', unrelated: '（和這個情境無關）', example: '發訪客證：不在開放時間', none: '還沒有例子。' } },
				{ locale: 'en-US', viewport: { width: 390, height: 844 }, labels: { heading: 'Operations', used: 'Used by this scenario', unrelated: '(not related to this scenario)', example: '發訪客證:不在開放時間', none: 'No example yet.' } },
			]) {
				await context.addInitScript(value => localStorage.setItem('specdesk.workbench.locale', value), locale)
				await page.setViewportSize(viewport)
				let node = await openNode(page, ids.x!, 'effects')
				const group = node.locator('[data-spec-feature-group="operations"]')
				await group.waitFor({ timeout: 15_000 })
				expect((await group.getByRole('heading').innerText()).trim()).toBe(labels.heading)
				const issue = group.locator(`[data-spec-feature-operation="${ids.issuePass}"]`)
				const renew = group.locator(`[data-spec-feature-operation="${ids.renewPass}"]`)
				expect(await group.locator('[data-spec-feature-operation]').count()).toBe(2)
				expect(await issue.getAttribute('data-spec-feature-relation')).toBe('off')
				// 切到用到「發訪客證」的情境：它亮起並帶小標，另一個變淡，「只看相關」時收起來。
				if (viewport.width < 640) {
					await node.locator('[data-spec-feature-select]').click()
					await page.getByRole('option', { name: '下班後來領' }).click()
				}
				else {
					await node.locator('[data-spec-feature-menu]').click()
					await page.getByRole('menuitem', { name: '下班後來領' }).click()
				}
				await expect.poll(() => issue.getAttribute('data-spec-feature-relation')).toBe('used')
				expect((await issue.locator('[data-spec-feature-tag="used"]').innerText()).trim()).toBe(labels.used)
				expect(await renew.getAttribute('data-spec-feature-relation')).toBe('none')
				expect(await renew.locator('.sr-only').innerText()).toBe(labels.unrelated)
				expect(await minimumContrast(page, `[data-spec-feature-operation="${ids.renewPass}"]`)).toBeGreaterThanOrEqual(4.5)
				// 不會撐出橫向捲軸。
				expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0)
				await node.locator('[data-spec-feature-only-related]').click()
				await expect.poll(() => group.locator('[data-spec-feature-operation]').count()).toBe(1)
				// 這個情境沒有用到名詞：整組不顯示，不留空的標題。
				expect(await node.locator('[data-spec-feature-group="nouns"]').count()).toBe(0)
				// 用鍵盤打開操作。
				await issue.getByRole('link').focus()
				await page.keyboard.press('Enter')
				await page.locator(`[data-spec-node][data-spec-node-id="${ids.issuePass}"]`).waitFor({ timeout: 15_000 })

				// 只錨在操作上的 Rule：操作的名稱和結果；有 Predicate、沒有例子的 Rule 寫還沒有例子，不改用它的錨點。
				node = await openNode(page, ids.openHours!, 'effects')
				const fragment = node.locator('[data-spec-reading-rule-example] [data-spec-rule-example-at="operation"]')
				await fragment.waitFor({ timeout: 15_000 })
				expect((await fragment.innerText()).replace(/\s+/gu, '')).toBe(labels.example)
				node = await openNode(page, ids.gateChoice!, 'effects')
				const none = node.locator('[data-spec-rule-example-kind="none"]')
				await none.waitFor({ timeout: 15_000 })
				expect((await none.innerText()).trim()).toBe(labels.none)
			}
		}
		finally { await close(context, page) }
	}, 120_000)

	it('says that a scenario uses none of the listed items instead of leaving empty headings, in a status that is there beforehand, on desktop and phone, in both languages (D550 (3))', async () => {
		const { context, page } = await signedIn()
		try {
			await context.addInitScript(() => localStorage.setItem('specdesk.workbench.specMode', 'reading'))
			for (const { locale, message } of [
				{ locale: 'zh-TW', message: '這個情境沒有用到這裡列的項目。' },
				{ locale: 'en-US', message: 'This scenario uses none of the items listed here.' },
			]) {
				await context.addInitScript(value => localStorage.setItem('specdesk.workbench.locale', value), locale)
				for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
					await page.setViewportSize(viewport)
					const node = await openNode(page, ids.x!, 'effects')
					const groups = node.locator('[data-spec-feature-group]')
					await node.locator('[data-spec-feature-group="operations"]').waitFor({ timeout: 15_000 })
					const status = node.locator('[data-spec-feature-none-related]')
					// 內容變了螢幕閱讀器才會念：元素先在畫面上，是空的。
					expect(await status.getAttribute('role')).toBe('status')
					expect((await status.textContent())?.trim()).toBe('')
					await status.evaluate(element => element.setAttribute('data-test-same', ''))
					if (viewport.width < 640) {
						await node.locator('[data-spec-feature-select]').click()
						await page.getByRole('option', { name: '只是來看看' }).click()
					}
					else {
						await node.locator('[data-spec-feature-menu]').click()
						await page.getByRole('menuitem', { name: '只是來看看' }).click()
					}
					// 只選情境時項目都還在，沒有這句話。
					await node.locator('[data-spec-feature-relation="none"]').first().waitFor()
					expect(await groups.count()).toBeGreaterThan(1)
					expect((await status.textContent())?.trim()).toBe('')
					await node.locator('[data-spec-feature-only-related]').click()
					await expect.poll(() => groups.count()).toBe(0)
					expect((await status.innerText()).trim()).toBe(message)
					expect(await status.getAttribute('data-test-same')).toBe('')
					expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0)
					// 關掉「只看相關」就回來。
					await node.locator('[data-spec-feature-only-related]').click()
					await expect.poll(() => groups.count()).toBeGreaterThan(1)
					expect((await status.textContent())?.trim()).toBe('')
				}
			}
		}
		finally { await close(context, page) }
	}, 120_000)

	it('shows a Rule in reading mode in layers: the statement, one example, the full content on demand; anchors and checks only for authors (D435 (4), D439 (7))', async () => {
		const { context, page } = await signedIn()
		try {
			let node = await openNode(page, ids.r2!)
			await node.locator('[data-spec-decision-table]').waitFor({ timeout: 15_000 })
			await node.locator('[data-spec-mode-switch] [data-spec-mode="reading"]').click()
			// 第 2 層：決策表的第一條規則寫成一句。第 3 層收著，檢查結果不在閱讀模式。
			const example = node.locator('[data-spec-reading-rule-example] [data-spec-rule-example]')
			await example.waitFor({ timeout: 15_000 })
			expect(await example.getAttribute('data-spec-rule-example-kind')).toBe('table')
			expect(await example.locator('[data-spec-rule-example-when]').innerText()).toContain('admin')
			expect(await example.locator('[data-spec-rule-example-then]').innerText()).toContain('yes')
			expect(await node.locator('[data-spec-decision-table]').count()).toBe(0)
			expect(await node.locator('[data-spec-decision-check]').count()).toBe(0)
			// 按了才展開第 3 層：完整的表，和示範它的 Scenario。
			const full = node.locator('[data-spec-reading-full]')
			expect(await full.getAttribute('aria-expanded')).toBe('false')
			await full.click()
			await node.locator('[data-spec-decision-table]').waitFor()
			expect(await full.getAttribute('aria-expanded')).toBe('true')
			expect(await node.locator(`[data-spec-node-group="demonstratedBy"] [data-spec-node-link="${ids.s5}"]`).count()).toBe(1)
			expect(await node.locator('[data-spec-decision-check]').count()).toBe(0)
			// 只有錨點的 Rule：例子是狀態圖的一小段（open 事件，關著 → 開著），錨點的區塊只在作者模式。
			node = await openNode(page, ids.r1!)
			const fragment = node.locator('[data-spec-reading-rule-example] [data-spec-rule-example-fragment]')
			await fragment.waitFor({ timeout: 15_000 })
			expect(await fragment.getAttribute('data-spec-rule-example-at')).toBe('event')
			expect(await fragment.innerText()).toContain('opened')
			expect(await node.locator('[data-spec-anchors]').count()).toBe(0)
			// 只有文字的 Rule：還沒有例子。
			node = await openNode(page, ids.r4!)
			await node.locator('[data-spec-rule-example-kind="none"]').waitFor({ timeout: 15_000 })
			// 切回作者模式，錨點和檢查回來。
			node = await openNode(page, ids.r1!)
			await node.locator('[data-spec-mode="author"]').click()
			await node.locator('[data-spec-anchors]').waitFor()
			expect(await node.locator('[data-spec-reading-full]').count()).toBe(0)
		}
		finally { await close(context, page) }
	}, 120_000)
	it('shows a Scenario in reading mode with its path on the state diagram, and highlights the path of a Scenario on its Lifecycle (D435 (5))', async () => {
		const { context, page } = await signedIn()
		try {
			let node = await openNode(page, ids.s1!)
			await node.locator('[data-spec-mode-switch] [data-spec-mode="reading"]').click()
			// 第 1 層：它示範哪條 Rule。第 2 層：路徑和整張門的狀態圖，open 這條轉換是第 1 步。
			await node.locator('[data-spec-reading-scenario]').waitFor({ timeout: 15_000 })
			expect(await node.locator(`[data-spec-reading-demonstrates] [data-spec-node-link="${ids.r1}"]`).count()).toBe(1)
			expect(await node.locator('[data-spec-reading-path]').getAttribute('data-spec-reading-path-status')).toBe('walked')
			const diagram = node.locator('[data-spec-reading-path-diagram]')
			await diagram.waitFor()
			expect(await diagram.locator('[data-spec-state-edge-steps="1"]').count()).toBe(1)
			expect(await diagram.locator('[data-spec-state-node-on-path="true"]').count()).toBe(2)
			// 第 3 層收著：按了才看到例子表和關聯。
			expect(await node.locator('[data-spec-reading-full]').getAttribute('aria-expanded')).toBe('false')
			// Lifecycle 頁：列出經過它的 Scenario，點了狀態圖標出路徑，再點一次取消。
			node = await openNode(page, ids.door!)
			const pick = node.locator(`[data-spec-lifecycle-scenarios] [data-spec-lifecycle-scenario="${ids.s1}"]`)
			await pick.waitFor({ timeout: 15_000 })
			expect(await node.locator('[data-spec-state-edge-steps]').count()).toBe(0)
			await pick.click()
			expect(await pick.getAttribute('aria-pressed')).toBe('true')
			await node.locator('[data-spec-state-edge-steps="1"]').first().waitFor()
			// 名稱前面多了第幾步，底跟著重量。
			await expect.poll(() => uncoveredLabels(node.locator('[data-spec-lifecycle-diagram] [data-spec-state-diagram]').first()), { timeout: 15_000 }).toEqual([])
			await pick.click()
			expect(await pick.getAttribute('aria-pressed')).toBe('false')
			expect(await node.locator('[data-spec-state-edge-steps]').count()).toBe(0)
		}
		finally { await close(context, page) }
	}, 120_000)
	it('shows the definition and type of a noun named in a statement or a step on hover or tap (D435 (6))', async () => {
		const { context, page } = await signedIn()
		try {
			// Rule 的 statement：滑過「角色」顯示定義和型別，卡片上有連到名詞頁的連結。
			let node = await openNode(page, ids.r2!)
			await node.locator('[data-spec-mode-switch] [data-spec-mode="reading"]').click()
			const hint = node.locator(`[data-spec-node-heading] [data-spec-noun-hint="${ids.role}"]`)
			await hint.waitFor({ timeout: 15_000 })
			expect((await hint.innerText()).trim()).toBe('角色')
			await hint.hover()
			const card = page.locator('[data-spec-noun-hint-card]')
			await card.waitFor()
			expect((await card.locator('[data-spec-noun-hint-definition]').innerText()).trim()).toBe('使用者的角色。')
			expect(await card.locator('[data-spec-noun-hint-values]').innerText()).toContain('admin')
			expect(await card.locator(`[data-spec-node-link="${ids.role}"]`).count()).toBe(1)
			// 滑過打開的卡片不搶鍵盤焦點。
			expect(await page.evaluate(() => document.activeElement?.closest('[data-spec-noun-hint-card]') === null)).toBe(true)
			await page.mouse.move(0, 0)
			await card.waitFor({ state: 'detached' })
			// 滑過之後再點一下：卡片留著，不會閃一下就關掉；滑出也不關，按 Escape 才關。
			await hint.hover()
			await card.waitFor()
			await hint.click()
			await page.waitForTimeout(600)
			expect(await card.count()).toBe(1)
			await page.mouse.move(0, 0)
			await page.waitForTimeout(600)
			expect(await card.count()).toBe(1)
			await page.keyboard.press('Escape')
			await card.waitFor({ state: 'detached' })
			// Scenario 第 2 層的步驟：名詞照樣有提示，值的佔位填第一列例子的值（admin）；點一下也打開。
			node = await openNode(page, ids.s5!)
			const steps = node.locator('[data-spec-reading-steps]')
			await steps.waitFor({ timeout: 15_000 })
			expect(await steps.locator('[data-spec-step-filled]').first().innerText()).toBe('admin')
			await steps.locator(`[data-spec-noun-hint="${ids.role}"]`).click()
			await page.locator('[data-spec-noun-hint-card] [data-spec-noun-hint-definition]').waitFor()
			await page.keyboard.press('Escape')
			await page.locator('[data-spec-noun-hint-card]').waitFor({ state: 'detached' })
			// 第 3 層的步驟留欄名的小標籤。
			await node.locator('[data-spec-reading-full]').click()
			expect((await node.locator('[data-spec-steps] [data-spec-step-value] [aria-hidden="true"]').first().innerText()).trim()).toBe('role')
		}
		finally { await close(context, page) }
	}, 120_000)
})

/**
 * 一個元素底下每一段看得見的文字和它背後的底色的最低對比（WCAG 2.x 的相對亮度）。顏色經過 canvas 換成 sRGB（Nuxt UI 的顏色是 oklch），
 * 文字的不透明度算進祖先的 opacity，底色是往上找到的第一個不透明的背景。
 */
async function minimumContrast(page: Page, selector: string): Promise<number> {
	return page.locator(selector).first().evaluate((root) => {
		const canvas = document.createElement('canvas')
		canvas.width = canvas.height = 1
		const context = canvas.getContext('2d', { willReadFrequently: true })!
		const rgba = (color: string): [number, number, number, number] => {
			context.clearRect(0, 0, 1, 1)
			context.fillStyle = '#000'
			context.fillStyle = color
			context.fillRect(0, 0, 1, 1)
			const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data
			return [r!, g!, b!, a! / 255]
		}
		const luminance = ([r, g, b]: readonly number[]) => {
			const channel = (value: number) => {
				const c = value / 255
				return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
			}
			return 0.2126 * channel(r!) + 0.7152 * channel(g!) + 0.0722 * channel(b!)
		}
		const background = (element: Element): [number, number, number] => {
			for (let current: Element | null = element; current; current = current.parentElement) {
				const [r, g, b, a] = rgba(getComputedStyle(current).backgroundColor)
				if (a > 0.99) return [r, g, b]
			}
			return [255, 255, 255]
		}
		const opacity = (element: Element) => {
			let value = 1
			for (let current: Element | null = element; current; current = current.parentElement) value *= Number(getComputedStyle(current).opacity)
			return value
		}
		let lowest = Number.POSITIVE_INFINITY
		const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
		for (let text = walker.nextNode(); text; text = walker.nextNode()) {
			const element = text.parentElement
			if (!element || !text.textContent?.trim() || element.closest('.sr-only') || element.getClientRects().length === 0) continue
			const [r, g, b, a] = rgba(getComputedStyle(element).color)
			const alpha = a * opacity(element)
			const back = background(element)
			const shown = [r, g, b].map((value, index) => value * alpha + back[index]! * (1 - alpha))
			const [light, dark] = [luminance(shown), luminance(back)].sort((x, y) => y - x)
			lowest = Math.min(lowest, (light! + 0.05) / (dark! + 0.05))
		}
		return lowest
	})
}
