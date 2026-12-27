/** 會長大的整數陣列。狀態和邊有幾十萬、幾百萬個，用一般的陣列或物件記會多用好幾倍的記憶體。沒有寫過的是 0。 */
export class Integers {
	private data = new Int32Array(64)
	length = 0

	get(index: number): number {
		return index < this.length ? this.data[index]! : 0
	}

	set(index: number, value: number): void {
		if (index >= this.data.length) {
			const grown = new Int32Array(Math.max(index + 1, this.data.length * 2))
			grown.set(this.data)
			this.data = grown
		}
		this.data[index] = value
		if (index >= this.length)
			this.length = index + 1
	}

	push(value: number): void {
		this.set(this.length, value)
	}
}
