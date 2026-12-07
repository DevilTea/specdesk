# M4：強制驗證和已驗證的執行

同步的公開進入點是：

- `createDefinition(input: unknown): CreateDefinitionResult`
- `evaluate(definition: ValidatedDefinition, inputs: unknown): EvaluationResult`
- `trace(definition: ValidatedDefinition, inputs: unknown, traceLimit?: number): TraceResult`

既有的結構檢查仍然是第一道關卡。已驗證的 handle
擁有凍結的 definition 快照，靠私有的身分辨認，
不是靠結構相似、序列化的旗標，也不只是 TypeScript 的 brand。
未知和不合法的 definition 沒有 handle。求值器仍然和 solver 分開。
預設的 trace 上限是 10,000 個事件。

## 符號執行模型

predicate 有兩個 formula：true 和 false。兩個都不成立表示求值時
失敗，而不是布林的 false 值。建構有順序的合取、析取和成員資格測試時，
會傳遞前面運算元的需求。每次呼叫共用它的 lazy binding；需求不同的 call
各自得到獨立的符號輸出。

控制流的到達 guard 依拓樸順序傳遞，在匯合點合併。前面為 true 的
branch 條件會排除後面的 case。主體有定義，表示沒有可達的失敗 predicate
或終端。這樣即使每個終端都明顯合法，也不需要用 SAT 搜尋重新發現
完整的控制流。

全新的輸出有寬的純量值域。有 guard 的相等把它們接到實際成功的
終端值。它們不把失敗限制在宣告的輸出值域裡，否則會藏住收窄錯誤。
根輸出的相等和輔助 call 的相等分開，因為強制驗證要求的是根的完整性，
不是它具體回傳的值。

solver 檢查三個獨立的義務：

| 義務 | 查詢 | 要求的結果 |
| --- | --- | --- |
| 輸入契約在原始輸入上有定義 | true 和 false 都不成立 | UNSAT |
| 合法值域非空 | 契約為 true | SAT |
| 在合法輸入上完整執行 | 契約為 true 而且主體沒有定義 | UNSAT |

反例由獨立的求值器重播，並區分根的階段和巢狀呼叫的階段。重播結果不符時
回傳 unverified，除非已經確認了另一個違規。確認的違規優先於用完的預算。
一般的 assertion 不屬於強制驗證。

## 上限

lowering 預設上限是 100,000 個 work 單位；每個 solver 查詢上限是
2,000,000 個 work 單位。這些預算是內部的，不代表牆上時間的保證。
大或困難的圖可能維持 unverified；核心不會悄悄退回沒有檢查的求值。
公開 API 是同步的，不能注入 solver。之後可以改進搜尋演算法，
不必改變這份契約。

M4 的回歸測試拿產生的有限圖和獨立的求值器比較，
測試短路、巢狀 call 和輸出收窄、witness、預算用完和快照的身分。
理論層級的 oracle 另外見 [solver 的驗證](m4-solver.md)。
