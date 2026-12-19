# 第 2 階段：UI 模組（草稿）

[← RFC 索引](../rfc/README.md)

- 狀態：**草稿，owner 還沒確認**。2026-12-17 owner 決定「先試寫規格，第 2 階段只做設計」：這份計畫只授權設計，不授權實作；工作項目表是設計的範圍和拆法，開工要另外確認。
- 範圍：[26](../rfc/cross-cutting/26-packaging-migration.md) §2 第 2 階段那一列：Design System（套件格式、上傳、隔離、widget catalog、DESIGN.md、版本切換；D30、D101、D103）、~~Partition~~ 應用和渲染情境（D51、D52；2026-12-19 由 D475 修訂：Partition 改成 UI 模組的應用，D475 (2)）、i18n 模組（D53、D102）、View Spec、Variant 樹、根 widget、導覽事件（D104–D108）、Flow、證據、G1（D81）和需求覆蓋、拿掉 `feature` 標籤（D158）、證據過期和擷取（D159、D170）、翻譯缺漏（D160）、切換 Design System 版本的影響（D161、D172）；加上 D407 第 (1) 點（多個 ~~Partition~~ 應用時的「不需要 UI」，實作在第 2 階段；2026-12-19 由 D475 (5) 修訂）。2026-12-19 另外加上 D475 (4) 以應用為範圍取用規格材料、覆蓋和 Impact。2026-12-17 另外加上兩個語意規格的設計題（D451 第 (1)、(3) 點，見下面「語意規格的設計題」），只做設計。
- 不在範圍：草圖、草圖板和轉正是第 3 階段（26 §2）。這一階段的格式決定仍要讓草圖能就地轉正（D407 (2)）。
- 每個工作項目的依據以 RFC 為準；設計時發現 RFC 沒寫或互相矛盾的地方，列成要 owner 決定的問題，不自己發明規則。

## 結束條件

26 §2 原本寫「uiux 的功能都有了，開始撰寫 specdesk 自己的 UI 規格（§3）」。2026-12-17 owner 選照第 1 階段 D335 的讀法，改成「涵蓋 uiux 的使用情境」（D447）。拆開來是：

1. **涵蓋 uiux 的使用情境**：uiux 的每個案例都有對應的處理（保留、改寫或不搬），RFC 和 uiux 衝突時以 RFC 為準。uiux `1e82b6db` 的 `tests/` 有 260 個測試檔，對照表放在測試旁邊。
2. **specdesk 可以撰寫自己的 UI 規格**：用 specdesk 自己的 Workbench 當題材，在暫時的 Workspace 跑一次演練（上傳 Design System、指定給 ~~Partition~~ 應用（2026-12-19 由 D475 修訂）、寫一個 View 和它的 Variant、一條 Flow、擷取證據、Review、merge），細節在開工前和 owner 一起定。
3. SQLite 和 PostgreSQL 兩邊都要跑，`pnpm check` 通過；證據擷取的測試在有 Chromium 的環境跑（D96）。

## 開工前要定的事

| 題目 | 依據 | 狀態 |
| --- | --- | --- |
| Q1：View 的格式、撰寫操作和 Widget ID（D407 (2) 的三個傾向一起定） | D334、D407；查證見 [widget-core 的查證](../rfc/research/p2-widget-core-check.md) | 已定（D445，2026-12-17 照傾向定案） |
| Q2：結束條件照 D335 的讀法 | 26 §2、D335 | 已定（D447，2026-12-17 照 D335 的讀法） |
| M1：widget-core 和 Vue 由 specdesk 提供還是套件自己打包 | D116；草稿見 [manifest 草稿](../rfc/research/p2-ds-manifest.md) §7 | 已定（D446，2026-12-17 選 specdesk 提供） |
| manifest schema 的其他部分 | D116；[manifest](../rfc/research/p2-ds-manifest.md) | 已定（D448，2026-12-17 整份照草稿） |
| 各區塊的 Workbench 畫面 | D116（各區塊做 UI 時決定） | 開工後各項目自己定 |
| 大小上限的數值 | D116（實作時決定） | 實作時 |

一次問一題，照 Q1、M1、Q2 的順序：Q1 決定 View 的格式，manifest 的 `widgetRefFields` 和範例的寫法跟著它。

### Q1 的背景

