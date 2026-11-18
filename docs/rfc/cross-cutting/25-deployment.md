# 25 Container 部署

[← 索引](../README.md)

## 1. 已確認〔共識，2026-11-18〕

這是團隊自架的 app service，要提供官方 Dockerfile 和 compose 範例。

## 2. 要點〔草案〕

- **映像內容**：
  - Node 24、`git`、Chromium 和 Playwright（正式證據和縮圖都要用）。
  - 建議用固定版本的 Playwright 官方映像當基底。
  - Kit build 需要套件管理工具，在映像內啟用 corepack。
- **掛載**：
  - Workspace 所在的 Git repo；
  - `UIUX_HOME`（成員、Token、session、Git 憑證），要持久化，而且是機密。
- **Git 的擁有者檢查**：掛載進來的 repo 擁有者是主機的使用者，容器內的 `git` 會以「dubious ownership」拒絕執行，P1 的 Git 必要性檢查就會擋下啟動。
  - 解法一：用 `--user` 對齊 uid（建議）。
  - 解法二：在映像裡設定 `safe.directory`。
- **網路**：
  - 容器內 listen `0.0.0.0`，依現有規則必須搭配 `--origin`。
  - 只提供 plain HTTP，TLS 由 reverse proxy 處理；compose 範例附上 proxy。
- **健康檢查**：`/api/health`。

## 3. 待討論

- 要不要提供一個不含 Playwright 的精簡映像，給只需要撰寫、不擷取證據的情境？
