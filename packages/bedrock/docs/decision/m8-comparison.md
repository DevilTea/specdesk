# M8：行為比較

用 `compareDefinitions(before, after)` 比較兩個受信任、不可變的快照。
這個 API 是同步的，不修改任何一個快照，也不改 wire format。

## 契約

兩個 definition 宣告的輸入名稱和值域、輸出結構和值域都必須相同。
enum 成員的順序和 record 欄位的順序不重要。宣告的值域不同（包括 integer
和 number）就是不相容，不會悄悄投影到交集上。限制條件可以不同。

報告包含三個各自判定的義務，順序如下：

| Kind | witness 輸入是…… |
| --- | --- |
| `input-removed` | before 接受、after 拒絕 |
| `input-added` | before 拒絕、after 接受 |
| `output-changed` | 兩邊都接受，但產生語意上不同的輸出 |

每個結果是 `present`（附上具體的輸入和兩邊的求值結果）、
`absent`（證明沒有這種輸入）或 `unknown`（附上診斷）。

| 狀態 | 意思 |
| --- | --- |
| `equivalent` | 三個義務都是 absent |
| `different` | 至少一個義務是 present |
| `unknown` | 沒有已知的差異，至少一個義務沒有判定 |
| `incompatible` | 輸入或輸出值域的宣告不符 |
| `invalid` | 某個參數不是受信任、已驗證的 definition |

`complete` 表示三個問題都判定了。different 的報告可能是
incomplete；invalid 和 incompatible 的報告沒有義務，而且是 incomplete。
數值相等是精確的數學相等，不是寫法、標籤或 JSON 的同一性。
assertion、trace、終端和來源的身分，以及效能，都不在等價契約裡。

```ts
const first = createDefinition(beforeDraft)
const second = createDefinition(afterDraft)
if (first.valid && second.valid) {
	const report = compareDefinitions(first.data, second.data)
	for (const check of report.results) {
		if (check.verdict === 'present') {
			// 顯示具體的輸入和兩邊的求值結果。
			console.log(check.kind, check.witness)
		}
	}
	// 只有 report.status === 'equivalent' 證明三者都不存在。
}
```

## 推理和上限

符號後端依輸入名稱共用根變數，各自重新命名輔助變數，把兩邊的 lowering
取合取，再解每個義務。每個可滿足的結果都用具體的求值器獨立重播。
不可滿足在既有的 R0 符號模型裡就是證明。

只有在資源用完時，有限後端才窮舉列舉共用的 Boolean/enum 根乘積
（最多 10,000 組指派、2,000 萬個共用的求值 work 單位）。它不抽樣數值值域。
用完預算時保留已知的 witness，但沒有列舉完就不能證明不存在。
重播結果不符不會被備援蓋過。沒有公開的 solver 設定，也沒有外部 solver 相依套件。

## 驗證

- 獨立的 100 次性質比較，拿符號、有限和公開 API 的結果對照有限的決策 oracle。
- 數值門檻、表示方式相等、record 欄位、重新排序的根宣告和 enum、詞法組合、
  互相矛盾的接受契約、偽造的 handle、不相容的值域、incomplete 和不符的
  solver 結果。
- 釘住版本的 SpecDesk fixture 圖：反轉輸入宣告順序是等價的；
  修改過的 First Match 欄位和獨立的有限 oracle 一致。
- 打包後的使用端用另外驗證的複本測試公開的比較器，不只測同一個 handle 的捷徑。

做轉換的呼叫端還必須自己保留需要的 assertion 和表示方式的行為；
單靠語意比較不能確立這些性質。
