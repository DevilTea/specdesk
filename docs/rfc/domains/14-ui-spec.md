# 14 正式 UI 規格〔已轉移、待同步：specdesk-spec 157c22eb〕

[← 索引](../README.md)

## 1. 沿用 uiux 的模型〔實作〕

細節見 [research/uiux.md](../research/uiux.md)。

| 資源 | 內容 |
| --- | --- |
| View | RootShell 加 Widget 樹（widget-core 的 IR）、Variant（View 內以名稱識別的狀態組合）、View Spec（新的根節點、Variant 結構和切法見 §2.2，D106–D108） |
| View Spec | `intent`、`entryConditions`、`interactionRules`、`constraints`、`accessibility`、`references`、`decisions`（全部是自由文字；新結構見 §2.1，D104） |
| UX Flow | 步驟（指向 View 或 Variant）、轉場（由 `(widgetId, event)` 觸發） |

- **View 的格式、撰寫操作和 Widget ID**〔共識：D445〕：2026-12-17 照 D407 的傾向定案（查證見 [research/p2-widget-core-check](../research/p2-widget-core-check.md)）。
  - 儲存格式沿用 widget-core 的巢狀 `WidgetSource`（節點只有 `id`、`type`、`config`、`slots`、`meta`），草圖和正式 View 同一種。
  - Widget ID 是系統配發的 UUIDv7 內部 ID，放在節點的 `id`；每個 widget 另有可以改的英文識別名稱 `key`，放在 `meta`，在 View 內唯一。Variant、Flow 的轉場、導覽和留言錨點都存內部 ID；改名只改 `key`（比照 Lifecycle，D323、D342）。
  - 修改 View 用以 ID 指定 widget 的操作：MCP 可以寫內部 ID 或 `key`，寫入時換成內部 ID，整批原子套用，帶 `expectedRevision`。操作的名稱和欄位等試寫規格有結果再定。
  - config 裡指向另一個 widget 的值（widget-core 的 `WidgetRef`）也存內部 ID，Design System 的 widget catalog 要標出這些欄位〔推得：D445〕。
  - 伺服器不執行套件程式碼（D101），所以正式 View 的寫入驗證和套用修改由 specdesk 依 widget catalog 自己做，不經過 widget-core 的 `WidgetDocument`〔推得：D101、D445〕。

## 2. 新工具的變動〔共識：D157、D158〕

0. **View Spec 的 `decisions` 欄位移除**〔共識：D76〕：Decision 改成 resolve 留言串時的紀錄，跟著留言串歸檔（見 [27 審查](../cross-cutting/27-review.md)）。
0. ~~**Partition**〔共識：D51〕：每個 View 屬於一個 Partition；G1、字典、正式證據的渲染情境都依所屬 Partition 決定。~~
0. **應用**（App，識別名稱 `app`）〔共識：D475〕：2026-12-19 取代 Partition。應用是 UI 模組的具名資源，有內部 ID，代表一個有畫面的前端，例如前台、後台管理介面；名稱照 D213、D238 的規則在 Workspace 內不重複（先做 NFKC 正規化、不分大小寫）。每個 View 屬於一個應用；每個應用最多指定一個 Design System，可以用多份字典（例如前後台共用的一份加上自己的一份），並選出正式證據的渲染情境。G1、字典、正式證據的渲染情境、切換 Design System 版本和修改字典的影響，都依所屬應用決定。
   - 語意規格不分前後台，一律共用；前後台在 UI 以外的範圍用推的（[18](18-handoff.md) §2 第 0 步）〔共識：D475〕。
   - 應用存在哪裡、用哪個 MCP 工具寫、屬於哪個權限分類，第 2 階段設計時定〔待討論〕。
   - 名稱重複時寫入時拒絕；merge 時才碰到的（兩個變更集各自加）再擋，和語意規格的名稱一樣〔共識：D549〕。

