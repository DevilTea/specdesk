/**
 * 測試的 timeout 是用來抓卡住的測試，不是效能斷言。全域預設維持 Vitest 的 5 秒，一般的測試卡住時很快就失敗；平常就要跑
 * 1 秒以上的測試從這裡拿明確的 timeout，離平常的耗時有 10 倍左右的餘裕，真的卡住還是會失敗。
 *
 * 為什麼要留這麼多（issue #108）：同一個 commit 的同一個 CI job，在不同的 runner 上量到 106 秒到 268 秒，單一測試最多
 * 慢到平常的 4 倍；本機同時跑 Playwright 的測試組時也一樣。平常跑 1.3 到 2 秒的測試留在 5 秒的預設，遇到慢的 runner 就逾時。
 *
 * 新的測試在 CI 上超過 1 秒（Vitest 的輸出會列出耗時）就從這裡拿 timeout：整組都重的放在 `describe`，只有一兩個重的放在
 * 那個測試上。
 */

/**
 * 整組都重的伺服器端測試：每個測試建立真的 Workspace、Git repository（clone、fetch、push）、資料庫，或啟動打包好的
 * Nitro 伺服器。放在 `describe` 的選項上，已經有自己 timeout 的測試不受影響。
 */
export const HEAVY_SERVER_SUITE_TIMEOUT_MS = 20_000

/**
 * 單一個重的測試：在一個測試裡算完上限大小的模型或規則、跑過所有語言，或是負擔第一次載入的成本。同一個檔案的其他測試
 * 留在預設。
 */
export const HEAVY_TEST_TIMEOUT_MS = 20_000
