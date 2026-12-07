# M9：驗證過的攤平

`flattenDefinition(definition: ValidatedDefinition): FlattenReport` 產生一個
另外驗證過、不可變的快照，裡面沒有決策 call，也沒有巢狀的 definition。
它不修改來源圖或 wire schema。

## 結果

- `complete`：`data` 是新的已驗證 handle，`method` 是 `finite` 或
  `symbolic`，`provenance` 包含去除重複的來源表，以及產生的節點對應到
  來源索引的表。
- `unsupported`：assertion 需要組合；不提供候選。
- `incomplete`：碰到資源上限、驗證沒有完成，或比較沒有結論；不提供候選。
- `proof-failed`：候選的驗證或行為等價失敗，或精確的有限重播不一致；
  不提供候選。
- `invalid`：參數不是受信任的已驗證 handle。

有限編譯器列舉可以窮舉的 boolean/enum 根乘積。
它把確切的輸出表示分組成 result 節點，重建接受集合，並在候選驗證和
語意比較之後，獨立重播每一組指派。數值字面值的標籤和寫法都會保留；
數學上相等的值不能當成可以互換的輸出 record。
它的來源是在接受的指派上觀察到的原始節點出現位置的聯集。符號編譯器
不做數值強制轉換，直接特化運算式和有順序的 guard，解析原本的詞法
call 目標，保留根的 DAG，並為有多個選項的結果建立本地的 branch。它的
來源是保守、靜態的貢獻來源出現位置集合（包括呼叫路徑），不是執行的證明。
兩種方法對應的都是產生的節點，不是改寫過的輸入限制條件或 assertion。

兩種方法都保留相同的宣告值域、沒有 call 的根 assertion，以及它們遞移
用到、沒有 call 的 binding。巢狀的 assertion 或依賴 call 的根 assertion
明確不支援。語意比較不涵蓋 assertion；保留這些運算式和它們的 binding
不變，加上確切的輸出和接受集合相同，就能推得 assertion 保留下來。
任何轉換都不宣稱保留原本 trace 的身分或成本。

根乘積在 10,000 組指派的上限內可以窮舉時，優先用有限編譯。
資源用完時可以退回符號特化，但已知的證明失敗絕對不會被蓋過。符號的
work 有上限（200 萬個計費單位）；有限求值使用共用的 2,000 萬 work 預算。
兩者都強制節點數以及候選和來源大小的上限（10,000 個節點、200 萬個
UTF-16 code unit）；有限的來源另外限制每組指派的 trace。結構快照和
solver 的上限仍然適用。大小和 work 的上限是保守的，不保證時間或記憶體。

## 範例

```ts
const created = createDefinition(source)
if (created.valid) {
	const report = flattenDefinition(created.data)
	if (report.status === 'complete') {
		evaluate(report.data, inputs)
		// 任一個產生的節點對應的來源節點出現位置：
		const origins = report.provenance.nodes[report.data.definition.entry]
			?.map(index => report.provenance.sources[index])
	}
}
```

攤平可能讓圖變大很多；它不是最佳化。
SpecDesk fixture 的實驗，以及有限特化和符號特化的差別，見[探索紀錄](m9-flattening-exploration.md)。