- widget-core 0.4.1 不必改就能放內部 ID 加名稱：節點的 `id` 放內部 ID，名稱放 `meta`（查證 §2.2）。
- 伺服器不能執行套件程式碼，正式 View 的寫入驗證和套用修改本來就要 specdesk 自己做（查證 §2.3），所以以 ID 定位的操作不會多出一層。
- specdesk 已經有同樣的先例：Lifecycle 的元素帶內部 ID 和可以改的 `key`，MCP 可以寫 `key`，寫入時換成 ID，改名只改 `key`，引用方不動（D323、D342）。Widget 照這個做法，名稱就叫 `key`，Agent 的寫法和 Lifecycle 一致。
- 這是推論，沒有實驗：Agent 用 SourcePatch 和以 ID 定位的操作哪一種比較少出錯，這次只做了紙上的對照（查證 §4）。

## 和試寫規格的關係

試寫規格（2026-12-17 起，在 homelab 的 specdesk 上）會產生這些資訊，第 2 階段的設計會用到：

- **批次寫入的寫法好不好用**：以 ID 定位的 View 操作的欄位和暫時代號，打算沿用語意節點批次寫入的慣例（24 §1 的 `tmp:` 代號、D342 的 `key`）。試寫時 Agent 寫語意節點遇到的問題，會直接影響 View 操作的細節。所以 Q1 只定原則（以 ID 定位、內部 ID 加 `key`），操作的名稱和欄位等試寫有結果再定。
- **D407 (1) 的 ~~Partition~~ 應用分配**：specdesk 自己的規格有沒有多個 ~~Partition~~ 應用、Feature 宣告需要 UI 的 ~~Partition~~ 應用好不好寫，試寫之後才看得到（2026-12-19 由 D475 (5) 修訂：Partition 改成應用）。設計先照 D407 (1)，不等。
- **D270、D283 的統計**：dogfood 之後要重新評估資源模型。如果語意模型因此改變，需求覆蓋（`realizes`）的計算跟著改；目前沒有跡象，設計不等。

不依賴試寫的：manifest（M1 和其他欄位）、隔離（D101，已定案）、證據的擷取方式。

## 起點

以 main `590254d`（2026-12-17）為準：

| 區域 | 現況 |
| --- | --- |
| Workspace 設定 | 已有 `modules`（`ui`、`i18n`、`api`、`test`）和 `partitions`（內部 ID 對名稱，初始化時建立 `default`）（`src/platform/workspace/settings.ts`）；Partition 還沒有 Design System、字典和渲染情境的欄位（2026-12-19：D475 拿掉 `partitions` 和 `default`，排在第 1 階段「之後的工作」，見 [phase-1](phase-1.md)；應用由 P2-01 做） |
| 權限 | 內容分類已有 `ui` 等（`src/platform/projects/permissions.ts`） |
| 語意規格 | Rule 有 `uiNotNeeded`（D84）；D407 (1) 的 Feature 層級宣告還沒做 |
| UI 模組 | 沒有任何程式：沒有 Design System、View、Flow、證據、字典 |
| 環境 | 雲端開發環境下載不到 Chromium；homelab 的 devbox 有 Playwright 的 Chromium |

## 工作項目（草稿）

只列設計的拆法，開工前再細分和確認。

