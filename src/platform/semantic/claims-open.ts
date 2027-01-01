/**
 * 主張（`expression.claims`）開放了沒有（17 §9.1〔共識：D563〕）。`claims` 選項沒有寫的時候用這個值：寫入、讀取、儲存的檢查、索引和匯出都是同一個，開放時只改這一行。
 * 檢查和對照做好之前一律是 `false`；測試要開放整個服務時換掉這個模組（`vi.mock`，`tests/platform-projects-state-claims.test.ts`）。
 */
export const CLAIMS_OPEN: boolean = false
