# 25 Container 部署

[← 索引](../README.md)

## 1. 已確認〔共識：見各條〕

- 這是團隊自架的 app service，要提供官方 Dockerfile 和 compose 範例〔共識：2026-11-18〕。
- **一個平台集中管理多個專案**〔共識：D117〕：部署的是平台，不是某一個專案。compose 範例跟著平台部署，不放在任何一個規格 repo 裡（修訂 D70、D89 的 compose 部分）。平台設定全部用環境變數（D121），資料庫可以是 SQLite 或 PostgreSQL（D120），見 [29 平台、帳號與登入](29-platform-accounts.md)。
- 服務一律自己 clone repo，不掛載主機上的 repo〔共識：D25〕（見 [23 Git](23-git-team-server.md)）。
- bot 必須能 push 到目標分支，包括繞過分支保護〔共識：D24〕。
- 部署文件建議長期分支只開放 bot push；有人直接 push 改到 Workspace 的 commit，分支合併時要另外核准〔共識：D180，見 [23](23-git-team-server.md) §5.1〕。

## 2. 要點〔共識：D135〕

- **映像內容**：
  - Node 24、`git`、`ssh`、Chromium 和 Playwright（正式證據和縮圖都要用）。
  - 建議用固定版本的 Playwright 官方映像當基底。
  - Design System 套件改成在 specdesk 之外產製、以單檔上傳（D30，見 [13 Design System](../domains/13-design-system.md)），映像裡不再需要 uiux kit build 用的套件管理工具。
- **掛載**：只有一個資料目錄，也就是 `SPECDESK_HOME`（D88）。裡面有每個專案的 clone 和變更集的 worktree，使用 SQLite 時也包括資料庫檔案（帳號、成員、職責、token、session、操作紀錄、進行中的留言、加密的 Git 認證，D72、D120）。要持久化；使用 SQLite 時也是機密。使用 PostgreSQL 時，要備份的狀態集中在資料庫，資料目錄大部分可以重建。〔共識：D117、D120 修訂〕compose 範例跟著平台部署（D117），範本把資料目錄命名為 `.specdesk-data/`（D89）。
- **單一實例**〔共識：D191〕：同一個資料目錄同時只能有一個實例，服務啟動時會拒絕第二個；共用同一個資料庫的實例也一樣（D194）。更新時先停掉舊的容器再啟動新的（例如 Kubernetes 的 `Recreate`），不使用新舊重疊的 rolling update；部署文件和 compose 範例要寫明。
- **停止**〔共識：D544〕：停止的寬限時間至少要 30 秒（compose 範例的 `stop_grace_period`）。服務收到停止訊號就中斷正在算的檢查、建索引和驗證，還沒記下 commit 的 merge 停下來；等連線和收尾各最多 12 秒，專案的工作等 4 秒還沒結束就停掉它的 git，然後釋放資料庫租約和資料目錄。push 到一半的 merge 下次啟動照遠端確定（[23](23-git-team-server.md) §5）。被強制結束的 git 在 clone 裡留下的鎖檔，下次啟動時刪掉。
  - 被中斷的讀取回可以重試的 503，代碼是 `project.runtime_closed`；寫入可能已經存好，所以不說可以照樣再送一次。
