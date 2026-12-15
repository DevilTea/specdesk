/**
 * guard 抽象的兩個上限（11 §7.4〔共識：D405、D415〕）。放在自己的檔案：平台設定（`config.ts`）和檢查（`guard-abstraction.ts`）都讀它，
 * 平台設定不必為了兩個數字載入整個語意層。
 *
 * - **組合上限**：guard 讀的值的組合數超過時不開始檢查。
 * - **工作量上限**：檢查做到一半用完時停下來。每一組算一個，掃過每個快照的邊、每一次重做 assertion 檢查的工作量都算。
 *
 * 兩個都能用平台設定調整（`SPECDESK_GUARD_COMBINATION_LIMIT`、`SPECDESK_GUARD_WORK_LIMIT`）。預設值和範圍的量測依據在 11 §7.4「上限」。
 */
export type GuardAbstractionLimits = Readonly<{ combinations: number; work: number }>

export const GUARD_COMBINATION_LIMIT_VARIABLE = 'SPECDESK_GUARD_COMBINATION_LIMIT'
export const GUARD_WORK_LIMIT_VARIABLE = 'SPECDESK_GUARD_WORK_LIMIT'

export const GUARD_COMBINATION_LIMIT_DEFAULT = 1_048_576
export const GUARD_COMBINATION_LIMIT_MIN = 1
export const GUARD_COMBINATION_LIMIT_CEILING = 1_000_000_000

export const GUARD_WORK_LIMIT_DEFAULT = 50_000_000
export const GUARD_WORK_LIMIT_MIN = 1000
export const GUARD_WORK_LIMIT_CEILING = 1_000_000_000_000

export const GUARD_LIMITS_DEFAULT: GuardAbstractionLimits = Object.freeze({ combinations: GUARD_COMBINATION_LIMIT_DEFAULT, work: GUARD_WORK_LIMIT_DEFAULT })

let active: GuardAbstractionLimits | undefined

/** 伺服器讀完平台設定時設定一次（`setPlatformConfig`）；傳 undefined 回到預設值。 */
export function setGuardLimits(limits: GuardAbstractionLimits | undefined): void {
	active = limits
}

/** 目前生效的上限；沒有載入平台設定時（測試、只用語意層的程式）是預設值。 */
export function activeGuardLimits(): GuardAbstractionLimits {
	return active ?? GUARD_LIMITS_DEFAULT
}
