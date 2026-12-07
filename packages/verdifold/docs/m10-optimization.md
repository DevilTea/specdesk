# M10：保守的最佳化

`optimizeDefinition(definition: ValidatedDefinition): OptimizationReport`
只處理沒有 call 的 definition。明確不支援組合：
需要時先呼叫 `flattenDefinition`。這樣可以避免在沒有另外的契約時，
改變呼叫層級的 assertion 或分析身分。

最佳化器保留所有宣告的根輸入和輸出值域、限制條件、binding 和 assertion。
數學上相等但表示方式不同的 result 運算式，它絕對不會正規化或合併。

支援的改寫：

- 改寫前後都修剪結構上不可達的節點；
- 摺疊精確的字面 predicate，包括布林的 junction 和成員資格；
- 移除已知為 false 的 case，並在第一個已知為 true 的 case 之後截斷；
- 移除結尾指向 fallback 的 case（不移除前面造成遮蔽的 case）；
- 收合沒有剩下任何 case 的 branch；
- 合併結構相同的 result 節點和 branch 子圖。

它依「相依的先處理」的順序處理 DAG，並保留共用。
改寫的構造方式保證輸出的表示完全不變：重用原本的 result 運算式，
合併用的 key 使用確切的序列化形式。保留的限制條件和 assertion 不會改寫。
所有候選圖都必須另外驗證，並由 M8 獨立證明等價。
失敗或證明不完整時，絕對不會提供候選的 handle。

complete 的結果包含 `data`、`provenance`（和 M9 相同的共用來源格式），
以及 `stats.beforeNodes`、`stats.afterNodes`。其他狀態和 M9 相同。
來源對照包含別名和收合的 branch，但不包含丟掉的不可達節點。
最佳化器不保留 trace 的身分，不保證執行時間會改善，也不保證得到全域最小的圖。
任何轉換都不會修改原本已驗證的快照。

## 範例

```ts
const result = optimizeDefinition(validated)
if (result.status === 'complete') {
	console.log(result.stats)
	evaluate(result.data, inputs)
}
```

一個 100 次的性質測試建構布林 DAG，把四組指派各自和獨立的 oracle 比較；
它也檢查節點數不會增加。回歸測試涵蓋有順序的遮蔽、精確的數值字面值、
記錄的來源別名、重複的子圖、assertion 和無效的 handle。
