import type { ExpressionProofLimits } from 'bedrock/expression'

/**
 * Lifecycle 檢查和公式證明的上限（11 §7.2「檢查的預算」、§6〔共識：D421〕）。放在自己的檔案：平台設定（`config.ts`）和檢查都讀它，
 * 平台設定不必為了兩個數字載入整個語意層；做法和 guard 抽象的上限（`guard-limits.ts`，D415）一樣。
 *
 * - **Lifecycle 的工作量上限**（`SPECDESK_LIFECYCLE_WORK_LIMIT`）：`defineLifecycle()`、`verifyLifecycleAssertions`（所有 assertion 共用）和衍生路徑的
 *   `generateTestPlan` 各自最多做這麼多工作量。快照數和轉換數的上限照固定的比例跟著走（工作量的 1/50 和 1/10，和原本固定的
 *   1,000,000 / 20,000 / 100,000 同一個比例）：量到的模型都是工作量先用完，三個分開調沒有用處。
 *   另外兩組上限照固定的比例跟著它走（D427），預設值之下數字和原本的固定值相同：整合層檢查（`lifecycle-lint.ts`）列可達圖的上限是
 *   工作量的 5 倍、快照數 1/200、轉換數 1/40（原本固定的 20,000,000 / 20,000 / 100,000）；`eventPath` 重放（`event-path.ts`）的工作量
 *   是 1/4（原本固定的 1,000,000）。
 * - **公式證明的情況上限**（`SPECDESK_PROOF_CASE_LIMIT`）：validate 裡每一個主張的證明最多分這麼多個情況。工作量和節點數的上限照
 *   bedrock 預設的比例跟著走（每個情況約 1,953 工作量、約 9.8 個節點）：量到的主張要三個一起加大才證得出更長的 list，只調其中一個沒有用。
 *   變數數和式子大小用 bedrock 的預設。只用在 validate 的主張（`expression-sampling.ts`）；邊界建議和 mutation 測試照舊用 bedrock 的預設，
 *   它們一次要做很多個證明。
 * - **主張數量的上限**（`SPECDESK_CLAIM_LIMIT`）：一份內容最多檢查幾個主張（`claim-plan.ts`，D499、D507）。照 ID 的順序取前面的，其他的是檢查沒有完成，所以同樣的內容一定
 *   檢查同樣的主張。每個主張有自己的證明上限，數量有上限，整份就一定算得完。預設值的理由在 `CLAIM_LIMIT_DEFAULT`。
 *
 * 前兩個的預設值和範圍的量測依據在 11 §7.2「上限」。
 */
export type LifecycleCheckLimits = Readonly<{ maxWork: number; maxSnapshots: number; maxTransitions: number }>
/** 整合層檢查交給 bedrock 分析的上限（`lifecycle-lint.ts`），形狀和 {@link LifecycleCheckLimits} 相同。 */
export type LifecycleAnalysisCheckLimits = LifecycleCheckLimits
export type ProofCheckLimits = Readonly<Pick<ExpressionProofLimits, 'maxCases' | 'maxWork' | 'maxNodes'>>
export type CheckLimits = Readonly<{ lifecycleWork: number; proofCases: number; claims?: number }>

export const LIFECYCLE_WORK_LIMIT_VARIABLE = 'SPECDESK_LIFECYCLE_WORK_LIMIT'
export const PROOF_CASE_LIMIT_VARIABLE = 'SPECDESK_PROOF_CASE_LIMIT'
export const CLAIM_LIMIT_VARIABLE = 'SPECDESK_CLAIM_LIMIT'

export const LIFECYCLE_WORK_LIMIT_DEFAULT = 4_000_000
export const LIFECYCLE_WORK_LIMIT_MIN = 10_000
export const LIFECYCLE_WORK_LIMIT_CEILING = 1_000_000_000

export const PROOF_CASE_LIMIT_DEFAULT = 4096
export const PROOF_CASE_LIMIT_MIN = 1
export const PROOF_CASE_LIMIT_CEILING = 1_048_576

/**
 * 主張數量的預設上限（D507）。數量是估的：`specdesk-spec` 現在只有 14 個主張，補格式之後可以檢查的 Rule 約 566 條（research/logic-extension §0.2），每條一到三個主張，
 * 大約 600 到 1,700 個。取 5,000 是留三倍左右的空間，平常不會碰到；它只防一份寫壞或由工具大量產生的規格算不完。5,000 個很小的主張全部重算連 validate 約 5 秒；
 * 用完證明上限的主張量到最久 5.9 秒，5,000 個都這樣時推算約 8 小時（11 §6）。
 */
export const CLAIM_LIMIT_DEFAULT = 5000
export const CLAIM_LIMIT_MIN = 1
/** 一個變更集和它的 base 全部的主張都要放得進結果的快取（`claim-runner.ts` 的 `RESULT_LIMIT`）。 */
export const CLAIM_LIMIT_CEILING = 20_000

