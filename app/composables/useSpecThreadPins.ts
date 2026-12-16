import { inject, provide, type InjectionKey } from 'vue'

/**
 * 語意規格節點上的留言 pin（11 §6「節點檢視的分層和兩種模式」〔共識：D435 (7)〕，27 §3，D357、D422）：頁面提供、節點檢視和例子表裡的
 * pin（`SpecThreadPin.vue`）讀。目標是整個節點（`row` 沒給）或例子表的一列。
 *
 * - `count`：還開著的（`open`、`ready`）留言串有幾串。整個節點照 D382 算進它例子列上的，一列只算那一列的。
 * - `open`：打開那個目標的留言串。
 * - `kinds`：哪些種類的節點能開留言串；其他種類不顯示 pin。
 */
export type SpecThreadPins = Readonly<{
	kinds: ReadonlySet<string>
	count: (row?: string) => number
	open: (row?: string) => void
}>

const KEY: InjectionKey<SpecThreadPins> = Symbol('specThreadPins')

export function provideSpecThreadPins(pins: SpecThreadPins): void {
	provide(KEY, pins)
}

/** 沒有頁面提供時（例如節點檢視單獨用在別處）是 undefined，pin 不顯示。 */
export function useSpecThreadPins(): SpecThreadPins | undefined {
	return inject(KEY, undefined)
}