1. **`stage: exploration | formal`**：`formal` 的 View 必須使用所屬 ~~Partition~~ 應用的 Design System 的 widget（G1）（2026-12-19 由 D475 修訂：Partition 改成應用）。〔共識：D63〕不再限制「只有人能把 `stage` 改成 `formal`」：權威來自 merge，`stage` 只標示這個 View 必須遵守 G1 的不變式。
2. **關聯取代 `requirements`**：`realizes`（實現 Rule、Feature）、`illustrates`（Flow 是某個 Scenario 的互動版本，取代不透明的 `scenarioRef`）、~~`invokes`（動作呼叫某個 API operation）~~（2026-12-18 由 D463 修訂：`invokes` 拿掉，動作改用 `operation` 指向語意操作，見 §2.3）。見 [21 關聯](../cross-cutting/21-relations.md)。
3. **View Spec 的新結構**〔共識：D103、D104〕：見 §2.1。原本「欄位先保留、加上 `{ "rule": <參照> }` 寫法」的過渡方案不再需要。
4. **`feature` 標籤移除**〔共識：D158〕：對應 Feature 改用 `realizes` 指向 Feature；分組改用 ~~Partition~~ 應用（2026-12-19 由 D475 修訂）；要依 Feature 分組顯示時，從 `realizes` 反查。
5. ~~**結構修改改用 SourcePatch**〔共識：D158〕：uiux 現在的 `update_view_structure` 是整棵 IR 一起替換，新工具改成 patch，和草圖的 `update_sketch` 一致。~~ 2026-12-17 由 D445 修訂：結構修改用以 ID 指定 widget 的操作，整批原子套用，帶 `expectedRevision`，不整棵替換（見 §1）〔共識：D445〕。
6. **i18n 綁定**：只剩 `{ "$i18n": key, "params": … }`，翻譯交給 renderer（見 [15 i18n](15-i18n.md)）。同時啟用 i18n 模組時，正式 View 的 i18n 欄位必須用 key（D49）；~~每個 View 屬於一個 Partition，只能引用該 Partition 字典裡的 key（D51、D53）。~~ 每個 View 屬於一個應用，引用的 key 要在所屬應用的某一份字典裡（D53；2026-12-19 由 D475 修訂）。
7. **範例資料**〔共識：D91〕：Variant 可以引用範例資料，作為渲染時的資料，例如列表和表格的內容；預覽和正式證據都用它（見 [19](19-test-cases.md) §4）。

## 2.1 View Spec〔共識：D103–D105〕

### 依據：dogfood 的分類結果

拿 uiux dogfood 的 83 個 View、1273 條自由文字逐條分類（2026-11-20，Opus subagent，詞彙相似度比對加上人工判斷）：

| 分類 | 數量 | 比例 |
| --- | --- | --- |
| 只屬於 UI | 429 | 34% |
| 語意規則，而且 `.spec` 裡沒有 | 5 | 不到 1% |
| 和既有的 Rule 或 Clause 重複 | 94 | 7% |
| 混合（一條裡同時有 UI 和語意，語意那一半大多已在 `.spec` 裡） | 178 | 14% |
| 雜訊：套話、和實際 app 的差異說明、範例資料說明 | 567 | 45% |

- View Spec 幾乎沒有新的語意規則，語意內容幾乎都是把 `.spec` 的 Rule 再寫一次；強相似的重複有 73% 正好是同一個 View 已經列在 `requirements` 的 Rule。
- 欄位用途混雜：`entryConditions` 混了導覽、權限前提、Variant 說明和套話；`constraints` 有 96% 是套話和建模說明；`accessibility` 混了 View、widget 類型、產品三個層級。
- `.spec` 裡大約四分之一的 Rule 是 UI 層級，所以光是去重不夠，需要歸屬原則。
- 限制：重複是下限（抓不到改寫過的句子）；混合類的邊界有 10–15% 靠判斷；dogfood 的產品本身是 UI 工具，UI 層級 Rule 的比例可能偏高。

### 歸屬原則（D103）

每件事只寫一次，依層級判斷由誰負責：

