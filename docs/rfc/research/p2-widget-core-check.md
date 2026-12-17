# 第 2 階段設計：widget-core 實際格式的查證（2026-12-17）

[← 索引](../README.md)

- 狀態：**研究紀錄**。只有查證到的事實和提案，不是決定；權威仍是 [decisions.md](../decisions.md) 和各章。這份文件不改 RFC 正文和 decisions.md。
- 結果：2026-12-17 owner 選「照傾向定案」，記為 D445。
- 範圍：D407 第 (2) 點的三個傾向（View 的儲存格式沿用 widget-core 的格式；修改 View 用以 ID 指定 widget 的操作；Widget ID 改成系統配發的內部 ID 加一個可以改的名稱），以及 [決定審查](decision-audit-2026-12-07.md) B4 要的三項證據。D334 要求這些和 D116 的 manifest schema 一起決定；manifest 的草稿另外寫。
- 基準：widget repo（github.com/DevilTea/widget）`main` `916814b`，四個套件同為 0.4.1。路徑相對於 `packages/core/src/`，另外註明的除外。[widget 調查](widget.md)寫的是 0.2.0，本文只寫 0.4.1 的差異和 D407 要查的部分。
- dogfood 資料：uiux `1e82b6db` 的 `.uiux`（83 個 View、6 個 Flow），用一次性的腳本統計，腳本沒有放進 repo。
- 讀法：「事實」是讀程式或資料得到的；「推論」是我的判斷，沒有實驗支撐；「沒查證」列在 §6。

## 1. 摘要

| D407 (2) 的傾向 | widget-core 0.4.1 做不做得到 | 要付出的代價 |
| --- | --- | --- |
| View 的儲存格式沿用 widget-core 的格式 | 做得到，不必改 widget-core | 伺服器不能執行套件程式碼（D101），所以不能靠 `WidgetDocument` 驗證和套用修改，要自己做結構驗證（§2.3） |
| 修改 View 用以 ID 指定 widget 的操作 | widget-core 沒有這種操作；SourcePatch 的陣列只能用索引定位 | 操作要由 specdesk 自己定義和套用；docs-generator 的扁平節點清單（以 ID 和 parent 表示樹）可以當參考（§2.4） |
| Widget ID 改成內部 ID 加可改的名稱 | 做得到：節點的 `id` 放內部 ID，名稱放 `meta`（Core 不解讀，原樣保留） | 名稱不在 Core 的契約裡，唯一性、格式由 specdesk 檢查；`meta` 進不了 renderer（§2.2） |

三項都不需要動 widget-core。dogfood 的資料支持內部 ID 和以 ID 定位的操作（§3、§4），但 Agent 用哪一種寫法比較少出錯，這次沒有實驗（§6）。

## 2. 查證到的事實

### 2.1 文件節點

- 事實：節點只有 `id`、`type`、`config`、`slots`、`meta` 五個 key；其他 key 一律得到 `unexpected-widget-field`，訊息是「extension data belongs under "meta"」（`blueprint/recovery.ts:358`、`internal/contract.ts:315`）。
- 事實：`WidgetId` 是任意字串，只要求在一棵樹裡唯一（`types.ts:15`）。Core 不產生 ID，也沒有改名操作。
- 事實：`meta` 是任意 JSON，原樣保留、Core 不解讀（`separated-source.ts:27`）；在 `packages/vue` 裡找不到讀取 `meta` 的地方，所以 renderer 拿不到它。dogfood 的 12,129 個節點都沒有用 `meta`。
- 事實：0.4.1 新增官方的「分離」表示法 `SeparatedWidgetSource`：`structure`（只有 `id` 和 `slots` 的樹）加 `widgets`（`{ id, type, config?, meta? }` 的清單），`separateWidgetSource` 和 `normalizeSeparatedWidgetSource` 是公開的 API（`separated-source.ts:35`、`:273`、`:427`）。巢狀的 `WidgetSource` 仍然是唯一正式的撰寫格式，分離表示法可以無損來回轉換。
- 事實：JSON 深度上限 `MAX_JSON_DEPTH = 256`（`json.ts:26`），約等於 85 層 widget。dogfood 最深 14 層。
- 事實：`WidgetRef<Types>` 讓 config 裡的字串標成「另一個 widget 的 ID」（`docs.ts:47`），docs-generator 的 IR 有 `widgetRef` 這種 Shape。也就是說 config 裡可以有指向其他 widget 的 ID，Widget ID 的性質也影響 config 的內容。
- 事實：inspector 在 DOM 上標 `data-widget-id` 和 `data-widget-type`（`packages/inspector/src/anchor.ts`），uiux 的 Adapter Contract 也用 `data-widget-id`。

### 2.2 節點能不能同時帶內部 ID 和名稱