- **壓縮**〔共識：D597〕：靜態檔在建置時先壓好。`GET /api/projects/…` 的 JSON 由 specdesk 依用戶端支援的格式壓縮，預設開啟；前面的 proxy 會壓縮時可以用環境變數 `SPECDESK_COMPRESS_RESPONSES` 關掉。登入、新 token 這類可能帶密鑰的回應和 MCP 的回應不壓縮。
- **映像**〔共識：D88〕：`ghcr.io/deviltea/specdesk`，部署和 CI 共用同一個映像。
- **備份**〔共識：D87；D134 修訂〕：還沒 merge 的變更集會自動備份到遠端，但資料庫（帳號、成員、職責、token、加密的 Git 認證、進行中的留言串、操作紀錄）不在裡面。部署文件要建議定期備份：使用 SQLite 時備份資料目錄，使用 PostgreSQL 時備份資料庫；`SPECDESK_SECRET_KEY` 要另外保管，遺失時資料庫裡的 Git 認證就解不開（D120、D121）。備份用的是 `specdesk/<id>` 分支時，說明怎麼讓規格 repo 的 CI 略過它們（例如 GitLab 的 `workflow: rules`、GitHub Actions 的 `branches-ignore`）。
- **Git 的擁有者檢查**〔推得：D25、D215；P0-19 的 CI 驗證〕：服務自己 clone，clone 和 worktree 的擁有者是容器內的服務使用者，git 的檢查會通過；資料目錄本身要屬於服務使用者。映像固定用 UID/GID 10001 執行。從主機掛載進來、擁有者不同的本機 repo 當遠端時，git 一樣會拒絕，G0 不會通過；本機遠端本來就只給試用和測試（見 [23](23-git-team-server.md) §2）。
  - **擁有者不符時**〔共識：D215〕：服務不設定 safe.directory，不放寬 git 的檢查。啟動時檢查資料目錄和每個 clone 的擁有者是目前執行的使用者，不是就拒絕啟動，並附上修正擁有者的指引；執行中 git 回應 dubious ownership 時當成本機設定錯誤，只記錄並標出，絕不刪掉重新 clone。部署文件要求不要換執行的 UID，還原備份時保留擁有者。
    - 同一個精神也適用於：執行中 worktree 的擁有者不符，以及 git 因本機檔案權限失敗（例如 Permission denied）。這些都是本機設定錯誤，只記錄並標出，不搬開、不刪掉重新 clone。啟動檢查涵蓋資料目錄、`projects/` 和各專案目錄、clone 和 worktree 的目錄，以及 git 的中繼資料檔（`HEAD`、`config`）；不逐一檢查每個物件檔〔推得：D215〕。
- **網路**：
  - 容器內 listen `0.0.0.0`，必須用環境變數設定對外網址和允許的 origin（D121、D134）。
  - 只提供 plain HTTP，TLS 由 reverse proxy 處理；compose 範例附上 proxy。
  - 容器要能連到 Git 遠端：SSH 通常是 22 port，HTTPS 是 443 port。
  - proxy 和自訂 CA〔背景：2026-12-02，#21 實測〕：`HTTPS_PROXY`、`NO_PROXY` 對 G0 和定期 fetch 都有作用。Git over HTTPS 要信任私有 CA 時用 `GIT_SSL_CAINFO`（實測有效）；`SSL_CERT_FILE` 會不會被 git 採用取決於 git 的 TLS 後端，macOS 的 Homebrew git 2.51 上沒有作用，Linux 還沒驗證（#64）。
- **平台上的 Git 權限設定**（D24、D27、D119），部署文件要寫明。各平台的機制比較、建議的設定和還要實測的項目，見 [23 Git](23-git-team-server.md) §7.1（2026-11-21 改成引用，原本這裡的 GitLab 說明和查證結果不一致，D134）。
  - 有社群討論提到，GitHub 必要的 status check 可能仍會擋下直接 push（[community #43460](https://redirect.github.com/orgs/community/discussions/43460)），未查證，和 23 §7.1 的實測項目一起確認。
- **CI 用途**：release 快照的輸出指令需要 Chromium 渲染證據，CI 可以直接使用同一個映像（D60，見 [28](28-release-snapshot.md)）。
- **健康檢查**：`/api/health`。

## 3. 問題紀錄

- ~~要不要提供不含 Playwright 的精簡映像~~：第一版只提供完整映像（D96）。只有 UI 模組需要 Chromium（正式證據、縮圖、G1 的範例渲染檢查、快照截圖），精簡映像省下的只是拉取時間，又要多維護一份映像、處理精簡映像啟用 UI 模組的情況。列入 [backlog](../backlog.md)。
