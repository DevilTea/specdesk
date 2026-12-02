# 第 0 階段：基礎

[← RFC 索引](../rfc/README.md)

- 狀態：**owner 已確認（2026-11-24）**，從 P0-01 開始。
- 範圍：[26](../rfc/cross-cutting/26-packaging-migration.md) §2 第 0 階段那一列（D111）。
- 結束條件：建立專案後，空的 Workspace 可以走完「寫入 → 核准 → merge → push」；驗收情境另外涵蓋同步和衝突、改目標、備份還原、push 被拒的兩種情況、崩潰復原，SQLite 和 PostgreSQL 兩邊都要跑（D187）。
- 每個工作項目的依據以 RFC 為準；實作時發現 RFC 沒寫或互相矛盾的地方，停下來提出 RFC 的修改，不自己發明規則。

## 起點

程式碼是 uiux `1e82b6db` 的複本（2026-11-24 盤點）：

| 區域 | 現況 | 第 0 階段 |
| --- | --- | --- |
| 儲存引擎 `src/persistence/` | 檔案式 JSON、revision CAS、交易日誌，鎖和日誌放在 Workspace 裡 | 大幅調整（D4 沿用 uiux 的引擎）：日誌和鎖搬到資料目錄、應用層鎖、軟刪除、schemaVersion 1 |
| 存取控制 `src/server/access/`、`src/application/access/` | 名冊是 `$UIUX_HOME` 裡的檔案；憑證只存 sha256 | 名冊改成平台資料庫；憑證雜湊、遮罩、權限 key 的概念沿用 |
| 伺服器 runtime `src/server/selected-workspace.ts` | 單一 Workspace 的全域單例 | 重寫成以專案為單位的 runtime |
| Git `src/persistence/git.ts`、`git-changes.ts` | 只有唯讀檢查 | 變更集、merge、備份都是新寫 |
| MCP `src/mcp/server.ts` | 約 50 個 tool，綁單一 Workspace | 只留骨架，依 RFC 重建 |
| Workbench `app/` | 登入、成員頁可以沿用；其餘是 View、Flow、Review、預覽 | 骨架和帳號相關頁面沿用，專案相關頁面新寫 |
| 預覽、證據、Kit、Adapter、View／Flow／Review 領域 | 約 2 萬行以上 | 移出版控，放進 `.reference/`（D188） |
| 測試 | 262 個檔案，85 個綁單一 Workspace 的 server，59 個綁現有儲存引擎 | 跟著移出的程式碼一起移出；留下的基礎設施保留測試，另外建立新的測試基礎 |
| 資料庫、環境變數設定、職責、核准、變更集、trailer、模組啟用、平台帳號 | 沒有 | 新寫 |

## 工作項目

