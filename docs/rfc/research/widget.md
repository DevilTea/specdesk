# 調查摘要：widget 套件（2026-11-18）

[← 索引](../README.md)

基準：widget `main`，0.2.0。路徑都相對於 `packages/core/src/`。唯讀調查。

## 核心概念

- **Plugin builder 的順序**：`createWidgetPlugin(type).description().interfaces<I>() → config? → slots? → structure? → state? → properties? → methods? → events? → done()`（`plugin.ts:944`）。
  - `registerDeps` 寫在每個 Property 和 Method 上；`emits` 寫在 Method 上。
  - 完成的 plugin 會被凍結；宣告錯誤時，在建構階段就丟出 `TypeError`。
- **價值契約**：`createWidgetValueContract(id)` 只是 `{id}`，Core 不檢查。
- **文件節點**：只允許 `id, type, config, slots, meta`，其他 key 會得到 `unexpected-widget-field`〔已接受：comment 19570150〕。深度上限約 85 層 widget。
- **Blueprint**：`createBlueprint` 不會丟出例外，回傳 `valid` 或 `invalid`；有效性是全有全無〔已接受：comment 19580432〕。
- **SourcePatch**：RFC 6902 子集（add、remove、replace、move、copy、test）。
- **`WidgetDocument`**：有 revision 和 `expectedRevision`，整批原子套用，可以訂閱變更（`document.ts:26-125`）。
- **診斷碼**：kebab-case，穩定；`message` 不屬於契約。

## 識別

- Widget ID 是任意字串，整棵樹內必須唯一；Core 不產生 ID，也不處理改名。
- 文件裡沒有參照型別：節點之間的關聯只存在 plugin 程式碼的 `registerDeps` 裡。
- SourcePatch 的路徑用陣列索引，所以位置會變動，不能當作穩定識別。

## 不執行 plugin 能取得的資訊

- `inspectPlugin`：type、description、capabilities、config schema（可選）、slot、state、property 名稱、event 名稱。
- `inspectBlueprint`：另外提供 Method 名稱、副作用旗標、依賴關係。
- **拿不到**：Method 參數和回傳型別、state／property 型別、event payload〔已接受：屬於另外的設計題，comment 19651801〕。
- 輸出不是可直接序列化的 JSON：直接 `JSON.stringify` 會遺失資料，uiux 和 widget-lab 都自己寫了投影。

## Vue renderer 與 Inspector

- `createWidgetVueRenderer` 要求每個 plugin 剛好對應一個元件。
- `useWidget(Plugin)` 依 plugin 的能力提供 config、state、properties、methods、診斷、emit 和 slot。
- **Inspector protocol 0.5**：
  - 唯讀；
  - 可以觀察 Blueprint 結構、runtime 的值、診斷和 DOM 幾何；
  - 看不到 config 的值和原始 source。

## 序列化與版本

- 沒有 canonical serializer；套用 patch 會改變 key 順序（`source-patch.ts:326-355`），host 寫入時必須正規化。
- 0.x 階段每個 minor 都可能 break；三個套件同版號發布；Core 只能載入一份。

## 對新工具的意義

- **正式 View IR**：用 `WidgetSource`、SourcePatch 和 `WidgetDocument`；錨點用 Widget ID。
- **草圖 widget**：可以做成一組寬鬆的內建 plugin，備註放在 `meta`，修改用 SourcePatch。
- **Widget 能力描述**：需要 Adapter 提供的 sidecar 補齊型別資訊。