| 這件事是… | 由誰負責 | 例子 |
| --- | --- | --- |
| 不論畫面怎麼呈現都必須成立的行為 | Rule | 衝突時保留草稿、resolve 只能由人執行、需要某個權限 |
| 跨多個 View 的產品 UI 要求 | Rule，放在講 UI 的 Feature | 畫布至少佔視窗寬度的 60%、收件匣是頁面而不是側欄 |
| 整套視覺系統的政策 | Design System 的 DESIGN.md | 字級下限、色彩不單獨表達意義、對比、觸控目標大小 |
| 某種 widget 共通的語意 | Design System 的 widget catalog（無障礙說明、事件） | combobox 按 Escape 關閉 |
| 只屬於這個 View 的呈現 | View 的 `behaviors` | 這個 View 的快捷鍵、焦點順序、按鈕文字、版面切換點 |

有 Rule 時，View 只用 `realizes` 引用，不用文字重寫。共通行為（權限、衝突處理、裝置層級）各寫成一條共用的 Rule，由各個 View 引用。

### 結構（D104）

| 欄位 | 內容 |
| --- | --- |
| `purpose` | 一段畫面範圍的說明。不寫「只用 Design System 的 widget」這類套話（G1 已保證）；使用者的目標放在 Story |
| `realizes` | 關聯（[21](../cross-cutting/21-relations.md)），可以限定在某些 Variant 或 widget，取代 `requirements` 和 Variant 上的 `requirements` |
| `behaviors[]` | 只屬於這個 View 的呈現斷言，一條只講一件事：`{ statement, aspect, widgets?, variants?, elaborates? }`。`aspect` 是 `interaction`、`accessibility` 或 `layout`；`widgets` 可以帶事件（`(widgetId, event)`）；`elaborates` 指向它補充說明的 Rule，那條 Rule 必須已經在 `realizes` 裡，不在時寫入時拒絕；從 `realizes` 拿掉 Rule 時要一起改說明（D549） |
| `notes` | 建模說明，例如「這裡和實際 app 不同，因為缺少某個 widget」。比照 D69，不屬於規格，不進交接 |

Variant 新增 `description`：說明這個 Variant 呈現什麼狀態；資料引用範例資料（D91）。

**移除的欄位**：

| 舊欄位 | 去向 |
| --- | --- |
| `intent` | 改名為 `purpose`，拿掉套話 |
| `interactionRules` | 語意部分改成 `realizes`，UI 部分拆成 `behaviors` |
| `accessibility` | View 自己的部分改成 `aspect: accessibility` 的 `behaviors`；政策放 DESIGN.md；widget 類型的語意放 widget catalog |
| `entryConditions` | 導覽改成結構性引用（見下方）；權限前提改成 `realizes` 對應的 Rule；Variant 說明搬到 `description`；渲染情境由 ~~Partition~~ 應用的設定推導（D475） |
| `constraints` | 套話本身就是 G1 和 D49 的檢查；設計政策放 DESIGN.md 或 UI 的 Rule；建模說明放 `notes` |
| `references` | 來源改用 `derivedFrom`；導覽改成結構性引用；分組用 ~~Partition~~ 應用（D475） |
| `requirements` | 改成 `realizes` |
| `decisions` | 移除（D76） |

### 導覽和 widget 事件（D105）

- **導覽是結構性引用**：View 裡某個 widget 的事件指向目標 View 或 Variant，寫法和 Flow 的轉場一樣。「從哪裡打開這個畫面」由衍生索引反查，不用寫。不新增關係詞彙（D95）；Flow 仍然用來描述完整的使用者旅程。
- **widget 是最小單位**：specdesk 看不到 widget 內部，所以複合 widget（例如帶有編輯、刪除按鈕的表格）必須在 widget catalog 為每個需要被引用的內部互動宣告事件和 payload，例如 `rowEdit`、`rowDelete`，payload 帶列的識別。這樣 Flow 才能把轉場綁在「表格裡的刪除按鈕」上。
- **寫入時驗證**：Flow 的轉場、導覽和 `behaviors` 只能引用 catalog 宣告過的事件。
  - 2026-12-18 由 D472 修訂：引用 catalog 沒有宣告的事件是目標不存在，B 級，不擋寫入、回應附診斷，validate 報 error、擋 merge〔共識：D472〕。
