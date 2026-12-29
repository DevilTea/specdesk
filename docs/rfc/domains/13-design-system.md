# 13 Design System〔已轉移、待同步：specdesk-spec 8be5811〕

[← 索引](../README.md)

## 1. 定位〔共識：見各條〕

- 畫正式 UI 之前，**必須先建立 Design System**，它是關卡 G1（見 [01 生命週期](../01-lifecycle.md)）〔共識：2026-11-18〕。
- Design System 包含五類內容：**DESIGN.md、design tokens、widgets、主題、viewport**〔共識：D14〕。
- **Design System 套件就是完整的 Design System**〔共識：D33〕：上面五類內容都包在套件裡。specdesk 只讀取、驗證和瀏覽套件，不撰寫 Design System。
- **用語**〔共識：D36〕：概念叫 Design System，上傳的單檔叫 Design System 套件，以 hash 識別的版本叫 Design System 版本。本章以下簡稱「套件」。「kit」只在引用 uiux 現況時出現。
- 內建的**草圖 widget**〔共識：D52〕（見 [12 線框草圖](12-wireframes.md)）是工具內建的另一套 Design System，永遠可用，不受 G1 限制。
- **多個 Design System**〔共識：D52，修訂 D37〕：Design System 是具名資源，有內部 ID，各自記錄目前使用的版本。一個 Workspace 可以有多個 Design System；每個 ~~Partition~~ 應用最多指定一個，多個應用可以共用同一個（D51）。內建的草圖 widget 所有應用都能用（2026-12-19 由 D475 修訂：Partition 改成應用）。
- **不複製元件到產品**〔共識：D39〕：不再提供 uiux 的 `uiux components add`；Developer Agent 依套件的實作參照使用產品元件。

## 2. Design System 套件〔共識：D30〕

- 套件是**單檔封裝**的，依照 specdesk 制定的 export interface 對接。
- 套件在 specdesk 之外產製，例如在產品 repo 或獨立的 repo 裡，由人指揮自己的 Agent 修改和建置。
- 第一版有兩種匯入方式：人在 Workbench 手動上傳，或由 Agent 透過 MCP 工具上傳。
- 服務收到後，用內容的 hash 當作內部的版本識別。
- specdesk 只負責使用套件，以及提供套件內容的瀏覽。
- 套件的規格和產製方式要有說明文件，並提供對應的 skill。
- **封裝格式**〔共識：D41〕：npm 套件的 tarball（`npm pack` 產生的 `.tgz`）。`package.json` 的 `specdesk` 欄位指向靜態 manifest。
  - 伺服器讀取 manifest、tokens、DESIGN.md 和範例時，絕對不執行任何上傳的程式碼，所以這些都必須是靜態檔。
  - JS、CSS 和資源檔分開放，方便以正確的 content type 從 sandbox origin 提供（見 §5）。
  - 解壓縮時要防範路徑穿越，並限制檔案大小。
  - 產製者用熟悉的工具就能打包；未來要支援從 npm registry 直接安裝時，格式不用改（列入 [backlog](../backlog.md)）。
- **export interface**〔共識：D41〕：以 uiux 的 Adapter Contract 修訂而來：依 D15 拿掉 RootShell 的 `t` Method 和 i18n 欄位綁定，加上 manifest 的 schema 和 §4 的限制。D107 之後，根節點改成 specdesk 內建的 `View` widget，套件不再提供 RootShell，只提供根層級的樣式（例如套用主題、背景）（見 [14](14-ui-spec.md) §2.2）。
- **存放位置**〔共識：D42〕：存進 Workspace 的 `design-systems/sha256/<hash>`，隨變更集 merge。
  - 每個 Design System 記錄自己目前使用的版本 hash，載入時驗證檔案內容和 hash 相符（D52）。
  - working tree 只保留目前被任何 Design System 引用的版本：切換版本的變更集同時刪掉不再被引用的舊檔，舊版本留在 Git 歷史裡。
  - 設定大小上限，超過就警告；第一版不用 Git LFS。
  - 大小有兩個上限〔共識：D549〕：偏大的套件只警告；解壓縮之後超過解壓縮的上限就拒絕上傳，不會存進 Git。檔案數超過上限時也拒絕〔共識：D579〕。

## 3. 套件的涵蓋範圍〔共識：D34、D35〕

### 3.1 第一版就要有

