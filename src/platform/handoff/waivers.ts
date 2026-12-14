import { canonicalJsonBytes } from '../../domain/canonical-json'
import { isRecord } from '../../domain/validation'
import type { DerivedIndex, ValidationDiagnostic } from '../derived-index/index'
import { sha256Digest } from '../derived-index/snapshot'
import { validateDerivedIndex } from '../derived-index/validate'
import { pinDigestOf, type ImpactPolicy } from '../impact/semantic-diff'
import { bindUnit, DECISION_BINDS_MAX, stableFindingPath, type DecisionBind, type DecisionBinding, type DecisionFinding, type DecisionKind } from '../reviews/decision-binding'
import { contradictionScope, type ContradictionScope } from '../semantic/contradiction-scope'

/**
 * 豁免和「接受為驗證依據」的效力（W-03h2；11 §7.4〔共識：D76、D265、D278、D329〕〔推得：D353、D357〕，18 §2）。記錄時算綁定
 * （{@link bindDecision}，`src/server/projects/reviews.ts` 在 resolve 時呼叫），交接時判斷效力（{@link WaiverEvaluator}，
 * `readiness.ts`）；兩邊用同一份「牽涉的節點」（`semantic/contradiction-scope.ts`）。
 *
 * - **綁定由系統算**〔判讀〕：呼叫端只給種類和（要豁免哪一個時）`finding`，`binds` 是記錄當下那個矛盾牽涉的每個節點和它的 digest
 *   （D329）。digest 和留言的 `seen.digest`、交接的 pin 同一種（`pinDigestOf`，D247；Lifecycle 是行為投影，D323、D339）。
 * - **效力**（D329）：綁定的 digest 全部和現在相同（{@link WaiverEvaluator.holds}）。豁免另外要「涵蓋」某個現在的已知矛盾
 *   （{@link WaiverEvaluator.covers}）：那個矛盾現在牽涉的節點都在綁定裡（之後才牽涉進來的節點沒有被看過，不算涵蓋）；寫了 `finding`
 *   時診斷碼和位置相同；沒寫時只有一筆綁定，涵蓋只牽涉那個節點自己的全部已知矛盾（11 §6：一份豁免涵蓋那個 digest 下的全部）。寫了
 *   `finding` 的豁免，那個矛盾不再出現就沒有效力（{@link WaiverEvaluator.inEffect}）。
 * - **位置**：`finding.path` 用不隨順序改變的寫法（`decision-binding.ts` 的 `stableFindingPath`）：例子列寫列 ID；Rule 的錨點寫
 *   錨點內容的 digest〔判讀：錨點沒有元素 ID，順序又不算進 Rule 的 digest（11 §7.3），內容相同的錨點就是同一筆〕。validate 的診斷照舊
 *   用順序，比對前換過來。
 * - **同一個位置的好幾筆診斷**〔判讀〕：11 §7.4 用診斷碼和位置認一個矛盾。validate 有幾種診斷會在同一個位置回報好幾筆（同一張決策表
 *   的好幾組矛盾都報在那一組的第一條規則上；同一列違反好幾個 invariant），一份寫了 `finding` 的豁免涵蓋那個位置上同一個診斷碼的每一筆。
 */

export type KnownContradiction = Readonly<{ code: string; node: string; path: string }>

/** validate 的診斷裡的已知矛盾（11 §7.4 的四種診斷之一，D276）。 */
export function knownContradictionsIn(diagnostics: readonly ValidationDiagnostic[]): readonly KnownContradiction[] {
	return diagnostics.flatMap(diagnostic => diagnostic.kind === 'knownContradiction' && diagnostic.node !== undefined ? [{ code: diagnostic.code, node: diagnostic.node, path: diagnostic.path }] : [])
}

const validations = new WeakMap<DerivedIndex, Promise<readonly ValidationDiagnostic[]>>()

/**
 * 一份衍生索引的 validate 結果，每份索引算一次（索引照 Git tree 快取，P1-04；交接的每一頁、每次 `uri` 讀取和記錄豁免都用同一份）。
 * 失敗的不留在快取裡。
 */
export function validationOf(index: DerivedIndex): Promise<readonly ValidationDiagnostic[]> {
	let found = validations.get(index)
	if (!found) {
		found = validateDerivedIndex(index)
		validations.set(index, found)
		found.catch(() => {
			if (validations.get(index) === found) validations.delete(index)
		})
	}
	return found
}

