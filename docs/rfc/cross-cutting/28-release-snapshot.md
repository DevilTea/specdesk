# 28 Release 快照與 schema 升級

[← 索引](../README.md)

## 1. 需求〔共識：2026-11-19〕

產品 release 時，要能把當時的規格凍結起來，未來可以瀏覽任何一個過去版本當下的真相。

## 2. 做法：靜態快照〔共識：D60〕

凍結的東西本來就應該唯讀。與其要求 specdesk 永遠讀得懂所有舊格式，不如在 release 當下就把真相輸出成一個不再依賴 specdesk 的單檔。

- **指令**：對指定的 ref 輸出單檔、靜態、唯讀的 HTML，例如 `specdesk export snapshot --ref v1.2.0 --out spec-v1.2.0.html`（CLI 名稱見 D88）。
- **release 的識別**〔共識：D71〕：規格 repo 有自己的 release tag，由有權限的人在 Workbench 建立，可以標註對應的產品版本，例如「對應產品 v1.2.0」。tag 可以建在任何長期分支上，不限 `main`（D83）。產品的 release notes 引用規格的 tag；specdesk 不需要知道產品 repo。
  - 交接的來源指定 tag（D84）和 release 快照一起在第 6 階段做；在那之前交接只接受長期分支和變更集〔共識：D390〕。
- **保存**：由規格 repo 的 GitHub／GitLab CI pipeline 在 tag 建立時執行指令，再把產出存成 release asset、artifact 或 Pages。specdesk 不保存快照。
- **內容**：
  - 語意規格、View 的結構、Flow、字典、Design System 的版本資訊（tokens、DESIGN.md）、已歸檔的 Decision（D76；只包含 tag 所在 ref 裡的歸檔，見 [27](27-review.md) §4）；
  - 正式證據的截圖：由指令在輸出時當場渲染，以 data URI 嵌進 HTML（D61）；
  - 內嵌的唯讀瀏覽介面，可以導覽、搜尋；
  - 一份機器可讀的 JSON（對外 API 的格式），讓未來的工具可以比對兩個快照。
- **範圍**：可以用參數限制，例如只輸出某個 ~~Partition~~ 應用（2026-12-19 由 D475 修訂）、不含截圖，用來控制檔案大小。
- **不做**：不在快照裡嵌入 Design System 套件做即時渲染，只放截圖。這樣檔案比較小，也不必在靜態檔案裡處理 sandbox。
- **補救**：Workspace 記錄寫入它的 specdesk 版本。某次 release 忘了輸出時，用那個版本對舊 commit 補產出，例如 `npx specdesk@<當時版本> export snapshot --ref v1.1.0`。
- **存取控制**：快照包含完整的規格內容，誰能看由 CI 和平台的權限決定，例如 private Pages 或受保護的 artifact。
- **第一版不做**：向下相容的讀取、Workbench 的歷史模式、讀取工具的 `ref` 參數、release 之間的語意 diff（列入 [backlog](../backlog.md)）。

## 3. 正式證據〔共識：D61〕

正式證據維持衍生資料，不進 Git。需要凍結時，由快照指令當場渲染。

## 4. schema 升級〔共識：D62〕

- schema 升級時附上**單向的升級程式**（舊 → 新），不保留舊格式的讀取能力。
- 升級本身是一個變更集，要核准並 merge，適用任何分支，包括 release 分支（D21）。
- specdesk 只寫入目前格式的 Workspace；遇到舊格式的分支，先提示執行升級。
- **時機**〔共識：D112〕：升級機制在第一次公開發佈之前完成；在那之前 schemaVersion 維持 1，格式改變時，specdesk 自己的規格由 Agent 或一次性的腳本調整（D162，見 [26](26-packaging-migration.md) §2、§3）。
- **格式版本的來源**〔共識：D332〕：bedrock 的格式（例如決策表）各有版本號，由套件匯出；Workspace 只存 `schemaVersion`，每個 `schemaVersion` 對應哪一版 bedrock 格式寫在 specdesk 的 schema 政策；bedrock 的格式改變就是 `schemaVersion` 改變；物件本身不帶版本。
  - 2026-12-09 由 D366 修訂：D343 之後 Workspace 存 SpecDesk 自己的格式，`schemaVersion` 對應的是 SpecDesk 的結構化內文格式（決策表、公式、Predicate、例子表、Lifecycle 元素）；bedrock 的格式各自匯出版本號，是編譯器的目標，bedrock 的格式改了只改編譯器，不是 `schemaVersion` 改變〔共識：D366〕。
- 這和 uiux「沒有 migration、直接重置」不同：uiux 只有自己在 dogfood，specdesk 是給團隊用的產品，schema 升級時不能讓現有的 Workspace 失效。

## 5. 大小、API 和 CI 範本〔共識：D98〕

- **大小**：不設硬上限。輸出時顯示檔案大小，超過門檻時警告，門檻在實作時決定。要控制大小，用 §2 的範圍參數。
- **截圖格式**：預設 WebP，可以選 PNG。
- **API**：輸出指令也提供成 API，和 CLI 走同一段程式碼。Workbench 的 tag 頁面可以手動下載；快照在背景產生，下載後就丟掉，specdesk 不保存（符合 §2）；渲染很吃資源，同時產生的數量有上限。
- **CI 範本**：文件提供 GitHub Actions 和 GitLab CI 的範例設定：tag 建立時用官方映像（見 [25 部署](25-deployment.md)）執行輸出指令，再把產出存成 release asset。不要只存成 CI artifact：GitHub Actions 的 artifact 最多保留 90 天（私有 repo 可以設到 400 天），GitLab 的 job artifact 也會過期；GitHub 的 Release asset 沒有總量和保留期限的限制，單檔要小於 2 GiB（D119，見 [23](23-git-team-server.md) §8）。只提供範例，不做需要長期維護的 reusable action。