- 事實：可以。節點的 `id` 放內部 ID，名稱放 `meta`，Core 接受而且原樣保留。名稱不能放在節點的其他 key，否則會得到 `unexpected-widget-field`。
- 另一種放法：名稱不放在節點，放在 View 層級的對照表（`{ <內部 ID>: <名稱> }`）。Core 完全不必知道。
- 推論：兩種放法都可以；放 `meta` 的好處是名稱跟著節點走（複製、搬移子樹不用另外更新對照表），壞處是 `meta` 是開放欄位，要由 specdesk 規定 `meta` 裡哪個 key 是名稱，其他內容怎麼處理。
- 事實：renderer 拿不到 `meta`，所以名稱進不了 DOM。如果產品要用名稱當測試掛鉤（B4 說「要給產品的識別另外放」），要由 specdesk 的根 widget（D107）或 renderer 另外處理。

### 2.3 SourcePatch 和 `WidgetDocument`

- 事實：SourcePatch 是 RFC 6902 的子集（add、remove、replace、move、copy、test），陣列只能用正規索引定位，附加用 `/-`（`source-patch.ts:16-20`）。路徑是 `/slots/<slot 名稱>/<索引>/...`。
- 事實：套用 patch 的 `applySourcePatch` 沒有從套件匯出（`source-patch.ts:588`，只在 `document.ts:111` 用）；對外的入口只有 `WidgetDocument.applyPatch(patch, { expectedRevision })`，衝突時回 `document-revision-conflict`（`document.ts:86-102`）。
- 事實：`createWidgetDocument` 要傳入 `WidgetSystem`（`document.ts:60-78`），也就是要有每種 widget 的 plugin。plugin 是 Design System 套件的 JS 程式碼。
- 推論：草圖用的是 specdesk 內建的草圖 widget（D8），伺服器有自己的 plugin，可以照 12 §2 用 `WidgetDocument`；正式 View 用的是套件的 widget，伺服器不能執行套件程式碼（D101），用不了 `WidgetDocument`。所以「草圖和正式 View 同一種格式」（D407 (2)）成立，但兩邊的寫入驗證不可能都靠 `WidgetDocument`：正式 View 的結構驗證、套用修改和 `expectedRevision` 要由 specdesk 自己做，用 manifest 裡的靜態 catalog 檢查 `type`、`config` 和 `slots`。不論選 SourcePatch 還是以 ID 定位的操作，這部分都要自己寫。
- 沒查證：伺服器能不能用 catalog 合成不帶行為的假 plugin，再交給 `WidgetDocument`。plugin 的 config 驗證可能是 JS 函式，合成不出來。

### 2.4 docs-generator 0.4.1

[widget 調查](widget.md)記下的缺口「拿不到 event payload 和型別」，0.4.1 的 docs-generator 補上了。它在建置時執行 Widget System（用 tsx 的 worker 匯入），輸出：

- `ir.json`：每個 plugin 的 config、slots、state、properties、methods（參數和回傳）、events（payload 的 Shape）和 reasons。
- `schema/document.schema.json`：文件樹的 JSON Schema（2020-12）。
- `schema/document.llm.schema.json`：給 LLM 的扁平節點清單 schema。
- Agent skills。

另外兩個和本文有關的 API（`packages/docs-generator/src/`）：

- `createFlatConverter(ir)`（`flat.ts:52`）：巢狀樹和扁平清單 `{ nodes: [{ id, type, parent?, slot?, config?, slots?, meta? }] }` 無損互轉。只需要 `ir.json`，不需要執行套件程式碼。扁平清單用 `parent` 和 `slot` 表示位置，是以 ID 表示的樹；兄弟順序是清單順序。
- `validate.ts`：一個小型的 JSON Schema 驗證器，只支援 emitter 產生的關鍵字，給「想做便宜結構預檢的 host」用。

推論：這些是產製端（建置時）的工具，產出的是靜態 JSON，正好符合 D41「伺服器不執行上傳的程式碼」。manifest 的 widget catalog 可以由它們產生，伺服器拿 catalog 做結構驗證。catalog 的格式是否直接採用 `ir.json`，在 manifest 草稿討論。

## 3. dogfood 的資料

uiux `1e82b6db` 的 `.uiux`：

| 項目 | 數值 |
| --- | --- |
| View | 83 |
| widget 節點 | 12,129（每個 View 中位數 108，最多 847） |
| 最深 | 14 層，平均 7.3 層 |
| Variant | 790 個，對 widget 的狀態覆寫 7,222 筆，全部用 Widget ID 當 key |
| Flow | 6 個，14 個轉場，全部用 `(widgetId, event)` 觸發 |
| 有 `meta` 的節點 | 0 |
| Widget ID | 都是人看得懂的名稱（例如 `topbar-menu`），根節點是 `root`；有 1,042 個 ID 在不只一個 View 出現（ID 只在 View 內唯一） |

