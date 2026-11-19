# 28 Release 快照與 schema 升級

[← 索引](../README.md)

## 1. 需求〔共識，2026-11-19〕

產品 release 時，要能把當時的規格凍結起來，未來可以瀏覽任何一個過去版本當下的真相。

## 2. 做法：靜態快照〔共識，2026-11-19，D60〕

凍結的東西本來就應該唯讀。與其要求 specdesk 永遠讀得懂所有舊格式，不如在 release 當下就把真相輸出成一個不再依賴 specdesk 的單檔。

- **指令**：對指定的 ref 輸出單檔、靜態、唯讀的 HTML，例如 `specdesk export snapshot --ref v1.2.0 --out spec-v1.2.0.html`（CLI 名稱見 open-questions E5）。
- **release 的識別**〔共識，2026-11-19，D71〕：規格 repo 有自己的 release tag，由有權限的人在 Workbench 建立，可以標註對應的產品版本，例如「對應產品 v1.2.0」。tag 可以建在任何長期分支上，不限 `main`（D83）。產品的 release notes 引用規格的 tag；specdesk 不需要知道產品 repo。
- **保存**：由規格 repo 的 GitHub／GitLab CI pipeline 在 tag 建立時執行指令，再把產出存成 release asset、artifact 或 Pages。specdesk 不保存快照。
- **內容**：
  - 語意規格、View 的結構、Flow、字典、Design System 的版本資訊（tokens、DESIGN.md）、已歸檔的 Decision（D76；只包含 tag 所在 ref 裡的歸檔，見 [27](27-review.md) §4）；
  - 正式證據的截圖：由指令在輸出時當場渲染，以 data URI 嵌進 HTML（D61）；
  - 內嵌的唯讀瀏覽介面，可以導覽、搜尋；
  - 一份機器可讀的 JSON（對外 API 的格式），讓未來的工具可以比對兩個快照。
- **範圍**：可以用參數限制，例如只輸出某個 Partition、不含截圖，用來控制檔案大小。
- **不做**：不在快照裡嵌入 Design System 套件做即時渲染，只放截圖。這樣檔案比較小，也不必在靜態檔案裡處理 sandbox。
- **補救**：Workspace 記錄寫入它的 specdesk 版本。某次 release 忘了輸出時，用那個版本對舊 commit 補產出，例如 `npx specdesk@<當時版本> export snapshot --ref v1.1.0`。
- **存取控制**：快照包含完整的規格內容，誰能看由 CI 和平台的權限決定，例如 private Pages 或受保護的 artifact。
- **第一版不做**：向下相容的讀取、Workbench 的歷史模式、讀取工具的 `ref` 參數、release 之間的語意 diff。

## 3. 正式證據〔共識，2026-11-19，D61〕

正式證據維持衍生資料，不進 Git。需要凍結時，由快照指令當場渲染。

## 4. schema 升級〔共識，2026-11-19，D62〕

- schema 升級時附上**單向的升級程式**（舊 → 新），不保留舊格式的讀取能力。
- 升級本身是一個變更集，要核准並 merge，適用任何分支，包括 release 分支（D21）。
- specdesk 只寫入目前格式的 Workspace；遇到舊格式的分支，先提示執行升級。
- 這和 uiux「沒有 migration、直接重置」不同：uiux 只有自己在 dogfood，specdesk 是給團隊用的產品，schema 升級時不能讓現有的 Workspace 失效。

## 5. 待討論

1. 快照的大小上限，以及截圖的壓縮方式（例如 WebP）。
2. 快照的輸出指令要不要也提供成 API，讓 Workbench 可以手動下載？
3. 快照輸出需要 Chromium 渲染證據。CI 可以直接使用官方容器映像（見 [25 部署](25-deployment.md)），要不要另外提供 CI 範本？