export type WaiverEvaluator = Readonly<{
	/** 診斷的位置換成不隨順序改變的寫法（例子列寫列 ID，錨點寫內容的 digest）。 */
	stablePath: (node: string, path: string) => string
	/** 位置在 `node` 的 `path`（哪一種寫法都可以）上的已知矛盾牽涉的節點和它們現在的 digest；節點不在索引裡時是 undefined。 */
	involved: (node: string, path: string) => readonly DecisionBind[] | undefined
	/** 綁定的 digest 全部和現在相同。 */
	holds: (binding: DecisionBinding) => boolean
	/** 這份豁免現在涵蓋這個已知矛盾。 */
	covers: (binding: DecisionBinding, finding: KnownContradiction) => boolean
	/** 這份 Decision 現在還有效力；`contradictions` 是現在的已知矛盾。 */
	inEffect: (binding: DecisionBinding, contradictions: readonly KnownContradiction[]) => boolean
}>

const evaluators = new WeakMap<DerivedIndex, Map<ImpactPolicy, WaiverEvaluator>>()

/** 一份衍生索引的 {@link WaiverEvaluator}（每份索引、每個 policy 一個；牽涉的節點每個單位只算一次）。 */
export function waiverEvaluator(index: DerivedIndex, policy: ImpactPolicy): WaiverEvaluator {
	let byPolicy = evaluators.get(index)
	if (!byPolicy) evaluators.set(index, byPolicy = new Map())
	let found = byPolicy.get(policy)
	if (!found) byPolicy.set(policy, found = createEvaluator(index, policy))
	return found
}

function createEvaluator(index: DerivedIndex, policy: ImpactPolicy): WaiverEvaluator {
	let scope: ContradictionScope | undefined
	const rowIds = new Map<string, readonly (string | undefined)[]>()
	const rowsOf = (node: string): readonly (string | undefined)[] => {
		let found = rowIds.get(node)
		if (!found) {
			const examples = index.resources.find(resource => resource.id === node)?.data.examples
			const rows = isRecord(examples) && Array.isArray(examples.rows) ? examples.rows : []
			rowIds.set(node, found = rows.map(row => isRecord(row) && typeof row.id === 'string' ? row.id : undefined))
		}
		return found
	}
	const anchorKeys = new Map<string, readonly (string | undefined)[]>()
	const anchorKeysOf = (node: string): readonly (string | undefined)[] => {
		let found = anchorKeys.get(node)
		if (!found) {
			const anchors = index.resources.find(resource => resource.id === node)?.data.anchors
			anchorKeys.set(node, found = (Array.isArray(anchors) ? anchors : []).map(anchor => isRecord(anchor) ? sha256Digest(canonicalJsonBytes(anchor)) : undefined))
		}
		return found
	}
	const stablePath = (node: string, path: string) => stableFindingPath(path, position => rowsOf(node)[position], position => anchorKeysOf(node)[position])
	// 一份索引裡每個單位的 digest 只算一次（`pinDigestOf` 每次都掃過全部資源）。
	const digests = new Map<string, string | undefined>()
	const digestOf = (unit: string): string | undefined => {
		if (!digests.has(unit)) digests.set(unit, pinDigestOf(index, policy, unit))
		return digests.get(unit)
	}
	const involved = (node: string, path: string): readonly DecisionBind[] | undefined => {
		const units = (scope ??= contradictionScope(index)).of(node, stablePath(node, path))
		if (!units) return undefined
		// 沒有 digest 的（不在索引裡的 ID）略過：記錄和判斷兩邊算法相同。
		return units.flatMap((unit) => {
			const digest = digestOf(bindUnit(unit))
			return digest === undefined ? [] : [{ ...unit, digest }]
		})
	}
	const held = new WeakMap<DecisionBinding, boolean>()
	const holds = (binding: DecisionBinding): boolean => {
		let found = held.get(binding)
		if (found === undefined) held.set(binding, found = binding.binds.every(bind => digestOf(bindUnit(bind)) === bind.digest))
		return found
	}
	const covers = (binding: DecisionBinding, finding: KnownContradiction): boolean => {
		if (binding.kind !== 'waive' || !holds(binding)) return false
		const path = stablePath(finding.node, finding.path)
		if (binding.finding) {
			if (binding.finding.code !== finding.code || binding.finding.node !== finding.node || binding.finding.path !== path) return false
		}
		else if (binding.binds.length !== 1 || binding.binds[0]!.node !== finding.node) return false
		const now = involved(finding.node, path)
		if (!now) return false
		const bound = new Set(binding.binds.map(bind => `${bind.node}\u0000${bind.row ?? ''}`))
		return now.every(unit => bound.has(`${unit.node}\u0000${unit.row ?? ''}`))
	}
	return Object.freeze({
		stablePath,
		involved,
		holds,
		covers,
		inEffect: (binding, contradictions) => binding.finding ? contradictions.some(finding => covers(binding, finding)) : holds(binding),
	})
}

