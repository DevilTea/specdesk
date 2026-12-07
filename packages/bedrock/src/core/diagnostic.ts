import type { SourcePath } from './types'

/**
 * 各模組 Diagnostic 共用的四個欄位（D311）。只在型別層級共用：各模組的 severity 集合和 path 的寫法不同
 * （lifecycle 用 `incomplete` 表示上限用完、path 是字串陣列；decision 用 code 和外層的 status 表示），
 * 執行時產生的值照各模組原本的規則，code 的值不加 namespace。
 */
export interface DiagnosticBase<Code extends string, Severity extends string, Path extends SourcePath = SourcePath> {
	code: Code
	severity: Severity
	message: string
	path: Path
}