| 編號 | 工作 | 依據 | 驗收（草稿） | 依賴 |
| --- | --- | --- | --- | --- |
| P2-01 | ~~Partition 的 Design System、字典和渲染情境欄位~~ 應用（2026-12-19 由 D475 (2)、(7) 修訂，取代 Partition 的欄位）：UI 模組的具名資源，名稱不重複，帶 Design System、字典和渲染情境 | D51、D52、D170、D475、13 §3.4、14 §2 | ~~Partition 可以指定 Design System 和字典，選出 viewport、主題、Locale 集合~~ 應用可以指定一個 Design System、用多份字典，選出 viewport、主題、Locale 集合；每個 View 屬於一個應用；名稱照 D213、D238 不重複。應用存在哪裡、用哪個工具寫、權限分類，設計時定（14 §2） | 第 1 階段「之後的工作」的「拿掉核心的 Partition」 |
| P2-02 | Design System 資源和套件上傳：tarball 安全解開、manifest 驗證、`design-systems/sha256/<hash>`、MCP 和 Workbench 上傳 | D30、D41、D42、D52、D101；manifest 草稿 §6 | 不合法的套件列出驗證報告；合法的存進變更集並隨 merge 生效 | M1、manifest 確認 |
| P2-03 | 預覽隔離：sandbox iframe、CSP、短期預覽憑證、訊息通道 | D101、13 §5 | 套件程式碼讀不到 Workbench 的 cookie 和 API；有測試證明 | P2-02 |
| P2-04 | 根 widget 和 iframe 的執行環境：組 System、渲染情境、i18n 接口、關閉動畫 | D102、D107、13 §4；manifest 草稿 §4 | 範例和 View 都在同一份沙盒文件裡渲染 | P2-03、M1 |
| P2-05 | 瀏覽 Design System：catalog、tokens、主題、DESIGN.md、範例 | D30、D34、D40 | 範例全部能渲染（G1 的自我檢查） | P2-04 |
| P2-06 | i18n 模組：字典、key、Locale、檢查和翻譯缺漏；2026-12-18 併進 D470 的變數（15 §2.2）；2026-12-19 併進 D475 (3)：一個應用使用多份字典，key 不能重複，Locale 集合怎麼由多份字典組成在這一項設計 | 15 章、D53、D102、D160、D470、D475 | 15 §4 的檢查都有測試（包括同一個應用的兩份字典有同一個 key 是 B 級）；15 §2.2 的變數檢查都有測試，級別照 21 §4（B 級的資料不一致、C 級的已知矛盾） | P2-01 |
| P2-07 | View：格式、Widget ID、撰寫操作、View Spec 的欄位、拿掉 `feature` 標籤 | 14 §2、D104、D158、Q1 | 以 ID 定位的操作整批原子套用，帶 `expectedRevision`；改名不動引用 | Q1、P2-01（2026-12-19：View 屬於應用，D475）、P2-02 |
| P2-08 | Variant 樹和導覽事件；2026-12-18 併進 D469 的 Variant `represents` 和 View 動作的 `operation`（14 §2.3） | D105、D108、D469 | Variant 只存差異，狀態寫入時照 catalog 的 `state` 驗證；導覽只能引用 catalog 宣告的事件；`represents` 照 D108 合併，子節點取代父節點同一個目標的項目；範例資料不符合 `represents` 報已知矛盾（14 §2.3 檢查 1），都有測試 | P2-07 |
| P2-09 | Flow；2026-12-18 併進 D469 的轉場 `operation`、依結果分流 `next` 和 Flow 照 Lifecycle 重放（14 §2.3） | 14 章、D105、D108、D469 | 轉場以 `(widget 內部 ID, event)` 觸發，步驟指向 View 或 Variant；轉場可以依結果分流 `next`，Flow 照 Lifecycle 重放走不通報已知矛盾（14 §2.3 檢查 2），都有測試 | P2-08 |
| P2-10 | G1、需求覆蓋和 D407 (1) 的 ~~Partition~~ 應用分配（2026-12-19 由 D475 (5) 修訂）；2026-12-18 併進 D469 的「結果、狀態都有畫面」的覆蓋缺口（E 級，預設不擋）；覆蓋缺口的 Workspace 設定由第 1 階段「建模擴充」第 0 步（D472）做好，這一項只負責把 UI 的缺口接上那份設定 | D81、D84、D407 (1)、01 章、D469、D472、D475 | 正式 View 只用所屬 ~~Partition~~ 應用的 widget；每個被分配到的 ~~Partition~~ 應用都要有 View 實現才算覆蓋；14 §2.3 檢查 3 的兩種缺口都有測試：預設只報告，Workspace 設定改成擋時擋 G2 | P2-07、第 1 階段「建模擴充」第 0 步 |
| P2-11 | 證據：擷取、必須擷取的組合、過期判斷 | 14 §4、D96、D159、D170 | 在有 Chromium 的環境擷取；輸入改變時列出過期的原因 | P2-04、P2-08 |
| P2-12 | 切換 Design System 版本的影響 | D161、D172、13 §6 | 切換時開 `ui` 和 `config` 影響確認串，manifest 差異列成提示（2026-12-19：`config` 那一串原本給 Partition，D475 之後給應用，分類照舊是 `config`，見 13 §6） | P2-02、P2-10 |
| P2-13 | Review 錨點、交接的 UI 欄位、MCP 工具和 skills（含產製套件的 skill）；2026-12-19 加上以應用為範圍取用規格材料（D475 (4)，18 §2 第 0 步） | 27 §3、18 章、24 章、D30、D475 | widget 和 Variant 可以當留言錨點；交接帶 `widgets[].implementationReferences`；以應用為範圍的取用材料、覆蓋和 Impact（D475 (4)）都有測試 | P2-07–P2-11 |
| P2-14 | 結束條件的驗收 | 本文「結束條件」 | 對照表和演練通過 | 全部 |