| 編號 | 工作 | 依據 | 驗收 | 依賴 |
| --- | --- | --- | --- | --- |
| P0-01 | **清理基線**：`.spec/`、`.uiux/`、`uiux-components.json` 和後續階段才需要的程式碼（預覽、證據、Kit、Adapter、View／Flow／Review 的領域和頁面、交接匯出）連同測試、script、文件移出版控；`.reference/` 加進 `.gitignore`，放 uiux `1e82b6db` 的快照；移除依賴它們的檢查（CI 的 `dogfood-check`、`dogfood-guard`，`pnpm check` 裡的 `spec:validate`、`design:tokens --check`、`kit:diff`，`@deviltea/spec-tool` 依賴，測試設定裡的 `.uiux/` 指紋檢查）；留下 Nuxt 外殼、登入和成員頁、介面字串、憑證雜湊、canonical JSON、ID 等基礎設施 | D162、D188 | CI 綠燈；`pnpm check` 只剩 lint、typecheck、留下的測試、build；版控裡沒有被移出的路徑 | — |
| P0-02 | **改名**：套件和 CLI `specdesk`、環境變數 `SPECDESK_*`、MCP server 名稱、Workspace 資料夾 `.specdesk/`、憑證前綴和 HTTP header 等對外名稱 | D88、D89 | 程式碼和文件沒有殘留的 `uiux` 對外名稱（`.spec/`、`.uiux/` 參考資料除外） | P0-01 |
| P0-03 | **平台設定**：環境變數讀取和驗證、`_FILE` 寫法、`SPECDESK_SECRET_KEY` 用 HKDF 導出子金鑰並支援輪替 | D121、D187 | 缺少或不合法的設定在啟動時明確失敗；機密不出現在 log | P0-02 |
| P0-04 | **資料庫層**：同時支援 SQLite 和 PostgreSQL 的存取層與 schema migration；沒設定時用資料目錄裡的 SQLite | D72、D120 | 兩種資料庫都跑同一套 migration 和測試，CI 兩邊都跑 | P0-03 |
| P0-05 | **平台帳號和登入**：帳號、平台管理員、CLI 建立第一位管理員（伺服器執行時也能用，D193）、一次性設定連結、argon2id、登入頻率限制、session cookie、停用和恢復、平台 audit log；登入提供者介面照兩類設計 | D117、D118、D186、D187 | 管理員建立帳號 → 使用者設定密碼 → 登入；停用後 session 失效；重新產生連結記進 audit log | P0-04 |
| P0-06 | **專案、成員和職責**：建立專案、slug、成員、職責和權限 key、範本、至少一位專案管理、專案狀態機、封存和刪除 | D117、D122、D130、D131、D136、D139、D146、D168、D169、D181、D185 | 依 29 §8 的每個狀態只開放對應的介面；最後一位專案管理不能移除 | P0-05 |
| P0-07 | **token**：Agent token 和個人 token、限定職責、到期日、每次請求重新計算權限、個人 token 政策、各介面接受的憑證 | D85、D123、D166、D179、D186 | Agent token 永遠拿不到核准、定案和流程類權限；MCP 只接受 Bearer token；改變狀態的 cookie 請求檢查 Origin | P0-06 |
| P0-08 | **以專案為單位的 runtime**：取代單一 Workspace 的單例；資料目錄每個專案一個子目錄；實例守衛（資料目錄和資料庫裡的租約） | D117、D134、D191、D194 | 兩個專案同時運作，互不影響；同一個資料目錄或同一個資料庫啟動第二個實例會被拒絕 | P0-04 |
| P0-09 | **專案的 G0**：遠端 URL 正規化和綁定檢查、產生 SSH 金鑰或填入 HTTPS token（加密存在資料庫）、讀寫驗證、偵測預設分支、空 repo 拒絕、clone、認證失效狀態 | D25、D27、D119、D171、D175、D181 | 對 GitHub 和 GitLab 測試 repo 走完 G0；空 repo 被拒並給出指引 | P0-06、P0-08 |
| P0-10 | **儲存引擎**：schemaVersion 1、pretty JSON、UUIDv7、revision CAS、軟刪除、交易日誌在資料目錄、應用層鎖；每個 worktree 一個實例 | D4、D57、D58、D59、D62、D115、D120、D134、D174 | 崩潰後依交易日誌復原；並行寫入照 revision CAS 拒絕 | P0-02 |
| P0-11 | **變更集**：分支加 worktree、草稿旗標、標題、寫入序號、放棄、遠端備份和還原、同步（replay、以資源為單位的衝突）、改目標 | D21、D83、D86、D87、D132、D133、D145、D176、D182、D184 | 衝突時雙方版本都在 Git ref 裡；還原的變更集是草稿、沒有核准 | P0-09、P0-10 |
| P0-12 | **核准**：核准規則（以目標分支的版本為準）、以職責身分核准、計數、「不同的人」開關、依分類判斷作者、寫入後作廢、merge 時重新計算、解析不到的職責 | D23、D124、D143、D166、D173、D177、D178 | 核准帶的寫入序號不符就拒絕；一人多職勾兩個職責能滿足兩個條件 | P0-06、P0-11 |
| P0-13 | **merge**：同一目標分支排隊、第 0 階段生效的合併前限制、squash、trailer、push 被拒的兩種處理、以遠端 Git 為準的崩潰復原 | D22、D24、D86、D127、D128、D129、D183、D187 | 崩潰在 push 前後都不會 merge 兩次；分支保護造成的拒絕不重試 | P0-11、P0-12 |
| P0-14 | **分支模型**：長期分支和樣式（語法見 D189）、merge 方向、分支合併、外部 commit 改開合併變更集、建立長期分支 | D28、D83、D180、D189 | Git flow 的設定下，`release/*` → `main` 的分支合併可以執行；外部 commit 被找出來要求核准 | P0-13 |
| P0-15 | **Workspace 配置和模組啟用**：初始化變更集、Workspace 設定、模組啟用和依賴、Partition | D46、D51、D56、D82、D131 | 未初始化的專案透過初始化變更集變成正常狀態 | P0-11 |
| P0-16 | **操作紀錄**：專案的操作紀錄和平台 audit log 存在資料庫 | D72、D128 | 不產生 commit 的事件都查得到 | P0-04 |
| P0-17 | **MCP 骨架**：依專案的端點、依權限和模組列出工具、身分和範圍的讀取工具、變更集工具、Workspace 配置的寫入工具 | D46、D54、D117、D122、D165、D179 | Agent 用 token 透過 MCP 開變更集、寫入 Workspace 設定、標成可以審查 | P0-07、P0-11、P0-15 |
| P0-18 | **Workbench 骨架**：登入和設定密碼、平台管理（帳號、專案）、專案的 G0 精靈、成員、職責、token、變更集清單和詳細頁（核准、merge）、唯讀的平台設定 | D117、D118、D121、D124 | 人在 Workbench 完成核准和 merge | P0-05 至 P0-14 |
| P0-19 | **容器映像和部署**：Dockerfile、compose 範例（含 reverse proxy）、資料目錄、驗證 Git 的擁有者檢查（25 §2 的〔推論〕） | D25、D96、D117、D120、D121 | 用映像在乾淨的機器上建立專案並走完結束條件 | P0-03、P0-04 |
| P0-20 | **端到端驗收**：結束條件和 D187 列出的情境，SQLite 和 PostgreSQL 兩邊；崩潰復原的範圍見 D229 | D187、D227、D229 | 全部情境在 CI 通過（CI 停用期間的做法見 D228） | 全部 |

- P0-03、P0-04 之後，P0-05 到 P0-07、P0-08 到 P0-09、P0-10 三條線可以並行。
- 每個工作項目可以再拆成多個 PR；PR 說明引用工作項目編號和 D 編號。

