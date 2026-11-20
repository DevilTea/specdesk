# 25 Container 部署

[← 索引](../README.md)

## 1. 已確認

- 這是團隊自架的 app service，要提供官方 Dockerfile 和 compose 範例〔共識，2026-11-18〕。
- **一個平台集中管理多個專案**〔共識，2026-11-20，D117〕：部署的是平台，不是某一個專案。compose 範例跟著平台部署，不放在任何一個規格 repo 裡（修訂 D70、D89 的 compose 部分）。平台設定全部用環境變數（D121），資料庫可以是 SQLite 或 PostgreSQL（D120），見 [29 平台、帳號與登入](29-platform-accounts.md)。
- 服務一律自己 clone repo，不掛載主機上的 repo〔共識，2026-11-19，D25，見 [23 Git](23-git-team-server.md)〕。
- bot 必須能 push 到目標分支，包括繞過分支保護〔共識，2026-11-19，D24〕。

## 2. 要點〔草案〕

- **映像內容**：
  - Node 24、`git`、`ssh`、Chromium 和 Playwright（正式證據和縮圖都要用）。
  - 建議用固定版本的 Playwright 官方映像當基底。
  - Design System 套件改成在 specdesk 之外產製、以單檔上傳（D30，見 [13 Design System](../domains/13-design-system.md)），映像裡不再需要 uiux kit build 用的套件管理工具。
- **掛載**：只有一個資料目錄，也就是 `SPECDESK_HOME`（D88）。裡面有每個專案的 clone 和變更集的 worktree，使用 SQLite 時也包括資料庫檔案（帳號、成員、職責、token、session、操作紀錄、進行中的留言、加密的 Git 認證，D72、D120）。要持久化；使用 SQLite 時也是機密。使用 PostgreSQL 時，要備份的狀態集中在資料庫，資料目錄大部分可以重建。〔2026-11-20 修訂，D117、D120〕用規格 repo 裡的 docker compose 啟動時，資料目錄可以是 repo 裡一個被 ignore 的資料夾（D70）；範本把它命名為 `.specdesk-data/`，避免和 Workspace 的 `.specdesk/` 撞名（D89）。
- **映像**〔共識，2026-11-20，D88〕：`ghcr.io/deviltea/specdesk`，部署和 CI 共用同一個映像。
- **備份**〔共識，2026-11-20，D87〕：還沒 merge 的變更集會自動備份到遠端，但資料庫（進行中的留言串、名冊、token、操作紀錄）不在裡面，部署文件要建議定期備份資料目錄。備份用的是 `specdesk/<id>` 分支時，說明怎麼讓規格 repo 的 CI 略過它們（例如 GitLab 的 `workflow: rules`、GitHub Actions 的 `branches-ignore`）。
- **Git 的擁有者檢查**：uiux 原本掛載主機的 repo，容器內的 `git` 會以「dubious ownership」拒絕執行。改成服務自己 clone 之後，repo 的擁有者就是容器內的使用者，這個問題應該不會再出現〔推論，未驗證〕。
- **網路**：
  - 容器內 listen `0.0.0.0`，依現有規則必須搭配 `--origin`。
  - 只提供 plain HTTP，TLS 由 reverse proxy 處理；compose 範例附上 proxy。
  - 容器要能連到 Git 遠端：SSH 通常是 22 port，HTTPS 是 443 port。
- **平台上的 Git 權限設定**（D24、D27），部署文件要寫明。公鑰可以註冊成 deploy key、掛在某人的帳號或專用機器帳號上（見 [23 Git](23-git-team-server.md) §7），以下是 deploy key 的做法；掛在帳號上時，就是讓那個帳號具有 push 到目標分支的權限：
  - **GitHub**：deploy key 開啟寫入權限，並加進 rulesets 的 bypass 名單（[GitHub Docs: About rulesets](https://docs.github.com/en/enterprise-cloud@latest/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets)）。
    - 傳統的 branch protection 能不能讓 deploy key 繞過，還沒查證。
    - 有社群討論提到，必要的 status check 可能仍會擋下直接 push（[community #43460](https://redirect.github.com/orgs/community/discussions/43460)），也還沒查證。
  - **GitLab**：13.9 之後，有寫入權限的 deploy key 可以加進受保護分支的「Allowed to push」名單（[GitLab Docs: Protected branches](https://docs.gitlab.com/ee/user/project/repository/branches/protected/)）。
    - deploy key 屬於建立它的使用者，建立者被封鎖或移除時就失效（[GitLab Docs: Deploy keys](https://docs.gitlab.com/user/project/deploy_keys/)）。
    - 建立者自己對分支的權限會不會影響 key 能不能 push，不同版本的文件說法不一致，還沒查證（[issue #30769](https://gitlab.com/gitlab-org/gitlab/-/issues/30769)）。
- **CI 用途**：release 快照的輸出指令需要 Chromium 渲染證據，CI 可以直接使用同一個映像（D60，見 [28](28-release-snapshot.md)）。
- **健康檢查**：`/api/health`。

## 3. 待討論

- ~~要不要提供不含 Playwright 的精簡映像~~：第一版只提供完整映像（D96）。只有 UI 模組需要 Chromium（正式證據、縮圖、G1 的範例渲染檢查、快照截圖），精簡映像省下的只是拉取時間，又要多維護一份映像、處理精簡映像啟用 UI 模組的情況。列入 [backlog](../backlog.md)。
