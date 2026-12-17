# 第 2 階段設計：Design System 套件 manifest 的草稿（2026-12-17）

[← 索引](../README.md)

- 狀態：**已定案**（D448，2026-12-17 owner 確認整份草稿；M1 見 D446）。原本是〔草案〕；文中的「提案」都已一併採用。之後修改 manifest 要先改 decisions.md。
- 結果：§7 的 M1，2026-12-17 owner 選 1（specdesk 提供），記為 D446；其餘部分記為 D448。
- 範圍：D41 的靜態 manifest、export interface 的執行期那一半（套件的 JS 要提供什麼），和上傳時伺服器做的靜態檢查。大小上限的數值照 D116 在實作時決定。
- 依據：[13](../domains/13-design-system.md)（D30、D33–D42、D52、D101、D157、D161）、[14](../domains/14-ui-spec.md) §2.2（D105、D107、D108）、[15](../domains/15-i18n.md)（D15、D48、D53、D102）、uiux 的 Adapter Contract（`src/adapter-entry/index.d.ts`，uiux `1e82b6db`），和 [widget-core 的查證](p2-widget-core-check.md)。
- 附件：[p2-ds-manifest.schema.json](p2-ds-manifest.schema.json)（JSON Schema 2020-12 草稿）。§3 的例子用 Python `jsonschema` 4.26 對這份 schema 驗證過，沒有錯誤；拿 `../` 開頭的路徑和絕對路徑測過，都會被擋。
- 讀法：「推得」是條文直接支撐的；「提案」是我的設計，可以改；「M1」是要 owner 決定的題目（§7）。

## 1. 摘要

- 套件照 D41 是 `npm pack` 的 tarball，`package.json` 的 `specdesk` 欄位寫 manifest 的路徑，例如 `"specdesk": "specdesk/manifest.json"`。套件名稱和顯示用的版本號直接用 `package.json` 的 `name` 和 `version`，manifest 不重複寫（提案：避免兩邊不一致）。
- manifest 只有靜態資料：metadata、來源紀錄、執行期需求、widget catalog（含範例和實作參照）、tokens、主題、viewport、DESIGN.md、資源路徑。伺服器只讀它和它指到的靜態檔（D101）。
- widget catalog 是 specdesk 自己的格式，config、狀態、事件 payload 都用 JSON Schema 2020-12 描述（推得：D30「依照 specdesk 制定的 export interface」）。產製端可以用 widget 的 docs-generator 0.4.1 產生的 `ir.json` 轉出來（§5）。
- 執行期那一半：套件的 entry 是 ES module，提供 widget-core 的 plugin、對應的 Vue 元件和根層級樣式；根節點是 specdesk 內建的 `View` widget（D107）。widget-core 和 Vue 要不要由 specdesk 提供同一個實例，是 M1。

## 2. manifest 的欄位

| 欄位 | 內容 | 依據 |
| --- | --- | --- |
| `interfaceVersion` | export interface 版本 `1.<minor>`；specdesk 拒絕不支援的 major，minor 只能加選用欄位 | D34 metadata；寫法沿用 Adapter Contract 的 `apiVersion` |
| `displayName`、`description` | 給人看的名稱和說明 | D34 metadata |
| `provenance` | `repository`、`commit`、`buildTool`（名稱和版本），選填 `dirty`、`builtAt` | D34 來源紀錄。`dirty` 是提案：沒有它，從 commit 追不回未 commit 的修改 |
| `runtime` | `renderer`（第一版固定 `vue`）、`entry`、`styles`、`requires`（widget-core、widget-vue、vue 的版本範圍）、`animation`、`reportsMissingMessages` | D41、D107、13 §4（D157）、D48；`requires` 的意思看 M1 |
| `widgets` | widget catalog，key 是 widget 類型（§2.1） | D34、D103、D105 |
| `tokens` | DTCG 2025.10 Format 的 token 檔清單 | D40 |
| `themes` | DTCG Resolver 文件、代表主題的 modifier 名稱、主題清單（`id` 等於 modifier 的 context 名稱）、預設主題 | D40、D52。取代 Adapter Contract 的 `themeSupport` 函式（推得：靜態 manifest 不能放函式） |
| `viewports` | `id`、`label`、`width`、`height`，選填 `deviceScaleFactor` | D34、D52；寫法沿用 uiux `workspace.json` 的 `viewports` |
| `designMd` | DESIGN.md 的路徑 | D34 |
| `assets` | 靜態資源的目錄或檔案；預覽只提供 `entry`、`styles` 和這裡列出的路徑 | D34、D101、13 §4 第 1 點 |

### 2.1 一個 widget 的 catalog

