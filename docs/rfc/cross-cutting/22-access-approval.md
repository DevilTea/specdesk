# 22 角色、編輯權、核准

[← 索引](../README.md)

## 1. 已確認

- **四個固定角色**〔#491 P2〕：`viewer`、`reviewer`、`editor`、`owner`。
  - Agent 最高只能是 `editor`。
  - Agent 永遠不能 resolve 或 dismiss 留言串，也不能接受 `ready`、記錄 Decision。
- **編輯權分工**〔共識，2026-11-18〕：第一版和 uiux 一樣，人只透過留言給回饋；規格的撰寫只由 Agent 透過 MCP 進行。widget 程式碼例外，由 Agent 直接修改 kit。
- **人核准 canonical 內容**〔共識：交接文件〕：Agent 可以分析、提案、協助修改，但不能擅自提升規格的權威性。

## 2. 核准的位置〔草案，待確認〕

- 不另外新增「規格狀態」欄位：spec-tool 刻意排除了 lifecycle，在新工具裡另外加狀態也會造成重複。
- **規格的「已核准」就是已經進入 Git 預設分支**。PR／MR 的審查本身就是核准流程，正好落在 GitHub／GitLab 的責任範圍。
- Workbench 內**只能由人執行**的動作：
  - 套用 Proposal；
  - 把 `stage` 改成 `formal`；
  - resolve 留言串；
  - commit 並開 PR（見 [23 Git](23-git-team-server.md)）。

## 3. Proposal（轉正提案）〔草案〕

- **內容**：
  - 依據；
  - 理由；
  - 有序的操作清單（每一項都是現有的領域操作）；
  - Agent 比對出的衝突；
  - 狀態（`draft | ready | applied | rejected`）；
  - 套用結果。
- **原子套用**：所有區塊共用同一套儲存引擎，所以一次寫入所有資源；任何一個資源的 revision 不符，就全部不寫。
- **適用範圍**：
  - 想法 → 語意規格；
  - 草圖 → 正式 UI；
  - 兩者同時進行。

## 4. 待討論

- 「已核准 = 進入預設分支」是否足夠？還是 Workbench 內也需要一個「已審查」的標記，讓 PR 開出來之前就能看出哪些內容已經被人看過？