注意：uiux 的 Variant 每個都完整列出所有狀態（14 §2.2），D108 改成只寫差異的樹，所以 specdesk 的引用筆數會少很多，但仍然以 Widget ID 為 key。

## 4. 修改寫法的對照

挑中位數的 View「Thread bubble: reasons, deleting and editing nodes」（108 個節點、12 個 Variant），比較四種實際會發生的修改。路徑是 SourcePatch 的寫法；以 ID 定位的操作是示意，名稱和欄位未定。

| 修改 | SourcePatch | 以 ID 定位 |
| --- | --- | --- |
| 改最深那個 widget（`history-v1-time`）的 config | `replace /slots/content/0/slots/content/0/slots/content/4/slots/content/1/slots/content/1/slots/content/0/slots/content/2/slots/items/0/slots/content/1/slots/content/0/slots/content/0/config/text`：33 段路徑，Agent 要先從樹算出 11 個索引 | `{ op: "setConfig", widget: "<ID>", path: "/text", value }` |
| 在 `bubble` 的 `content` 第 3 個位置插入一個 widget，同一批再改原本第 4 個 widget | 插入後，原本第 4 個變成第 5 個；同一批的第二個操作要用插入後的索引（RFC 6902 依序套用），寫錯就改到別的 widget 而不會報錯 | `{ op: "insert", parent: "<bubble ID>", slot: "content", before: "<兄弟 ID>", node }`，第二個操作照舊用 ID |
| 把一個 widget 搬到別的容器 | `move from=<索引路徑> path=<索引路徑>`，兩條路徑都要算 | `{ op: "move", widget, parent, slot, before? }` |
| 把被 11 個 Variant 引用的 `h-status-ready` 改名 | Widget ID 是名稱時，要原子改名並更新 11 筆 Variant、所有 Flow 轉場、留言錨點、config 裡的 `widgetRef`（D57） | 名稱只是顯示，改 `meta` 的名稱即可，引用都指向內部 ID |

推論：

- 索引路徑的錯誤多半不會被擋下：算錯的索引常常仍然指向一個存在的節點，結果是改錯 widget。`test` 操作可以先比對 `id`，但要 Agent 每次自己加。以 ID 定位時，ID 不存在就拒絕。
- 兩種寫法都需要 `expectedRevision` 處理同時修改；這點沒有差別。
- 以 ID 定位的操作可以在伺服器內轉成 JSON Patch 再套用（B4 說的「JSON Patch 只當內部實作」），所以和「儲存格式沿用 widget-core」不衝突。

## 5. 對三個傾向的意思

這裡只整理選項，要 owner 決定的部分列在第 2 階段計畫裡，逐題問。

1. **儲存格式**：沿用 widget-core 的巢狀 `WidgetSource` 不需要改 widget-core，草圖可以就地轉正（D407 (2)、D94）。B4 提的「specdesk 自己定義 View IR 的 schema」，在 0.4.1 上看不出必要：節點格式已經只有五個 key，延伸資料有 `meta`。推論：比較實際的風險是 0.x 的 minor 會 break（[widget 調查](widget.md)），這點不論選哪一種都要用 manifest 宣告的 widget-core 版本範圍處理。
2. **撰寫操作**：伺服器反正要自己驗證和套用（§2.3），所以以 ID 定位的操作不會比 SourcePatch 多出一層；Agent 不用算索引，改錯 widget 時會被拒絕。這是修訂 D158 第 5 點的依據。草圖的 `update_sketch` 是否也改成同一組操作，要一起決定，否則兩邊的 MCP 寫法不一致。
3. **Widget ID**：`id` 放系統配發的內部 ID（UUIDv7），名稱放 `meta`，是最小的做法。D57 要的「原子改名」對 Widget ID 就不需要了。還要定：名稱是否必填、在 View 內是否唯一、名稱能不能當操作的定位（由伺服器換成內部 ID）、要不要給產品當測試掛鉤。推論：dogfood 的 Agent 已經習慣用人看得懂的 ID，名稱在 View 內唯一、操作接受名稱或內部 ID，可以讓 Agent 照舊寫，但這是設計判斷，沒有實驗。

## 6. 沒查證和還不知道的

- Agent 用 SourcePatch 和以 ID 定位的操作，實際出錯的比例：B4 要的證據 (2) 只做了紙上的對照（§4），沒有讓 Agent 實際寫。
- 伺服器能不能用 catalog 合成假 plugin 交給 `WidgetDocument`（§2.3）。
- `packages/vue` 的 renderer 在 sandbox iframe 裡的實際行為、和 specdesk 根 widget（D107）的接法：這次只讀程式，沒有執行（雲端環境沒有 Chromium）。
- widget-core 能不能「比照 bedrock 由 specdesk 調整」（B4 證據 (1)）：widget repo 是 owner 自己的，技術上可以；要不要這樣做是 owner 的事，本文的三項傾向都不需要改它。
