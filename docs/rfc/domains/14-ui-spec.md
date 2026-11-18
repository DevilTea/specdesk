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

1. **`stage: exploration | formal`**：`formal` 的 View 必須使用 Design System 的 widget（G1）；只有人能把 `stage` 改成 `formal`。
2. **關聯取代 `requirements`**：`realizes`（實現 Rule、Feature）、`illustrates`（Flow 是某個 Scenario 的互動版本，取代不透明的 `scenarioRef`）、`invokes`（動作呼叫某個 API operation）。見 [21 關聯](../cross-cutting/21-relations.md)。
3. **View Spec 自由文字的過渡**：
   - 欄位先保留，新增 `{ "rule": <參照> }` 寫法，表示「這條互動就是那條 Rule」；
   - Agent 審查時找出和 Rule 重複的文字，建議改成引用；
   - 刪除或重新定義欄位，要等 Authority 設計核准之後。
4. **`feature` 標籤**：改用 `realizes` 指向 Feature，標籤只保留作顯示用途或移除。
5. **結構修改改用 SourcePatch**：uiux 現在的 `update_view_structure` 是整棵 IR 一起替換，新工具改成 patch。
6. **i18n 綁定**：只剩 `{ "$i18n": key, "params": … }`，翻譯交給 renderer（見 [15 i18n](15-i18n.md)）。

## 3. 生命週期〔草案〕

```text
exploration（草圖）──(轉正，人)──► formal ──► 審查 ──► 已核准（進入預設分支）
```

## 4. 待討論

1. View Spec 的哪些欄位真正屬於 UI 規格（版面、互動細節、無障礙設計），哪些其實是語意 Rule？這需要拿 dogfood 的 372 條 `interactionRules` 實際分類一次再決定。
2. `entryConditions` 和 Scenario 的 `Given` 重疊，要不要也提供引用的寫法？