- **產製 Design System 套件的 skill** 要明確教 Agent 這件事：封裝複合 widget 時，凡是 Flow 或導覽可能用到的內部操作，都要宣告成事件。
- 依 payload 條件分流的轉場（例如「刪除第一列」和「刪除其他列」走不同步驟）第一版不做，列入 [backlog](../backlog.md)。

## 2.2 View 的切法、根節點和 Variant〔共識：D106–D108〕

### 現況

dogfood 的 83 個 View 切得很細，對話框、工具列各自是一個 View（例如「Delete dialogs」「Canvas: Tool pill」）。每個 View 平均有 9.5 個 Variant，最多 27 個，命名已經在分組（`blocked-*`、`evidence-*`、`handoff-*`）；每個 Variant 都把所有 widget 的狀態完整列一次，重複很多。改成大顆粒的 View 之後，Variant 很快會變成上百個，平面清單管不動。

uiux 切換 Variant 時不重新載入 iframe：一份 iframe 文件就是一個 runtime 世代，Locale、viewport、主題、Variant 的變更都透過 context channel 傳送（`app/composables/usePreviewSession.ts:450`，uiux `1e82b6db`）。specdesk 沿用。

### View 的切法（D106）

- **一個 View 是一個可以獨立到達的頁面或畫面**，通常對應產品的一個路由或頂層畫面。
- 對話框、側欄、選單、提示、局部的載入中或錯誤狀態，都屬於它們出現在其上的 View，用 Variant 表達，不另外切成 View。
- 例外：在很多地方出現、又自成一體的畫面（例如全域的指令面板）可以是獨立的 View。
- 這是撰寫指引，寫進 skill，specdesk 不強制。

### 內建的根 widget（D107）

- IR 的根節點固定是 specdesk 內建的 `View` widget，iframe 掛載的就是它；它是內建的，不受 G1 限制〔共識：D579〕。它負責：
  - 接收渲染情境：viewport、主題、Locale、所屬 ~~Partition~~ 應用的字典（D102、D475）；
  - 套用 Variant 的狀態；
  - 把 widget 事件轉給 specdesk：導覽、Flow 轉場、Review 的釘選位置。
- 切換 Variant、Locale、viewport、主題都透過訊息通道傳送（D101），不重新載入 iframe 文件。
- uiux 的根節點 RootShell 由 Adapter 提供、屬於 Adapter Contract。改成內建之後，Design System 套件只透過 export interface 提供根層級的樣式（例如套用主題、背景），和 D41 的 export interface 修訂一起處理（見 [13](13-design-system.md) §2）。
- View 嵌入另一個 View（例如把指令面板嵌進每一頁）第一版不做，會牽涉巢狀的 Variant 狀態，列入 [backlog](../backlog.md)。

### Variant 樹（D108）

| 欄位 | 說明 |
| --- | --- |
| 內部 ID | Flow、證據、Review 錨點都用 ID 引用，搬移或改名都不會斷 |
| 名稱 | 在兄弟節點之間唯一；CLI 等地方用路徑表示，例如 `edit-dialog/validation-error` |
| `description` | 這個 Variant 呈現什麼狀態（D104） |
| 狀態差異 | 只寫和父節點不同的部分；實際狀態是從根節點一路合併下來的結果 |
| 範例資料 | 可以繼承，子節點可以換掉（D91） |
| `capture` | 要不要擷取正式證據，預設要 |

