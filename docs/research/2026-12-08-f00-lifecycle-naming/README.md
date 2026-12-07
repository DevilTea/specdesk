# 2026-12-08 Lifecycle 編譯名稱的實驗（F-00 §4）

- 狀態：**研究紀錄**。owner 在 2026-12-08 依這份實驗決定編譯時用 ID 衍生的名稱（D337），以 decisions.md 和 RFC 為準；設計和問題見 [F-00 設計文件](../../rfc/research/f00-foundation.md) §4、§11。
- 問題：D323 之後 Lifecycle 存 specdesk 自己的格式（元素帶內部 ID 和 `key`），分析時編譯成 `bedrock/lifecycle` 的 Config。Config 裡的名稱可以用元素的 `key`，也可以用從 ID 衍生的名稱。兩種做法的分析結果差在哪裡？只改一個 `key`（D323 的改名）時，分析結果會不會變？
- 做法：拿 `tests/fixtures/lifecycles/` 的三份 slice A 模型（舊格式，`model` 就是 Config），照模型的結構把名稱逐一替換：全部換成 `x` 加上 32 位十六進位（模擬 ID 衍生的名稱），或只換一個名稱（模擬改名）；再用 bedrock 跑 `defineLifecycle`、`verifyLifecycleAssertions`、`generateTestPlan(effects)` 和可達狀態數，換回原名比較。
- 限制：替換程式只處理這三份模型用到的欄位（沒有 `routes`、`emits`）；只比較衍生路徑的事件序列，沒有比較每一步的快照。

## 重跑

```bash
pnpm install --frozen-lockfile
pnpm run build:packages
node docs/research/2026-12-08-f00-lifecycle-naming/naming.mjs tests/fixtures/lifecycles/slice-a-final.json
```

輸出存在 `out-*.txt`。

## 結果

| 模型 | 可達狀態 | 衍生案例 | assertion 結果（依 assertion 對照） | `define()` warning | ID 名稱和 key 名稱的衍生路徑 |
| --- | --- | --- | --- | --- | --- |
| slice-a-final | 52／52 | 52／52 | 13 條都 pass，相同 | 無，相同 | 10 條不同 |
| slice-a-pre-d219 | 50／50 | 49／49 | `escapeHatch` fail，其餘 pass，相同 | 無，相同 | 10 條不同 |
| slice-a-pre-d218 | 52／52 | 51／51 | `claimCanBeLifted` fail，其餘 pass，相同 | `DEAD_END_STATE`，相同 | 10 條不同 |

- 不同的 10 條都是「同樣長度的最短路徑選了另一條」：例如 key 名稱選 `changeTargetConflict changeTargetClean`，ID 名稱選 `targetAdvancedConflict changeTargetClean`。bedrock 在同長的候選之間依名稱排序決定，所以名稱改變會換掉見證路徑；可達性、案例數、assertion 和 warning 不受影響。
- **只改一個 key 也會換掉見證路徑**：用 key 名稱編譯時，把事件 `targetAdvancedConflict` 改名成 `aTargetAdvancedConflict`（或把 `changeTargetConflict` 改名成 `zChangeTargetConflict`），52 條裡有 10 條衍生路徑換成別條；改 `write`、`abandon`、狀態 `unsatisfied`、member `sync` 的名稱時路徑不變（`merge` 改名只換了順序）。
- 判讀：D323 的 digest 不含 `key`，交接是否過期照 digest 判斷（D281）。如果編譯用 key，純粹的改名不改變 digest，卻可能換掉衍生路徑（交接的 `derivedPaths`、衍生 Scenario 和 `@spec:path:`）。用 ID 衍生的名稱編譯，分析只看 digest 涵蓋的內容，改名完全不影響分析。代價是見證路徑和現在的結果不逐條相同（每份模型 10 條），所以 D323「分析結果和原樣存放時相同」要寫清楚比較的是哪些結果。
