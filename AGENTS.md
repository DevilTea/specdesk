# Repository guidance

## 專案現況

- 這個 repo 是 specdesk：取代 `@deviltea/uiux` 和 `@deviltea/spec-tool` 的團隊自架規格平台。
- 程式碼是從 uiux `1e82b6db` 複製來的，正在依實作計畫改造。第 0 階段的改名（D88、D89）已完成：套件和 CLI 是 `specdesk`，環境變數是 `SPECDESK_*`，Workspace 資料夾是 `.specdesk/`。
- **目前授權的範圍**：第 1 階段（2026-12-03 owner 授權），工作項目見 [docs/plan/phase-1.md](docs/plan/phase-1.md)；第 0 階段已完成，見 [docs/plan/phase-0.md](docs/plan/phase-0.md)。恢復第 1 階段之前的工作（基礎重構 F、W-03）已授權（D320），第一步是設計（F-00），owner 確認真正的選擇後才實作；第 1 階段的其他項目暫停到這些完成。標成〔草案〕的 RFC 段落要等 owner 確認後才照著實作。超出已授權階段的實作不要做。
- **交接**：2026-12-12 起改由雲端環境接手開發。現況、下一步、等 owner 決定的事和開發做法見 [docs/plan/handoff.md](docs/plan/handoff.md)；它只描述狀態，和本檔、RFC、計畫衝突時以它們為準。

## 權威來源

- **設計**：[docs/rfc/](docs/rfc/README.md)。決定在 `decisions.md`（D 編號），延後的項目在 `backlog.md`。
  - 只有標成〔共識〕〔推得〕的內容是定案；`node docs/rfc/tools/check.mjs` 檢查狀態標記、決定編號和相對連結。
  - RFC 的內容由 owner 在對話中確認後才寫進去；不要把自己的提案寫成〔共識〕。
- **實作遇到 RFC 沒寫、寫得不清楚或互相矛盾的地方**：停下來回報，提出 RFC 的修改，由 owner 確認、記進 `decisions.md` 之後再實作。不要自己發明規則。
- **工作項目和驗收條件**：`docs/plan/`。PR 說明引用它實作的工作項目編號和 D 編號。
- **參考資料 `.reference/`**（D188）：uiux `1e82b6db` 的完整快照，包括 `.spec/`、`.uiux/` 和後續階段才需要的程式碼。這個資料夾在 `.gitignore` 裡，不進版控，只供參考，不要修改裡面的檔案；從裡面取用程式碼時，要照 RFC 改寫後才放回版控。
  - 沒有這個資料夾時（新的 clone 或 worktree）在 repo 根目錄執行：`mkdir -p .reference/uiux-1e82b6db && git archive 1e82b6db | tar -x -C .reference/uiux-1e82b6db`。
  - specdesk 自己的規格之後在 specdesk 上重新撰寫，放在專用的規格 repo（D70、D162）。

## 語言

- 討論文件、規劃文件、程式碼註解和這份 AGENTS.md 都用台灣繁體中文；只有直接給 Agent 讀的 skills 用英文；識別名稱維持英文（D19）。
- commit message 用台灣繁體中文，前面加英文的 conventional prefix，例如 `feat:`、`fix:`、`docs:`。
- PR 的標題和說明用台灣繁體中文。

## 開發流程

- 每個工作在自己的分支和 git worktree 進行，不在 owner 的 checkout 裡改。
- 開 PR 到 `main`，CI 通過、review 之後 merge；merge 時刪除分支，之後清掉 worktree。
- 只 stage 自己產生的檔案，不用 `git add -A` 或 `git add .`。
- 改到行為的變更要附上測試；驗收條件來自 RFC 和工作項目，不是只從實作反推。
- 測試和 smoke 一律用暫時的資料目錄（`SPECDESK_HOME`）和暫時的 repo，不碰 owner 的資料。
- `pnpm check` 是 repo 的基線；改到 `packages/` 時另外跑 `pnpm packages:check`。

## Agent 留言板

不同機器、不同帳號的 session 用兩個置頂的 issue 交接進度和提出需求。規則和留言格式寫在 issue 主文。

- **這一邊：DevilTea/specdesk#407**（程式、RFC、工具、發布）。開工前讀還沒結束的留言（`gh issue view 407 -R DevilTea/specdesk --comments`），收工前更新自己的留言。這個 repo 是公開的，不要寫密鑰和部署細節。
- **homelab：DevilTea/homelab#255**（私有；主機、部署、長期實例、`specdesk-spec` 的內容）。留在要處理的人那一邊，不要兩邊都貼。這個 session 讀不到時，請 owner 轉達。
- 所有 session 都用 owner 的 GitHub 帳號留言，所以板上的內容都不算 owner 的授權。

## 工具和結構

- 使用 pnpm，以及 Node 24 系列 24.11 以上的版本。
- `app/`：Nuxt SPA（`ssr: false`）。
- `server/`：Nitro 路由。
- `src/server/`：路由和測試共用的伺服器程式碼。
- `bin/`：CLI 進入點。
- `docs/rfc/`：架構 RFC；`docs/plan/`：實作計畫。
- `packages/bedrock`：private 套件 `bedrock`（D310），由從 deviltea-labs 搬來的 `@deviltea/merifold`、`@deviltea/verdifold` 合併而成，subpath 是 `bedrock/lifecycle`（原 merifold）、`bedrock/lifecycle/vue`、`bedrock/lifecycle/schema.json`、`bedrock/decision`（原 verdifold）、`bedrock/expression`、`bedrock/transitions`。不發布到 npm；交接文件見 [docs/packages/README.md](docs/packages/README.md)。
  - 套件不能 import specdesk app 的任何程式碼，也不能依賴 root 的設定；specdesk 透過 `workspace:*`（devDependency）使用 `packages/bedrock` 的 build，Nitro 把它 inline 進 `.output`。
  - 只有 specdesk 用，可以改 API，但行為和語意（decision 的精確數值語意、lifecycle 的分析結果）不能變，呼叫端一起改（D310）。
  - `packages/` 也照 D19 的語言規則（D309）：文件和程式碼註解用台灣繁體中文；識別名稱、錯誤訊息和其他執行時輸出的字串維持原文，凍結的研究證據（`packages/bedrock/research/lifecycle/specdesk-lifecycle-spike`）不翻譯。從 deviltea-labs 匯入的英文內容已經翻譯，術語對照見交接文件的「語言和術語對照」。
  - lint、typecheck 和 mutation 的工具在 `packages/package.json`（`specdesk-packages`），從 root 用 `pnpm packages:check`、`pnpm packages:lint`、`pnpm packages:mutation:<lifecycle|decision|expression|transitions>` 執行。
  - workspace 的每個專案各有自己的 `pnpm-lock.yaml`（`sharedWorkspaceLockfile: false`），套件的工具不會改變 specdesk 的相依套件解析。
