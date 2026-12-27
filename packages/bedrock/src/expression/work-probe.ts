// 求值和編譯做了多少事的量測點，只給測試用，不進公開的 API。沒有人裝上去時，每次求值只多看一次有沒有裝。
//
// - 編譯過的求值器只算工作量的上界（compiled.ts），比原本的少就會漏看上限；只比結果看不出來，要直接比兩邊的 `work`。
// - 編譯的成本用次數量，不用時間。

export interface WorkProbe {
	/** 開始求值：原本的（evaluation.ts）和編譯過的都把自己的狀態交出來，求完之後看它的 `work`。 */
	readonly started?: (state: { readonly work: number }) => void
	/** 編譯了一個節點、算了一個 10 的次方（`amount` 位）、記住了一個輸入值。 */
	readonly counted?: (what: 'node' | 'power' | 'remembered', amount: number) => void
}

export const workProbe: { current: WorkProbe | undefined } = { current: undefined }