| 內容 | 為什麼 |
| --- | --- |
| Metadata：export interface 版本、套件名稱、顯示用的版本號 | hash 是身分，但人需要看得懂的名稱和版本；interface 版本用來判斷 specdesk 能不能載入 |
| 來源紀錄（provenance）：原始碼 repo、commit、建置工具版本 | 套件在 specdesk 之外建置後上傳，沒有這項就無法從 hash 追回原始碼 |
| Widget catalog：每個 widget 的 config schema、事件和 payload 型別、Method、子元素規則、哪些欄位放 i18n key、無障礙說明 | Agent 撰寫時要知道哪些 widget 和 config 合法；驗證和交接也需要。複合 widget 要為每個需要被引用的內部互動宣告事件，Flow 和導覽只能引用宣告過的事件（D105）；widget 類型共通的語意寫在這裡，不寫在各個 View（D103） |
| widget、renderer、樣式 | widget 的實作本身 |
| tokens、主題 | W3C DTCG 2025.10：tokens 用 Format 和 Color 模組，主題用 Resolver 模組（D40） |
| viewport 定義 | 正式證據用哪一組由所屬 ~~Partition~~ 應用選用（D52、D475，見 §3.4） |
| DESIGN.md | 設計原則、版面、字體、語氣，給人和 Agent 讀的視覺規格；整套視覺系統的政策（字級下限、色彩語意、對比、觸控目標）寫在這裡，不寫在各個 View（D103） |
| 套件自己的靜態資源：字型、圖示、圖片 | 必須包在檔案裡（見 §4） |
| 每個 widget 的範例設定（類似 Storybook 的 stories） | 瀏覽套件時直接渲染給人看；給 Agent 學習用法；當作 G1 的自我檢查 |
| 實作參照：每個 widget 對應產品裡的哪個元件（套件、import 路徑、元件名稱） | 交接的 `widgets[].implementationReferences` 需要它，Developer Agent 才知道要用哪個元件實作 |

### 3.2 之後再加

| 內容 | 用途 |
| --- | --- |
| 草圖 widget 的對應建議，例如 `sketch.Button` → `Button` | 草圖轉正時，Agent 替換 widget 有依據 |
| 版面範本（pattern），例如表單頁、列表頁 | 讓 Agent 有現成的組合可以用 |
| 每個 widget 的使用指南（適用與不適用的情況） | 比 DESIGN.md 更細的文件 |
| 第三方授權清單 | 字型和套件的授權 |

### 3.3 不放進套件

| 內容 | 歸屬 |
| --- | --- |
| View、Flow、語意規格 | 產品規格，不是 Design System |
| 產品文案的字典 | 見 [15 i18n](15-i18n.md) 和 open-questions B6 |
| 正式證據的渲染情境（用哪個 Locale、viewport、主題） | 所屬 ~~Partition~~ 應用選用（D52、D475） |

### 3.4 渲染情境

套件宣告它支援哪些 viewport 和主題；每個 ~~Partition~~ 應用從它所指定的 Design System 裡，選出正式證據要用的 viewport 集合和主題集合（D52），並從它~~所指定的字典~~用的字典裡選出 Locale 集合，預設只有預設 Locale，可以加選其他 Locale（D170、D549，見 [14](14-ui-spec.md) §4 第 1 點）。

2026-12-19 由 D475 修訂：Partition 改成應用。一個應用可以用多份字典時，哪一個是預設 Locale，第 2 階段 i18n 設計時定〔時機已定：D475〕；其他照上一段（2026-12-26 由 D549 縮小）。

## 4. export interface 必須規定的限制〔共識：D157〕

1. **完全自給自足**：不能從 CDN 或網路載入任何東西。這是 §5 sandbox 隔離的前提，也是證據能重現的前提。
2. **渲染要穩定**：提供關閉動畫的方式；接受 specdesk 指定的 Locale、主題和 viewport，讓正式證據每次擷取的結果都一樣。
3. **i18n 的接口**：套件裡的 renderer 要能從 specdesk 收到 Locale 和字典內容，也就是 View 所屬 ~~Partition 那份字典~~ 應用使用的字典所有 Locale 的原始資料，加上目前的 Locale 和預設 Locale：`{ locale, defaultLocale, messages }`（D53、D102；2026-12-19 由 D475 修訂：Partition 改成應用，多份字典組成的 Locale 集合（包括預設 Locale）照 §3.4）。renderer 可以選擇回報框架的 missing 事件（D48）。套件自己元件內建的文字（例如「關閉」按鈕）由套件自己的翻譯處理。
4. **widget-core、widget-vue、Vue 由 specdesk 提供**〔共識：D446〕：widget-core 規定一個應用程式只能有一份 Core，根 widget 又是 specdesk 的，所以套件不打包這三個套件，建置時標成 external；specdesk 在預覽 iframe 裡用 import map 從預覽資源路徑提供，這不算從網路載入（第 1 點）。manifest 宣告相容的版本範圍，不在範圍內的套件版本不載入；specdesk 升級時列出受影響的 Design System，由套件的維護者在自己的 repo 重新建置後上傳新版本。
5. **不支援的介面主版本**〔共識：D549〕：套件宣告的 export interface 主版本 specdesk 不支援時，存進變更集，但是不載入、檢查不通過，和其他不合格的套件一樣在驗證報告裡寫原因。