- 根節點就是 View 的預設狀態；沒有狀態差異的節點只用來分組，相當於資料夾。
- 只支援單一父節點，不做「同時繼承兩個 Variant」的組合，避免合併規則變複雜。
- `represents`（2026-12-18）見 §2.3〔共識：D469〕。
- **同一個 View 裡的狀態轉換**：就是 D105 的導覽指向同 View 的另一個 Variant，等於 View 內建一個狀態機；Flow 是穿過這些狀態的使用者旅程。
- **證據數量**：正式證據的組合是 Variant × Locale × viewport × 主題，大顆粒 View 會讓數量大增。轉場中的過渡狀態、只用來分組的節點可以設成不擷取；~~Partition~~ 應用的渲染情境選擇（D52、D475）也能縮小範圍。
- **Review 錨點**：`{viewId, widgetId}` 可以再帶 Variant ID，表示留言指的是哪個狀態下的那個 widget（見 [27](../cross-cutting/27-review.md) §3）。
- **草圖**：草圖底層也是 View（D68），Variant 用同樣的結構。
- **dogfood 不轉換**：dogfood 只當參考資料（D162）；重寫 specdesk 自己的 UI 規格時，直接照大顆粒的切法撰寫（見 [26](../cross-cutting/26-packaging-migration.md) §3）。

## 2.3 畫面和模型對齊〔共識：D469〕

第 2 階段 UI 模組的設計（D473）。細節和例子見 [research/modeling-extension](../research/modeling-extension.md) §6。

- **Variant 的 `represents`**：Variant 照 D108 是一組外部設定的 widget state。Variant 加 `represents`，每一項是 Lifecycle 的狀態 `{ lifecycleId, member?, state }`、操作的結果 `{ operationId, outcome }` 或 Predicate 的值 `{ predicate, value }`；照 D108 合併，子節點取代父節點同一個目標（同一個 Lifecycle member、同一個操作或同一個 Predicate）的項目。`represents` 是結構性引用，不是新的關係；`realizes` 照舊。
- **轉場和 View 的動作呼叫操作**：Flow 的轉場和 View 的動作（§2.1「導覽和 widget 事件」）加 `operation`，指向這個 widget 事件呼叫的語意操作；轉場可以依結果分流 `next: { <結果 ID>: <步驟> }`。修訂 D105。依 payload 條件分流（依列表的哪一列）的轉場照舊在 backlog。
- **檢查**（級別見 [21](../cross-cutting/21-relations.md) §4「問題的分級」，D472）：
  1. 範例資料拿 `represents` 的 Predicate 求值，不符是已知矛盾（C 級）。
  2. Flow 經過的操作和事件照 Lifecycle 重放，走不通是已知矛盾（C 級），比照 `eventPath`（[11](11-semantic-spec.md) §7.5）；修訂 D276。
  3. View 裡呼叫的操作，每個結果都要有轉場的去處或有 Variant 呈現它；Variant 提到某份 Lifecycle 的 member 時，那個 member 可達的狀態都要有 Variant 呈現。兩種都是 UI 的覆蓋缺口（E 級），只報告，預設不擋 G2 和 merge，可以由 Workspace 設定改成擋 G2。
     - 動作呼叫操作、只寫一個去處時，只有成功的結果算有去處，失敗的列成缺口〔共識：D549〕。
     - 只看呼叫它（或提到那份 Lifecycle）的同一個 View，不看整個應用：每個 View 要有自己的失敗狀態〔共識：D549〕。
- Impact：錨在操作上的 Rule 改了，引用這個操作的轉場、View 的動作、Variant 受影響（[21](../cross-cutting/21-relations.md) §5，D463）〔共識：D463〕。

## 3. 生命週期〔共識：D157〕

```text
exploration（草圖）──(轉正，Agent 在變更集裡執行)──► formal ──(變更集核准、merge)──► 目標分支上的正式內容
```

- 「審查」不是 View 的狀態：審查和核准發生在變更集上，權威來自 merge（D63、D124），和 [02](../02-domain-map.md) §2、[11](11-semantic-spec.md) §4 一致。

## 4. 渲染證據〔共識：見各條〕

原本在 17 章，2026-11-19 併入本章（D32）；審查和決策紀錄移到 [27 審查](../cross-cutting/27-review.md)。