| 欄位 | 內容 | 依據 |
| --- | --- | --- |
| `description` | 這種 widget 是什麼 | D34 |
| `config` | config 的 JSON Schema | D34 |
| `slots` | 每個 slot 接受哪些 widget 類型、最少和最多幾個 | D34「子元素規則」 |
| `state` | Variant 可以覆寫的狀態的 JSON Schema | 推得：D108 的 Variant 只寫狀態差異，寫入時要能驗證 |
| `events` | 事件名稱、說明、payload 的 JSON Schema | D34、D105（Flow 和導覽只能引用宣告過的事件） |
| `methods` | 名稱、說明、參數和回傳 | D34 |
| `i18nFields` | config 裡放 i18n key 的位置（JSON Pointer） | D15、D34；取代 Adapter Contract 的 `catalog.widgets.<type>.i18n.fields` |
| `widgetRefFields` | config 裡放另一個 widget 的 ID 的位置 | 提案：widget-core 有 `WidgetRef`（查證 §2.1）；Widget ID 改成內部 ID 時，複製子樹和轉正要知道哪些 config 值要跟著換 |
| `assetFields` | config 裡放資源的位置和接受的 media type | 沿用 Adapter Contract 的 `assetFields` |
| `accessibility` | 這種 widget 共通的無障礙語意 | D34、D103 |
| `examples` | 至少一個範例：`name`、`source`（根節點是這種 widget 的 WidgetSource）、選填 `state`、`messages` | D34；G1 要求所有範例都能渲染（D38、D52） |
| `implementationReferences` | 產品裡對應的元件：`package`、`import`、`export` | D34、交接的 `widgets[].implementationReferences` |

## 3. 例子

```json
{
  "interfaceVersion": "1.0",
  "displayName": "Acme Console",
  "provenance": {
    "repository": "github.com/acme/console-design",
    "commit": "3f9c2ab",
    "buildTool": { "name": "@specdesk/ds-build", "version": "0.1.0" }
  },
  "runtime": {
    "renderer": "vue",
    "entry": "dist/specdesk/entry.js",
    "styles": ["dist/specdesk/style.css"],
    "requires": { "@deviltea/widget-core": "~0.4.1", "@deviltea/widget-vue": "~0.4.1", "vue": "^3.5.0" },
    "animation": { "disable": "root-attribute" }
  },
  "widgets": {
    "Table": {
      "description": "資料表格，每列可以編輯或刪除",
      "config": { "type": "object", "properties": { "rows": { "type": "array" } } },
      "slots": { "toolbar": { "accepts": ["Button"], "max": 5 } },
      "state": { "type": "object", "properties": { "loading": { "type": "boolean" } } },
      "events": {
        "rowDelete": {
          "description": "按下某一列的刪除按鈕",
          "payload": { "type": "object", "required": ["rowKey"], "properties": { "rowKey": { "type": "string" } } }
        }
      },
      "examples": [{ "name": "empty", "source": { "id": "t", "type": "Table", "config": { "rows": [] } } }]
    }
  },
  "tokens": ["tokens/base.tokens.json"],
  "themes": {
    "resolver": "tokens/themes.resolver.json",
    "modifier": "theme",
    "items": [{ "id": "light", "label": "Light" }, { "id": "dark", "label": "Dark" }]
  },
  "viewports": [{ "id": "desktop", "label": "FHD Desktop", "width": 1920, "height": 1080 }],
  "designMd": "DESIGN.md"
}
```

`@specdesk/ds-build` 是示意的名稱，還沒有這個工具。

## 4. 執行期那一半

伺服器不執行套件（D101），所以 manifest 之外，套件的 JS 只在 sandbox iframe 和 headless Chromium 裡執行。提案的 entry module：

```ts
export default {
  plugins,     // widget-core 的 plugin 陣列，類型要和 manifest 的 widgets 一一對應
  components,  // { [widgetType]: Vue 元件 }
  install,     // 選用：(app) => void，例如註冊 i18n 框架；取代 Adapter Contract 的 providers
}
```

- 推得：widget-vue 的 `createWidgetVueRenderer(system, build)` 綁定一個 `WidgetSystem`；根節點是 specdesk 內建的 `View` widget（D107），所以 iframe 裡要由 specdesk 把自己的根 widget 和套件的 plugin 組成同一個 System，再註冊兩邊的 Vue 元件。套件不能自己建 System 或 renderer。
- 推得：i18n 的接口照 D102，由根 widget 把 `{ locale, defaultLocale, messages }` 交給 `install` 註冊的 i18n 框架；missing 事件照 D48 是選用，manifest 用 `reportsMissingMessages` 宣告。
- 提案：關閉動畫的方式是根 widget 在根元素設定 `data-specdesk-animation="off"`，套件的樣式要照這個屬性關閉動畫和轉場。
- 啟動時 specdesk 比對 `plugins` 和 manifest 的 `widgets`：類型不一致就當成載入失敗，G1 不通過。這是 manifest 是否誠實的唯一執行期檢查；伺服器端看不到 plugin。

## 5. catalog 的格式和 docs-generator