- 2026-12-18（D473）：D469（畫面和模型對齊）併進 P2-08、P2-09、P2-10，D470（i18n 的變數）併進 P2-06。API operation 宣告它實現的語意操作、把結果對到 response（D463 第 (5) 點）跟著第 4 階段的 API 模組實作，不在這一階段。這些項目依賴第 1 階段「之後的工作」裡的操作（D463）先做好。

## 語意規格的設計題（D451）

- 2026-12-18 由 D473 修訂：P2-15、P2-16 移出第 2 階段，改照 D463（操作）、D464（例子表的結果和 after）實作，排進 [phase-1](phase-1.md)「之後的工作」的「建模擴充」；下表兩列劃掉，保留作紀錄〔共識：D473〕。

試寫 token 這一塊（[試寫紀錄](trywrite-record.md) §3）找到兩個現有寫法表達不了的地方，owner 2026-12-17 決定排進第 2 階段，**只做設計，不寫程式**（同一天 D455 把 Issue #251 的結構化後置條件和「合併遇到衝突」的例子併進 P2-15，仍然只做設計）；設計完由 owner 確認，要不要實作、排在哪裡另外決定。這兩題和 UI 模組無關，不在結束條件裡，也不依賴上面的工作項目。

| 編號 | 設計題 | 依據 | 設計的起點 |
| --- | --- | --- | --- |
| ~~P2-15~~ | ~~事件宣告會改哪些名詞（D406 第 (4) 點）和結構化的後置條件（D455 第 (3) 點）~~ | ~~D406、D451 (1)、D455 (2)、(3)、D232、D307、D239；backlog §11~~ | ~~宣告寫在錨在那個事件上的 Rule，Lifecycle 的撰寫格式不改；事件沒有列出的名詞維持不變。結構化的後置條件納入設計（D455 修訂 D451 (1)）：模型從 before 和事件算出 actual，和作者照規格寫的 expected 在 Scenario 裡比對，結果接回覆蓋；只寫得出 expected 時明示「已表達、模型不可驗」；例子列裡手填的 after 不能當 actual。要定的：宣告的形狀和放在哪一種錨點、怎麼和 W-05 的「值在整條路徑上不變」的假設接起來（D405）、例子表和衍生路徑怎麼用它；後置條件的格式（D406 (2) 的方向：Rule 的結構化內文，前後兩組值重用 `followUp`，D361；方向，還沒定）；和 frame condition 的界線：列為可能改變、但沒有給結果的值，不能沿用舊值當 actual，「沒有列出就不變」只在符合那個事件宣告的語意時適用，沒有建模的副作用不算已證明不變（D455 (2)）。驗證用試寫的三個例子：「調整」改「權限有沒有選定」，D239 的政策切換前後，「合併遇到衝突」（回傳 `conflict`、已存的內容不變、草稿保留，D455 (2)）。驗收：合併遇到衝突的三項要求可以各自表達，指得出各自的 expected 和 actual 從哪裡來；模型回傳 `conflict` 卻清掉草稿時，結果碼通過、草稿不符；拿掉草稿 actual 的求值規則之後只剩「已表達、模型不可驗」，不拿手填的 after 當 actual；一次成功的操作改了合法的欄位，不會誤報~~ |
| ~~P2-16~~ | ~~「建立」的錨點：建立之前的規則（誰可以建立、什麼情況不能建立）~~ | ~~D451 (3)、D406 (3)、11 §7.3~~ | ~~種類和事件的前置條件相同：資料的條件（`condition`）和呼叫者的權限（`permission`）。和 P2-15 一起設計。驗證用試寫的三條：誰可以建立 token、不能用 token 建立 token、封存中不能發 token。在那之前照 skill 寫成沒有錨點的 Rule，`notes` 寫明管的是建立~~ |