1. **必須擷取的組合**〔共識：D170；修訂 #491 的「每個 View 只要求一組」〕：每個正式 View 的 `capture` 沒有關掉的 Variant（D108）× 所屬 ~~Partition~~ 應用選用的 viewport 集合 × 主題集合 × Locale 集合（2026-12-19 由 D475 修訂：Partition 改成應用）。
   - Locale 預設只有字典的預設 Locale，~~Partition~~ 應用可以加選字典裡的其他 Locale；~~Partition 沒有指定字典時，只用一個不帶 Locale 的情境。~~ 2026-12-19 由 D475 修訂：Partition 改成應用，前一句照舊有效〔共識：D170、D549〕；一個應用用多份字典時哪一個是預設 Locale，第 2 階段 i18n 設計時定〔時機已定：D475〕；應用沒有用任何字典時，只用一個不帶 Locale 的情境〔推得：D170、D475〕。
   - G2 的「正式證據是最新的」檢查的就是這個集合裡每一張都存在而且沒有過期（第 5 點）。
   - **擷取**：有 `ui.write` 的人或 Agent token，可以對變更集、長期分支或 tag 觸發擷取。擷取不算內容寫入，不進變更集。
   - **重用**：證據以渲染輸入的摘要（第 5 點）為鍵；merge 之後輸入沒有改變，就直接沿用變更集裡擷取的結果。
   - 自動擷取列入 [backlog](../backlog.md)。
2. **證據的 i18n**〔共識：D157〕：Locale 切換交給 renderer 後，截圖本身就是翻譯後的畫面，不再另外存翻譯內容（見 [15 i18n](15-i18n.md)）。
3. **viewport 和主題**〔共識：D33、D52〕：定義由 Design System 套件宣告；正式渲染組合由 View 所屬的 ~~Partition~~ 應用選用（2026-12-19 由 D475 修訂；見 [13 Design System](13-design-system.md)）。
4. **儲存**〔共識：D61〕：證據維持衍生資料，不進 Git；release 需要凍結時，由快照指令當場渲染（見 [28 Release 快照](../cross-cutting/28-release-snapshot.md)）。
5. **過期判斷**〔共識：D159〕：證據記錄擷取時所有渲染輸入的摘要，任何一項改變就算過期。G2 的「正式證據是最新的」就靠這項判斷（見 [01](../01-lifecycle.md) §3）。2026-12-18 由 D472 修訂：正式證據過期是 E 級的覆蓋缺口，預設不擋 G2，可以由 Workspace 設定改成擋。從來沒有擷取過的也一樣，兩種缺口一起報告，由同一個設定決定〔共識：D549〕。

   | 渲染輸入 | 例子 |
   | --- | --- |
   | View 本身 | View 和 Variant 的 revision（含 Variant 繼承來的部分，D108） |
   | 引用的資料 | 引用到的範例資料、Asset 的 revision |
   | 文字 | 所屬 ~~Partition~~ 應用的字典裡，渲染時交給 renderer 的內容（D102、D475） |
   | Design System | 所屬 ~~Partition~~ 應用指定的 Design System 版本 hash（D30、D475） |
   | 渲染情境 | viewport、主題、Locale |
   | specdesk 自己的部分 | 內建的 `View` widget 等 specdesk 提供的渲染部分的版本（D107） |

   - 只比對 Design System 版本不夠：改了字典的文字、範例資料、Asset 或 View 本身，截圖一樣會變。
   - Workbench 和 MCP 顯示證據過期時，一併列出是哪一項輸入改變，方便判斷要不要重新擷取。

## 5. 問題紀錄

1. ~~View Spec 的哪些欄位真正屬於 UI 規格~~：見 §2.1（D103、D104）。
2. ~~`entryConditions` 和 Scenario 的 `Given` 重疊~~：`entryConditions` 移除，權限前提改成 `realizes` 對應的 Rule（D104）。
3. ~~證據要不要擴充到語意規格~~：第一版不做，列入 [backlog](../backlog.md)（D114）。