- 選項 (a)：specdesk 自己的格式（本草稿）。config、狀態、payload 用 JSON Schema，伺服器可以直接驗證 View 的 config 和 Variant 的狀態。產製端用工具從 docs-generator 的 `ir.json` 和 `document.schema.json` 轉出來，補上 i18n、無障礙、範例和實作參照。
- 選項 (b)：manifest 直接放 `ir.json`，再加 specdesk 要的欄位。產製端少一步，但 export interface 就跟著 docs-generator 的 IR 版本（0.x）走，伺服器也要懂 docs-generator 的 Shape。
- 推得選 (a)：D30 說 export interface 由 specdesk 制定，D41 說 export interface 是 specdesk 修訂的契約；把一個 0.x 套件的內部 IR 當契約和這兩條不合。轉換工具屬於實作，放在產製套件的 skill 裡（D30「提供對應的 skill」）。
- 沒查證：`ir.json` 的 Shape 轉成 JSON Schema 會不會掉資訊。docs-generator 自己也輸出 `document.schema.json`，所以至少 config 的部分已經有現成的 JSON Schema。

## 6. 上傳時的靜態檢查

全部只讀檔案，不執行程式（D101）。檢查不通過的版本可以存進變更集，但驗證報告列出問題，G1 不通過（D38、D81）。

1. tarball 安全：不執行 npm 腳本、路徑不能跑出解壓目錄、不接受 symlink、檔案大小和數量有上限（13 §2，上限數值實作時定）。
2. `package.json` 的 `specdesk` 欄位存在，manifest 通過 schema。
3. manifest 提到的每個路徑都在 tarball 裡。
4. tokens 和 Resolver 通過 DTCG 2025.10 的格式檢查；`themes.items` 的每個 `id` 都是 Resolver 裡 `modifier` 的 context。
5. 每個 widget 的 JSON Schema 本身合法，不 `$ref` 到外部（推得：完全自給自足，13 §4 第 1 點）。
6. 每個範例的 `source` 通過結構檢查：節點只有 widget-core 的五個 key、`type` 在 catalog 裡、`config` 和 `state` 通過 schema、slot 的子元素符合 `slots` 的規則。
7. `i18nFields`、`widgetRefFields`、`assetFields` 的 JSON Pointer 都指到 config schema 裡存在的欄位。
8. 範例能不能真的渲染，要等 Chromium 裡的 G1 檢查（13 §6），不在上傳時做。

## 7. 要 owner 決定的：M1 widget-core 和 Vue 的實例

widget-core 規定一個應用程式只能載入一份 Core（widget repo 的 `packages/core/README.md:44`；`createWidgetSystem` 遇到另一份 Core 建的 plugin 會丟出 `foreign-plugin`），而根節點是 specdesk 的 widget。所以 iframe 裡的 widget-core、widget-vue 和 Vue，只能有一份。

1. **specdesk 提供（建議）**：specdesk 在 iframe 裡用 import map 提供 widget-core、widget-vue、Vue 各一份，套件建置時把它們標成 external。manifest 的 `runtime.requires` 宣告版本範圍，specdesk 不在範圍內就拒絕載入。好處：根 widget 的行為只有一份，套件小；壞處：specdesk 升級 widget-core 的 minor（0.x 的 minor 會 break）時，所有套件都要重新建置才能載入，要在升級時列出受影響的 Design System。
2. **套件自己打包**：套件把 widget-core、widget-vue、Vue 和 specdesk 發布的根 widget 一起打包。好處：specdesk 升級不影響已上傳的套件；壞處：根 widget 的版本跟著每個套件走，Review 釘選、Variant、導覽的行為可能因套件而不同；specdesk 要另外發布根 widget 的 npm 套件。

我的建議是 1：根 widget 是 specdesk 和套件之間的契約，只有一份才能保證證據和 Review 的行為一致；升級時要求重建，比各套件帶不同版本的根 widget 好處理。這題不依賴試寫規格的結果。

## 8. 和 D407 (2) 的關係

- `widgetRefFields` 不論 Widget ID 是不是內部 ID 都需要（驗證引用的 widget 存在）；內部 ID 時還用來在複製和轉正時換 ID。
- D445 定案：widget 的 `key` 放在節點的 `meta`，manifest 不受影響；範例的 `source` 也照同一個規則，`key` 放 `meta`（範例的 `id` 只在範例內有效，不必是 specdesk 配發的內部 ID）。
- 以 ID 定位的撰寫操作只用到 catalog 的 `config`、`slots`、`state`，和選哪一種撰寫操作無關。

## 9. 留到實作的

- 大小上限的數值（D116）。
- `implementationReferences` 要不要必填：D34 要第一版就有，但有些 widget（例如純版面）可能沒有對應的產品元件。草稿先選填，G1 是否要求留給實作時看 dogfood。
- tokens 的引用：widget 的 config 能不能直接引用 token（例如顏色），第一版不支援；套件內部怎麼用 tokens 由套件決定（D40）。
- 草圖 widget（D8、D52）不是上傳的套件，但可以用同一份 catalog 格式描述，當作 specdesk 自己的自我檢查。