## 5. 執行套件程式碼的隔離〔共識：見各條〕

**現況**〔實作：uiux 1e82b6db，2026-11-19 查證〕：uiux 沒有隔離 kit 程式碼。

- Preview 的 iframe 指向 app 自己的 `preview` 路由，和 Workbench 同一個 origin，也沒有 `sandbox` 屬性（`app/components/workbench/PreviewCanvas.vue:769-776`、`app/composables/usePreviewSession.ts:503-519`）。
- uiux kit 的 JS、CSS、JSON 由 `/api/preview/runtime/<hash>/…` 提供，這三種類型刻意不加 sandbox 的 CSP，其他類型才加（`src/server/preview-runtime-http.ts:14,48`）。
- iframe 和 Workbench 之間用 `postMessage` 溝通，對象是 `window.location.origin`。

所以 kit 程式碼能以使用者的身分呼叫 `/api/*`。在 uiux，kit 是 repo 裡受信任的原始碼；D30 之後，任何有權限的成員或 Agent 都能上傳打包好的套件，這就變成真正的安全問題。

**做法**〔共識：D101〕：套件程式碼視為不可信，因為任何有權限的成員或 Agent 都能上傳，套件裡也可能帶著第三方依賴。原本的建議是「放到另一個 origin」，但同一台主機只換 port 仍然是同一個 site，cookie 照樣送出；換主機名稱又要多設定網域和 TLS。所以改成在同一個主機上隔離：

| 層次 | 做法 |
| --- | --- |
| 伺服器不執行套件 | 只讀取靜態 manifest（D41），不在 Node 裡載入套件程式碼。解開 tarball 時不執行任何 npm 腳本，檢查路徑以免寫到解壓目錄之外，並限制大小 |
| opaque origin | iframe 加上 `sandbox="allow-scripts"`，不給 `allow-same-origin`。預覽文件的 HTTP 回應也帶 `Content-Security-Policy: sandbox allow-scripts`，直接在分頁開啟預覽網址時同樣隔離。這種文件讀不到 Workbench 的 cookie、localStorage 和 DOM |
| CSP 限制連線 | 只能從預覽資源路徑載入 script、樣式、圖片、字型；`connect-src 'none'`；`form-action 'none'`、`frame-src 'none'`、`base-uri 'none'` |
| 預覽資源不靠 cookie | 套件檔案用短期的預覽憑證取得；API 拒絕 `Origin: null` 的請求，作為額外的一層防護 |
| 訊息通道 | Workbench 只接受來自那個 iframe 的訊息（檢查 `event.source`），驗證訊息格式和大小；iframe 只能送出定義好的訊息，例如渲染完成、尺寸、i18n 事件（D48）、預覽時的 widget 事件 |
| 伺服器端渲染 | 正式證據、G1 的範例渲染檢查、快照截圖都在 headless Chromium 裡載入同一份沙盒文件；每個工作用獨立的 browser context，沒有任何憑證，除了預覽資源以外的網路請求一律擋掉 |

- **殘餘風險**：sandbox 沒辦法禁止 iframe 自己導覽到外部網址，套件仍然可能透過網址把交給它的資料傳出去。緩解方式是只交給 renderer 渲染需要的最少資料：這個 View、所屬 ~~Partition~~ 應用的字典（D102、D475）、它引用的範例資料。部署文件要寫明這個風險。
- **列入 backlog**：可以另外設定專用的預覽主機名稱，給要求更嚴格的部署使用（見 [backlog](../backlog.md)）。

## 6. 生命週期〔共識：D157〕

```text
在 specdesk 之外建置 ──► 上傳到變更集 ──► 驗證 ──► 核准（D124）──► merge，成為目前使用的版本
```

