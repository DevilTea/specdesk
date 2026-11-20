# 14 正式 UI 規格

[← 索引](../README.md)

## 1. 沿用 uiux 的模型〔已接受／實作〕

細節見 [research/uiux.md](../research/uiux.md)。

| 資源 | 內容 |
| --- | --- |
| View | RootShell 加 Widget 樹（widget-core 的 IR）、Variant（View 內以名稱識別的狀態組合）、View Spec |
| View Spec | `intent`、`entryConditions`、`interactionRules`、`constraints`、`accessibility`、`references`、`decisions`（全部是自由文字） |
| UX Flow | 步驟（指向 View 或 Variant）、轉場（由 `(widgetId, event)` 觸發） |

## 2. 新工具的變動〔草案〕

0. **View Spec 的 `decisions` 欄位移除**〔共識，2026-11-19，D76〕：Decision 改成 resolve 留言串時的紀錄，跟著留言串歸檔（見 [27 審查](../cross-cutting/27-review.md)）。
0. **Partition**〔共識，D51〕：每個 View 屬於一個 Partition；G1、字典、正式證據的渲染情境都依所屬 Partition 決定。

1. **`stage: exploration | formal`**：`formal` 的 View 必須使用所屬 Partition 的 Design System 的 widget（G1）。〔共識，2026-11-19，D63〕不再限制「只有人能把 `stage` 改成 `formal`」：權威來自 merge，`stage` 只標示這個 View 必須遵守 G1 的不變式。
2. **關聯取代 `requirements`**：`realizes`（實現 Rule、Feature）、`illustrates`（Flow 是某個 Scenario 的互動版本，取代不透明的 `scenarioRef`）、`invokes`（動作呼叫某個 API operation）。見 [21 關聯](../cross-cutting/21-relations.md)。
3. **View Spec 自由文字的過渡**：
   - 欄位先保留，新增 `{ "rule": <參照> }` 寫法，表示「這條互動就是那條 Rule」；
   - Agent 審查時找出和 Rule 重複的文字，建議改成引用；
   - 刪除或重新定義欄位，要等 Authority 設計核准之後。
4. **`feature` 標籤**：改用 `realizes` 指向 Feature，標籤只保留作顯示用途或移除。
5. **結構修改改用 SourcePatch**：uiux 現在的 `update_view_structure` 是整棵 IR 一起替換，新工具改成 patch。
6. **i18n 綁定**：只剩 `{ "$i18n": key, "params": … }`，翻譯交給 renderer（見 [15 i18n](15-i18n.md)）。同時啟用 i18n 模組時，正式 View 的 i18n 欄位必須用 key（D49）；每個 View 屬於一個 Partition，只能引用該 Partition 字典裡的 key（D51、D53）。
7. **範例資料**〔共識，2026-11-20，D91〕：Variant 可以引用範例資料，作為渲染時的資料，例如列表和表格的內容；預覽和正式證據都用它（見 [19](19-test-cases.md) §4）。

## 3. 生命週期〔草案〕

```text
exploration（草圖）──(轉正，Agent 在變更集裡執行)──► formal ──► 審查 ──► 已核准（merge 進目標分支）
```

## 4. 渲染證據

原本在 17 章，2026-11-19 併入本章（D32）；審查和決策紀錄移到 [27 審查](../cross-cutting/27-review.md)。

1. **沿用 #491**〔#491：已接受，未實作〕：每個 View 只要求一組正式渲染組合（Workspace 設定的 Locale、viewport、theme）。
2. **證據的 i18n**〔草案〕：Locale 切換交給 renderer 後，截圖本身就是翻譯後的畫面，不再另外存翻譯內容（見 [15 i18n](15-i18n.md)）。
3. **viewport 和主題**〔共識，D33、D52〕：定義由 Design System 套件宣告；正式渲染組合由 View 所屬的 Partition 選用（見 [13 Design System](13-design-system.md)）。
4. **儲存**〔共識，2026-11-19，D61〕：證據維持衍生資料，不進 Git；release 需要凍結時，由快照指令當場渲染（見 [28 Release 快照](../cross-cutting/28-release-snapshot.md)）。
5. **過期判斷**〔草案〕：證據記錄擷取時使用的 Design System 版本（D30）；版本改變，就能精確判斷哪些證據過期。

## 5. 待討論

1. View Spec 的哪些欄位真正屬於 UI 規格（版面、互動細節、無障礙設計），哪些其實是語意 Rule？這需要拿 dogfood 的 372 條 `interactionRules` 實際分類一次再決定。
2. `entryConditions` 和 Scenario 的 `Given` 重疊，要不要也提供引用的寫法？
3. 證據要不要擴充到語意規格？例如 Scenario 對應的 Flow 擷取。
