# M5：圖、路徑和分析

這些同步的 API 接受自己擁有的 `ValidatedDefinition`。
還沒驗證的草稿請用 `inspectDefinition` 做結構檢視。

## 圖和路徑查詢

```ts
getGraph(definition, 'control-flow')
getGraph(definition, 'decision-dependency')
getGraph(definition, 'data-dependency')
getPaths(definition, { scope: [], maxPaths: 1000 })
```

圖查詢回傳的宣告層級頂點和邊和結構檢視相同，包括沒用到的結構。
它們回傳獨立的複本，不是指向可變的內部圖資料的引用。

路徑報告依 case 的順序、最後是 fallback，列舉從 entry 到 result 的路徑。
它們保留 entry 邊和每條選到的邊的來源路徑，所以通往同一個節點的兩個
分支仍然分得開。終端和 result 運算式會回傳，不假設運算式是常數。
組合不會被攤平：`scope` 用絕對的來源路徑選一個宣告，預設是根。

`conditions` 陣列是引用來源的 DAG。每條路徑的 `condition`
是這個陣列的索引；`predicate` 用報告範圍裡的來源路徑引用原本的 predicate。
`all` 的運算元依序、用短路語意求值。每個 case 包含前面 case 的否定，
fallback 包含前面所有 case 的否定。條件是相對於宣告的合法輸入而言。
結構上的路徑不一定可行。路徑的終端、條件和運算式，就足以推導出決策表的
檢視，不需要另外的公開 API。

預設最多 1,000 條路徑；另外有內部的 work 上限保護大或深的列舉。
截斷時回傳 incomplete 的報告，附上已經產生的路徑。精確數量剛好等於
要求的上限時，只要列舉完成就是 complete。

## 有型別的分析查詢

```ts
const report = analyze(definition, {
	kind: 'reachability',
	targets: [
		{ path: ['nodes', 'discount'], invocationPath: [] },
		{ path: ['nodes', 'discount', 'cases', 0, 'condition'], invocationPath: [] },
		{ path: ['nodes', 'discount', 'cases', 0, 'then'], invocationPath: [] },
	],
})
```

`kind` 是 reachability、shadowing 或 assertion。每個選擇器都有
絕對的來源路徑和呼叫路徑，也就是外層 call 運算式來源路徑的有順序清單。
每個項目保留自己的判定結果和證據。格式錯誤的選擇器回傳查詢錯誤，
和證明不可達的目標分開。其他項目照樣保留。

reachability 支援宣告的呼叫、節點（包括 result 終端）、選到的 case 和
fallback 邊、測試過的 predicate（包括巢狀的 predicate），以及用到的 binding。
只在 assertion 裡用到的 call 不算進一般的 runtime 可達性。選到的 branch 和
它測試的條件是不同的目標。

shadowing 接受 case 的 `then` 路徑。如果一個 case 不可能被選到（UNSAT），
但在不考慮前面 case 的 guard 時，它的條件可以在某個可達節點上為 true，
這個 case 就是完全被遮蔽。條件本身就不可能成立、節點不可達，或部分被遮蔽
但仍然選得到的 case，都不算完全被遮蔽。反事實求值的錯誤不能證明條件符合。
witness 會用原本的求值和隔離的反事實 predicate 求值獨立重播。

assertion 目標指出一個 assertion 宣告和一次呼叫。根的 assertion
對根的合法輸入量化。巢狀的 assertion 對實際呼叫到選定那一處的根合法輸入
量化，不是對子宣告輸入的任意值量化。要獨立檢查子宣告時，在它的詞法相依
允許時，驗證它單獨的 definition。guard 和性質可以引用實際的 result 值。
沒有被呼叫的那一處沒有適用的輸入。全稱 assertion 空真地成立；存在
assertion 空真地違反。違反的存在 assertion 沒有單一的反例。用到的
assertion 發生錯誤時，產生 invalid 判定和診斷，不改變一般的執行。
適用性 witness 的重播會區分 guard 成功和 guard 發生錯誤。
適用性沒有定義或資源用完而無法下結論時，空真與否維持 unknown。

所有 witness 都包含根的輸入、輸出和終端值；目標的身分指出是哪一處。
reachability 的 witness 透過實際的 trace 事件重播；assertion 的 witness 和反例
在目標 frame 裡重播。

## 實作和資源行為

既有的符號 lowering 仍然和求值器分開。
需求 DAG 把啟動 guard 傳遞過巢狀的呼叫和 lazy binding 引用。
共用 binding 的啟動條件是實際需求的 OR，不是靜態走訪時第一個引用的 guard。
控制流的 guard 保留優先順序和 predicate 的短路。分析不攤平路徑，
也不公開 solver 的 IR。

reachability 一批只 lowering 一次。shadowing 和 assertion 的 lowering
每個目標各做一次，以隔離推測性的工作和只在 assertion 用到的需求。每個
solver 查詢的預設 work 預算和強制驗證相同。資源用完時產生 unknown；
其他項目確認的結論會保留。格式錯誤的選擇器讓報告變成 invalid；unknown
判定（或其他部分已有結論的一般 assertion 空真與否還沒解決）讓報告變成
incomplete。invalid 的 assertion 本身就是確定的發現。trace 重播的上限是
100,000 個事件，在這個上限內觀察不到 witness 目標時產生 unknown。

M5 的測試包括 200 個產生的布林圖和組合需求的比較，對照窮舉的 runtime
trace 和求值過的 assertion，另外還有精確十進位的 assertion、巢狀呼叫的
身分、共用 binding 的啟動、路徑的優先順序、shadowing 和 assertion 錯誤的重播。