- **G1 條件**〔共識：D38、D52、D475〕：以 ~~Partition~~ 應用為單位（2026-12-19 由 D475 修訂）。正式 View 只能用所屬 ~~Partition~~ 應用的 Design System 的 widget；那個 Design System 的目前版本要通過 manifest 驗證，而且所有範例都能渲染。只在應用有正式 View 時檢查：還沒有任何正式 View 時，Design System 目前不能用也不擋 merge〔共識：D549〕。根節點的內建 `View` 不屬於任何 Design System，不受這個條件限制〔共識：D579〕。
- **影響範圍**：切換某個 Design System 的版本，只影響指定它的 ~~Partition~~ 應用底下的 View（2026-12-19 由 D475 修訂：Partition 改成應用）。
- **審查**：切換 Design System 版本是一次變更集的變更。specdesk 比對新舊兩個 hash 的 manifest，列出 tokens、widget、主題、viewport 和 DESIGN.md 的差異，讓核准人看得懂這次切換改了什麼。
- **演進時的影響**〔共識：D161〕：套件是整包程式碼，從 manifest 看不出哪個 widget 的實作改了，所以不照 widget 逐一判斷：
  - 指定這個 Design System 的 ~~Partition~~ 應用底下，所有正式 View 都算受影響（2026-12-19 由 D475 修訂）（見 [21](../cross-cutting/21-relations.md) §5），照 D148 開一串 `ui` 分類的影響確認串，由一位有 `ui` 定案權限的成員確認一次即可；
  - manifest 差異列出的 widget 變動（新增、刪除、props 改變）標在清單上，作為檢查重點的提示；
  - 新版本刪掉一個 widget 時，用到它的 View 違反 G1 的不變式，列在驗證報告裡；要在同一個變更集修好才能 merge（D81），修好的 View 照 D149 算這個變更集改到的資源；
  - 新版本沒有應用選的 viewport 或主題時，照樣可以換版本，但是 merge 之前要改掉選擇，不會悄悄少拍一種〔共識：D549〕；
  - 這些 View 的證據都會過期（[14](14-ui-spec.md) §4 第 5 點，D159），確認的人可以對照重新擷取的證據檢查；
  - 指定這個 Design System 的 ~~Partition~~ 應用本身也算受影響（結構性引用，D147），另外開一串 `config` 分類的影響確認串（D172）；2026-12-19 由 D475 修訂：Partition 改成應用。D475 修訂 D172 只換主詞，這一串照舊用 `config` 分類〔推得：D172、D475〕；應用本身的寫入屬於哪個權限分類，跟著 [14](14-ui-spec.md) §2 的權限分類一起定；
  - 代價是範圍比較粗，好處是只需要確認一次。

## 7. uiux 目前的做法〔實作〕

這些東西在 uiux 裡分散在好幾個地方：

| 內容 | 目前位置 | 性質 |
| --- | --- | --- |
| DESIGN.md | repo 根目錄，規定在 `.spec/` 之外 | 人寫的視覺規格；token 表由腳本產生 |
| tokens | `.uiux/kit/src/tokens/tokens.css`（CSS custom properties） | 唯一的 token 來源；`pnpm design:tokens` 用它產生 DESIGN.md 的 token 表 |
| widgets | `.uiux/kit/src/ui/*.vue`（元件）+ `kit/adapters/reference.ts`（Adapter 把元件包成 Widget）+ `product-kit.json` | 程式碼；kit build 產生 `kit/dist/` |
| 主題 | `workspace.json` 的 `themes`（渲染情境的註冊表），加上 Adapter 的 `themeSupport` | Workspace 設定 |
| viewport | `workspace.json` 的 `viewports` | Workspace 設定 |
| 複製元件到產品 | `uiux components add` | CLI |

## 8. 問題紀錄

1. ~~**B12 隔離的具體做法**~~：見 §5（D101）。
2. 〔時機已定：D116〕**大小上限的數值**：在實作時決定（D116）。manifest schema 已定案，見 [research/p2-ds-manifest](../research/p2-ds-manifest.md) 和它的 JSON Schema〔共識：D448〕。（2026-12-18：由 D470 補充：manifest 宣告訊息語法，見 [15](15-i18n.md)。）

## 9. 參考資料〔背景〕

- W3C Design Tokens Community Group，Design Tokens Technical Reports 2025.10（2025-10-28 宣告穩定）：<https://www.designtokens.org/tr/2025.10/>
  - Format Module：<https://www.w3.org/community/reports/design-tokens/CG-FINAL-format-20251028/>
  - Resolver Module：<https://w3c.github.io/cg-reports/design-tokens/CG-FINAL-resolver-20251028/>
  - 注意：這是 Community Group 的 Final Report，不是 W3C Recommendation。
