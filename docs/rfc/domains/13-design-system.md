# 13 Design System

[← 索引](../README.md)

## 1. 定位〔共識：方向，2026-11-18〕

- 畫正式 UI 之前，**必須先建立 Design System**，它是關卡 G1（見 [01 生命週期](../01-lifecycle.md)）。
- Design System 包含五類內容：**DESIGN.md、design tokens、widgets、主題、viewport**。

## 1.1 kit 套件〔共識，2026-11-19，D30〕

- kit 是**單檔封裝**的套件，依照 specdesk 制定的 export interface 對接。
- kit 在 specdesk 之外產製。第一版有兩種匯入方式：人在 Workbench 手動上傳，或由 Agent 透過 MCP 工具上傳。
- 服務收到後，用內容的 hash 當作內部的版本識別。
- specdesk 只負責使用 kit，以及提供 kit 內容的瀏覽。
- kit 的規格和產製方式要有說明文件，並提供對應的 skill。

## 2. uiux 目前的做法〔實作〕

這些東西在 uiux 裡分散在好幾個地方，沒有一個統一的區塊：

| 內容 | 目前位置 | 性質 |
| --- | --- | --- |
| DESIGN.md | repo 根目錄，規定在 `.spec/` 之外 | 人寫的視覺規格；token 表由腳本產生 |
| tokens | `.uiux/kit/src/tokens/tokens.css`（CSS custom properties） | 唯一的 token 來源；`pnpm design:tokens` 用它產生 DESIGN.md 的 token 表 |
| widgets | `.uiux/kit/src/ui/*.vue`（元件）+ `kit/adapters/reference.ts`（Adapter 把元件包成 Widget）+ `product-kit.json` | 程式碼；kit build 產生 `kit/dist/` |
| 主題 | `workspace.json` 的 `themes`（渲染情境的註冊表），加上 Adapter 的 `themeSupport` | Workspace 設定 |
| viewport | `workspace.json` 的 `viewports` | Workspace 設定 |
| 複製元件到產品 | `uiux components add` | CLI |

問題〔推論〕：
- 主題和 viewport 本質上是設計決策（品牌有哪些主題、產品支援哪些斷點），卻放在 Workspace 設定裡。
- DESIGN.md 只是 repo 文件，不是工具管理的內容。
- tokens 用 CSS 寫，非 CSS 的 renderer（例如原生 App）就沒辦法直接使用。

## 3. 管理的內容〔草案〕

| 內容 | 用途 | 建議格式 | 誰寫 |
| --- | --- | --- | --- |
| DESIGN.md | 設計原則、版面、字體、語氣，給人和 Agent 讀的視覺規格 | Markdown；token 表由工具產生 | Agent 透過 MCP |
| tokens | 顏色、間距、字級、圓角、陰影等設計變數 | 〔待討論〕見 §5 | Agent 透過 MCP |
| 主題 | 一組 token 的覆寫值，例如 light、dark、高對比 | 和 tokens 同格式 | Agent 透過 MCP |
| viewport | 產品支援的畫面尺寸和斷點，Preview 和證據都依它渲染 | Design System 設定 | Agent 透過 MCP |
| widgets | Widget plugin、renderer、元件、catalog 補充資料 | kit 套件（單檔，D30） | 在 specdesk 之外產製，再上傳 |

- widgets 是程式碼，寫入方式和其他內容不同：kit 的原始碼和 build 都在 specdesk 之外，例如產品 repo 或獨立的 repo。人指揮自己的 Agent 修改、建置，再把產出的單檔上傳。uiux 原本「Agent 直接修改 Workspace 裡的 kit 原始碼」的規則不再適用。
- 上傳新的 kit 是一次變更集內的寫入，切換使用的 kit 版本同樣要核准並 merge〔草案，存放位置見 §5 第 7 點〕。
- 內建的**草圖 widget**（見 [12 線框草圖](12-wireframes.md)）是工具內建的另一套 Design System，永遠可用，不受 G1 限制。

## 4. 生命週期〔草案〕

```text
建立中 ──(滿足 G1 條件)──► 可用 ──► 演進（每次修改都要做影響分析）
```

- **建立方式**（都在 specdesk 之外進行，依 kit 規格和 skill 產製）：
  - 從工具提供的範本開始；
  - 或包裝既有的元件庫（例如某個 Vue 元件庫），寫一個 Adapter。
- **G1 條件（草案）**：
  - 至少一個已上傳、通過 export interface 驗證的 kit；
  - tokens 至少定義一個主題；
  - 至少定義一個 viewport；
  - DESIGN.md 存在。
- **演進時的影響**：Design System 改變時，列出受影響的正式 View，並標記哪些證據已經過期。例如：
  - 刪掉一個 widget：用到它的 View 會失效；
  - 改一個 token：所有正式證據都要重新擷取（P4 之後只剩每個 View 一組）。
  - 證據記錄擷取時使用的 kit hash；kit hash 改變，就能精確判斷哪些證據過期。

## 5. 待討論

1. **tokens 的格式**：
   - (a) 繼續用 CSS custom properties：簡單，Web 直接可用。
   - (b) 改用 W3C Design Tokens Community Group（DTCG）的 JSON 格式，再由工具產生 CSS 變數和 DESIGN.md 的表格：不綁定 Web，主題用覆寫表達比較自然，也有現成的工具鏈。DTCG 規格目前的穩定狀態要再查證。
   - 我傾向 (b)，但要先確認 DTCG 的現況。
2. **一個 Workspace 能有幾套 Design System**？uiux 的 `product-kit.json` 已經有 `designSystems[]`。第一版建議只允許一套，加上內建的草圖 widget。
3. **viewport 和主題從 Workspace 設定搬進 Design System**：我建議搬。渲染情境（正式證據用哪個主題、哪個 viewport）仍然放在 Workspace 設定，只是引用 Design System 裡定義的值。
4. **widget 能力描述**：Handoff 需要的 Method 型別、event payload，widget-core 拿不到（見 [research/widget.md](../research/widget.md)）。要不要由 Design System 提供一份 catalog sidecar？這和 [18 交接](18-handoff.md) 一起討論。
5. **複製元件到產品**（`uiux components add`）在新工具裡還需要嗎？還是改由 Developer Agent 依 Handoff 的實作參照自己處理？〔推論〕D30 之後，kit 原始碼本來就在 specdesk 之外、由產品團隊管理，這個指令可能不再需要。
6. **kit 的封裝格式和 export interface**：單一 ES module，還是封存檔（例如內含 manifest、JS、CSS 和資源檔的 `.tgz`）？export interface 要以 uiux 現有的 Adapter Contract 為基礎嗎？D15 之後，renderer 選用的 i18n 框架也包在 kit 裡。
7. **kit 檔案存在哪裡**：
   - (a) 存進 Workspace，以 hash 命名，例如 `kits/sha256/<hash>`，隨變更集 merge；任何人 clone 都拿得到，切換版本也經過核准。缺點是二進位檔會讓 repo 變大。
   - (b) 只存在服務端。缺點是換一台服務或重新 clone 就拿不到。
   - 我建議 (a)。
8. **kit 包含哪些內容**：widgets、renderer、樣式一定在 kit 裡。tokens、主題、DESIGN.md、viewport 是放在 kit 裡，還是由 specdesk 管理、kit 只引用？
9. **執行上傳程式碼的安全隔離**：kit 是會在 Workbench 和證據擷取的瀏覽器裡執行的程式碼。如果和 Workbench 同一個 origin，kit 就能讀取使用者的 session。需要用另一個 origin 的 sandbox iframe 隔離。uiux 現在怎麼隔離，要先查證。
