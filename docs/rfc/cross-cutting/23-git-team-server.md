# 23 Git、團隊伺服器、commit 與 PR

[← 索引](../README.md)

## 1. 已確認

- **Git 是必要條件**，不自建版本歷史〔#491 P1，已實作在 uiux 1e82b6db〕。
- **「Changes since Git base」檢視**：預設比較 `HEAD`，可以切換成和預設分支的 merge base 比較〔已實作〕。
- **團隊伺服器採用 (a)**〔共識，2026-11-18〕：伺服器在工作分支上累積變更，由 Workbench 執行「commit 並開 PR」。

## 2. 細節〔草案〕

1. **工作分支**：伺服器的 working tree 一直在一個工作分支上（例如 `workbench/<序號>`），從預設分支開出來。Agent 和成員的寫入都落在這裡，並行寫入由各資源的 revision CAS 處理。
2. **尚未發布的變更**：就是 P1 檢視切到 merge base 模式的結果。
3. **commit 並開 PR**：
   - 由 `editor` 以上的**人類**成員執行，可以選擇要包含的資源、填寫 commit message。
   - Git author 用伺服器的身分，加上 `Co-authored-by` 標註執行的成員。
   - 步驟是 commit → push → 透過 provider adapter 開 PR／MR。
   - 第 4 階段之前，這個動作只做 commit 和 push。
4. **merge 之後**：偵測到 PR 已經 merge，就從新的預設分支開下一個工作分支。有衝突時擋下寫入並列出衝突檔案，由人在 Git 上解決。
5. **憑證**：push 和開 PR 用的 deploy key 或平台 token 放在 `UIUX_HOME`，不進 repo，也不寫進 log。
6. **單人使用**：在自己的 clone 跑時，工作分支就是你自己的分支；也可以完全不用這個動作，直接自己操作 Git。

## 3. GitHub／GitLab 整合〔草案〕

- `prepare_work_items` 只產生 Issue 草稿，內容是：目標、規格 ID、`contextId`、`gitCommit`、驗收摘要。不複製完整規格。
- 建立 Issue：由人在 Workbench 確認後執行；或由 Developer Agent 用官方的 GitHub MCP、GitLab MCP 建立。
- 進度：選擇性地透過平台 API 唯讀查詢，不寫入 canonical 檔案。

## 4. 待討論

- 一台伺服器同時有多個工作分支（例如每個主題一個分支）的需求，第一版要不要支援？我建議第一版只支援一個。