export type DecisionRequest = Readonly<{ kind: DecisionKind; finding?: DecisionFinding }>

/** 記錄的錨點：節點（`kind` 是它的資源種類）或例子列。 */
export type DecisionAnchor = Readonly<{ node: string; row?: string; kind: string }>

/**
 * 記錄有種類的 Decision 時算綁定（11 §7.4；見檔頭）。`contradictions` 是那個版本的已知矛盾。不能記錄時回傳原因（給呼叫端的訊息）。
 *
 * - `accept_as_evidence`：只在 Rule 上（11 §6：Rule 的驗證依據），沒有 `finding`，綁定那條 Rule。
 * - `waive` 寫了 `finding`：`finding` 的節點就是錨點的節點（11 §7.4：在錨定該節點的留言串 resolve）；錨點是例子列時位置要在那一列；
 *   那個版本要有這個已知矛盾。綁定它牽涉的每個節點。
 * - `waive` 沒寫 `finding`：綁定錨點一個節點，涵蓋只牽涉它自己的全部已知矛盾；那個版本沒有這種矛盾時不記錄（會是一份沒有作用的豁免）。
 */
export function bindDecision(evaluator: WaiverEvaluator, contradictions: readonly KnownContradiction[], anchor: DecisionAnchor, request: DecisionRequest): Readonly<{ ok: true; binding: DecisionBinding }> | Readonly<{ ok: false; message: string }> {
	const refuse = (message: string) => ({ ok: false as const, message })
	const unit = { node: anchor.node, ...(anchor.row === undefined ? {} : { row: anchor.row }) }
	if (request.kind === 'accept_as_evidence') {
		if (request.finding) return refuse('accept_as_evidence takes no finding: it accepts other verification evidence for the Rule as a whole (11 §6, §7.4).')
		if (anchor.kind !== 'rule' || anchor.row !== undefined) return refuse('accept_as_evidence is recorded on a thread anchored on a Rule: verification evidence belongs to Rules (11 §6).')
		const own = evaluator.involved(anchor.node, '')?.find(bind => bind.node === anchor.node && bind.row === undefined)
		if (!own) return refuse('The Rule is not in that version.')
		return { ok: true, binding: { kind: 'accept_as_evidence', binds: [own] } }
	}
	const on = contradictions.filter(item => item.node === anchor.node)
	if (request.finding) {
		const finding = { code: request.finding.code, node: request.finding.node, path: evaluator.stablePath(request.finding.node, request.finding.path) }
		if (finding.node !== anchor.node) return refuse('finding.node must be the node this thread is anchored on: a waiver is recorded on a thread anchored on the node that reports the contradiction (11 §7.4).')
		if (anchor.row !== undefined && finding.path !== `/examples/rows/${anchor.row}` && !finding.path.startsWith(`/examples/rows/${anchor.row}/`)) return refuse('This thread is anchored on an example row, so finding.path must be on that row (/examples/rows/<row>...).')
		if (!on.some(item => item.code === finding.code && evaluator.stablePath(item.node, item.path) === finding.path)) return refuse(`That version has no known contradiction ${finding.code} at ${finding.path} on this node; copy code and path from a known contradiction that validate or the handoff readiness reports there (11 §7.4).`)
		const binds = evaluator.involved(finding.node, finding.path)
		if (!binds || !binds.some(bind => bind.node === unit.node && bind.row === unit.row)) return refuse('The anchor of this thread is not part of that contradiction in that version.')
		if (binds.length > DECISION_BINDS_MAX) return refuse(`That contradiction involves ${binds.length} nodes, more than a Decision can bind (${DECISION_BINDS_MAX}).`)
		return { ok: true, binding: { kind: 'waive', binds, finding } }
	}
	const digest = evaluator.involved(anchor.node, anchor.row === undefined ? '' : `/examples/rows/${anchor.row}`)?.find(bind => bind.node === unit.node && bind.row === unit.row)
	if (!digest) return refuse('The anchor of this thread is not in that version.')
	const binding: DecisionBinding = { kind: 'waive', binds: [digest] }
	if (!on.some(item => evaluator.covers(binding, item))) {
		return refuse(on.length === 0
			? 'That version has no known contradiction on this node, so there is nothing to waive (11 §7.4).'
			: 'Every known contradiction on this node in that version involves other nodes too, so the waiver must name the one it waives: pass finding { code, node, path } copied from validate or the handoff readiness (11 §7.4, D329).')
	}
	return { ok: true, binding }
}
