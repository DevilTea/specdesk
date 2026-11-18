# 13 Design System

[← 索引](../README.md)

## 1. 定位〔共識：方向，2026-11-18〕

- 畫正式 UI 之前，**必須先建立 Design System**，它是關卡 G1（見 [01 生命週期](../01-lifecycle.md)）。
- Design System 包含五類內容：**DESIGN.md、design tokens、widgets、主題、viewport**。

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
| widgets | Widget plugin、renderer、元件、catalog 補充資料 | 程式碼（kit） | Agent 直接改程式碼 |

- widgets 是程式碼，所以和其他內容的寫入方式不同：它們不經過 MCP 撰寫工具，而是直接改 kit 的程式碼，再由 kit build 驗證。這是 uiux 現有的規則。
- 內建的**草圖 widget**（見 [12 線框草圖](12-wireframes.md)）是工具內建的另一套 Design System，永遠可用，不受 G1 限制。

## 4. 生命週期〔草案〕

```text
建立中 ──(滿足 G1 條件)──► 可用 ──► 演進（每次修改都要做影響分析）
```

- **建立方式**：
  - 從工具提供的範本開始；
  - 或包裝既有的元件庫（例如某個 Vue 元件庫），寫一個 Adapter。
- **G1 條件（草案）**：
  - 至少一個 Adapter 能建置成功；
  - tokens 至少定義一個主題；
  - 至少定義一個 viewport；
  - DESIGN.md 存在。
- **演進時的影響**：Design System 改變時，列出受影響的正式 View，並標記哪些證據已經過期。例如：
  - 刪掉一個 widget：用到它的 View 會失效；
  - 改一個 token：所有正式證據都要重新擷取（P4 之後只剩每個 View 一組）。

## 5. 待討論

1. **tokens 的格式**：
   - (a) 繼續用 CSS custom properties：簡單，Web 直接可用。
   - (b) 改用 W3C Design Tokens Community Group（DTCG）的 JSON 格式，再由工具產生 CSS 變數和 DESIGN.md 的表格：不綁定 Web，主題用覆寫表達比較自然，也有現成的工具鏈。DTCG 規格目前的穩定狀態要再查證。
   - 我傾向 (b)，但要先確認 DTCG 的現況。
2. **一個 Workspace 能有幾套 Design System**？uiux 的 `product-kit.json` 已經有 `designSystems[]`。第一版建議只允許一套，加上內建的草圖 widget。
3. **viewport 和主題從 Workspace 設定搬進 Design System**：我建議搬。渲染情境（正式證據用哪個主題、哪個 viewport）仍然放在 Workspace 設定，只是引用 Design System 裡定義的值。
4. **widget 能力描述**：Handoff 需要的 Method 型別、event payload，widget-core 拿不到（見 [research/widget.md](../research/widget.md)）。要不要由 Design System 提供一份 catalog sidecar？這和 [18 交接](18-handoff.md) 一起討論。
5. **複製元件到產品**（`uiux components add`）在新工具裡還需要嗎？還是改由 Developer Agent 依 Handoff 的實作參照自己處理？
