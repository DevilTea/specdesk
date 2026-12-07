# Merifold 0.2.0 和 SpecDesk Lifecycle：邊界和評估

背景：[#112](https://github.com/DevilTea/deviltea-labs/issues/112) 列出 2026-12-02 的 SpecDesk Lifecycle spike 發現 merifold 0.1.0 缺少的功能。證據在 `research/specdesk-lifecycle-spike/`。SpecDesk 的決定 D234 原本把所有缺少的分析都放進 merifold。2026-12-02 owner 改為核准一條比較窄的邊界，SpecDesk 也跟著修改了 D234（specdesk `c0e4a90d`）。

## 邊界規則

這條規則沿用 #99 的工具職責隔離。一項分析至少符合下面一條，才放進 merifold：

1. 它需要 merifold 的內部：共用的預算、分解、計畫來源或真正 definition 的 registry。
2. 它依賴 merifold 擁有的 Config 引用語法。
3. 它修正 merifold 既有契約的一般性缺陷。

能用公開的圖 API（`getReachableTransitions`、`transition`、`getEnabledEvents`、`getObservables`、計畫 JSON）做出來的，都留在使用端。

## #112 每一項的結果

| #112 項目 | 負責 | 交付內容或理由 |
| --- | --- | --- |
| 不可分割的重新命名 | merifold | `renameConfig`，依規則 2（[驗證](merifold-rename.md)） |
| 考慮重新命名的比較和影響分析 | — | 不加新 API：先重新命名舊的 Config 再比較，或重新產生舊的計畫 |
| 新增成員時的 diff 和影響分析 | merifold | `alignment: 'project'`，依規則 3（[驗證](merifold-projected-alignment.md)） |
| 可選擇的覆蓋準則 | merifold | `coverage: { kind: 'effects' }`。適用規則 1，因為影響分析要以計畫來源把關（[驗證](merifold-effects-coverage.md)） |
| 摺疊（投影加上合併狀態）、refinement 一致性、隱藏事件 | SpecDesk | 可以從公開的可達轉移算出來。摺疊後的圖很小，trace inclusion 和邊的差異都是一般的自動機運算。`compareBehavior(abstract, refined)` 回傳 `root-kind` 是正確的，因為它不是 refinement 關係。spike 的原型：`lib/fold.mjs` |
| 事件的發起者，以及只用使用者無條件事件的脫離路徑 | SpecDesk | owner 決定 Config 維持不變，發起者的分類和「條件事件」屬於 SpecDesk。這是在公開的可達轉移上、限制在 SpecDesk 選定的事件集合裡的反向 BFS。spike 的原型：`lib/escape.mjs` |

## 評估過的項目

- **轉移的 metadata。** 依 owner 的決定，不加進 Config。`on` 的值仍然是目標字串。外部錨點用公開事件、`member=state` 或宣告的轉移（source、event）當 key。`renameConfig` 的 `changes` 清單列出每個改寫的位置，所以外部錨點可以在同一步更新。
- **Guard、計數器、時間、歷史。** 不加撰寫用的 helper。把 guard 編譯進 Config 的 helper 等於第二套撰寫語言，也會誘使人在 runtime 對資料 predicate 求值，這和純資料的 Config、單一排程器的不變量衝突。支援的模式就是 spike 用的那一套：具名的條件事件（例如 `approvalsSatisfied`、`pushRetryExhausted`），真假由 SpecDesk 的條件 Rule 或決策表決定（SpecDesk D232、D235）；guard 只負責擋住時，搭配自我迴圈。
- **數量沒有上限的對象**（每個衝突的資源、每個核准者）。這些留在整合層，做成具名的彙總事件，例如「最後一個衝突已解決」。Merifold 維持有限，沒有動態成員。

## 什麼時候重新評估

發生下面任一種情況時，重新評估要不要把摺疊或可控性分析搬進 merifold：

- 第二個使用端需要同樣的分析；
- Lifecycle 模型大到根的列舉處理不了，分析需要 merifold 的分解或共用的預算。

任一種都會符合規則 1，或證明這項分析是一般性的契約。