export const CHECK_LIMITS_DEFAULT: CheckLimits = Object.freeze({ lifecycleWork: LIFECYCLE_WORK_LIMIT_DEFAULT, proofCases: PROOF_CASE_LIMIT_DEFAULT, claims: CLAIM_LIMIT_DEFAULT })

/** 工作量上限對應的三個 Lifecycle 上限。 */
export function lifecycleLimitsFor(work: number): LifecycleCheckLimits {
	return Object.freeze({ maxWork: work, maxSnapshots: Math.max(1, Math.floor(work / 50)), maxTransitions: Math.max(1, Math.floor(work / 10)) })
}

/**
 * 工作量上限對應的整合層檢查上限（D427）：工作量的 5 倍，快照數和轉換數是工作量的 1/200 和 1/40。預設 4,000,000 之下是
 * 20,000,000 / 20,000 / 100,000，和 D427 之前的固定值相同。快照數和轉換數也跟著走〔推得：D421、D427〕：只放大工作量時，大的模型照樣
 * 先碰到固定的快照數上限，調高設定就沒有用（和上面 `defineLifecycle()` 的三個上限一起走同一個理由）。
 */
export function lifecycleAnalysisLimitsFor(work: number): LifecycleAnalysisCheckLimits {
	return Object.freeze({ maxWork: work * 5, maxSnapshots: Math.max(1, Math.floor(work / 200)), maxTransitions: Math.max(1, Math.floor(work / 40)) })
}

/** 工作量上限對應的 `eventPath` 重放工作量（D427）：1/4，預設 4,000,000 之下是 1,000,000，和 D427 之前的固定值相同。 */
export function eventPathReplayWorkFor(work: number): number {
	return Math.max(1, Math.floor(work / 4))
}

/** 情況上限對應的三個證明上限（bedrock 的預設是 1,024 個情況、2,000,000 工作量、10,000 個節點）。 */
export function proofLimitsFor(cases: number): ProofCheckLimits {
	return Object.freeze({ maxCases: cases, maxWork: Math.ceil(cases * 2_000_000 / 1024), maxNodes: Math.ceil(cases * 10_000 / 1024) })
}

let active: CheckLimits | undefined
let lifecycle: LifecycleCheckLimits = lifecycleLimitsFor(LIFECYCLE_WORK_LIMIT_DEFAULT)
let proof: ProofCheckLimits = proofLimitsFor(PROOF_CASE_LIMIT_DEFAULT)
let analysis: LifecycleAnalysisCheckLimits = lifecycleAnalysisLimitsFor(LIFECYCLE_WORK_LIMIT_DEFAULT)
let replay: number = eventPathReplayWorkFor(LIFECYCLE_WORK_LIMIT_DEFAULT)

/** 伺服器讀完平台設定時設定一次（`setPlatformConfig`）；傳 undefined 回到預設值。 */
export function setCheckLimits(limits: CheckLimits | undefined): void {
	active = limits
	lifecycle = lifecycleLimitsFor((limits ?? CHECK_LIMITS_DEFAULT).lifecycleWork)
	analysis = lifecycleAnalysisLimitsFor((limits ?? CHECK_LIMITS_DEFAULT).lifecycleWork)
	replay = eventPathReplayWorkFor((limits ?? CHECK_LIMITS_DEFAULT).lifecycleWork)
	proof = proofLimitsFor((limits ?? CHECK_LIMITS_DEFAULT).proofCases)
}

/** 目前生效的設定；沒有載入平台設定時（測試、只用語意層的程式）是預設值。 */
export function activeCheckLimits(): CheckLimits {
	return active ?? CHECK_LIMITS_DEFAULT
}

/** 目前生效的主張數量上限。 */
export function activeClaimLimit(): number {
	return activeCheckLimits().claims ?? CLAIM_LIMIT_DEFAULT
}

/** 目前生效的 Lifecycle 上限（同一個物件，直到設定改變）。 */
export function activeLifecycleLimits(): LifecycleCheckLimits {
	return lifecycle
}

/** 目前生效的公式證明上限（同一個物件，直到設定改變）。 */
export function activeProofLimits(): ProofCheckLimits {
	return proof
}

/** 生效的公式證明上限的幾分之一。 */
export function proofShare(parts: number): ProofCheckLimits {
	const part = (limit: number) => Math.max(1, Math.floor(limit / parts))
	return { maxCases: part(proof.maxCases), maxWork: part(proof.maxWork), maxNodes: part(proof.maxNodes) }
}

/** 目前生效的整合層檢查上限（同一個物件，直到設定改變；bedrock 在同一個 definition、同樣的上限上共用列舉一次的可達圖）。 */
export function activeLifecycleAnalysisLimits(): LifecycleAnalysisCheckLimits {
	return analysis
}

/** 目前生效的 `eventPath` 重放工作量。 */
export function activeEventPathReplayWork(): number {
	return replay
}
