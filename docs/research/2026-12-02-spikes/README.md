# 2026-12-02 的兩個試作

第 1 階段語意模型設計的依據（D231–D239）。內容是試作當時的原樣，只拿掉 `node_modules`、`package-lock.json` 和可以重新產生的大型輸出（`test-plan.global.json`、`uiux-all.json`）。

- `spike-lifecycle/`：用 merifold 0.1.0 的有限狀態模型重寫三段規格（變更集和 merge、專案狀態、Workspace 格式的對照組），檢驗「先收斂成狀態機再細化」的做法；`lib/` 是整合層檢查的原型。重跑方式：在資料夾裡安裝 `@deviltea/merifold@0.1.0`，再執行 `node lib/check.mjs <model.json>`。
- `spike-rules/`：沒有生命週期的規則分類（uiux 的 dogfood 規格和 RFC 抽樣）、決策表的檢查器和兩張決策表、資料形狀的 property 試作。

試作的報告摘要見 [phase-1 計畫](../../plan/phase-1.md) 和 `decisions.md` 的 D231–D239。這些檔案是研究紀錄，不是規格；第 1 階段的結束條件會拿其中的模型和決策表當 fixture。

## 和原樣不同的地方

- `spike-lifecycle/sync-cost/*/before|after/generated.global.feature` 拿掉了：可以用 `node lib/sync-cost.mjs` 重新產生，其中四份和 `slice-a/09-generated/generated.global.feature` 完全相同。
- `spike-rules/lib/`、`spike-rules/shape/` 裡寫死的本機絕對路徑改成相對於檔案本身的路徑，指向這個 repo 的根目錄（`src/`、`node_modules/`、`.reference/`、`docs/rfc/`）。`node_modules/.pnpm/` 底下的路徑帶著試作當時的套件版本，版本變了要跟著改。
- 這些模型和決策表的格式是試作用的，和 RFC 草案（11 §7、§8）的欄位名稱不完全相同；當作測試 fixture 之前要先轉成草案的格式。
