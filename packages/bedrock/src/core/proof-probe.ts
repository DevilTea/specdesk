// 證明成本的量測點，只給基準腳本用（tests/expression/proof-benchmark.mjs），不進公開的 API。沒有人裝上去時，平常的執行每次證明、每個節點只多看一次有沒有裝。

/** 一次搜尋（一個主張可能搜尋好幾次）做了多少。 */
export interface SearchStats {
	nodes: number
	cases: number
	work: number
	readonly variables: number
	/** 節點的多變數限制最多幾列。 */
	rows: number
	/** 拆了幾次 or、對幾次分數的變數分支。 */
	splits: number
	branches: number
	pivots: number
	/** `work` 裡用在 simplex 的部分；其餘是用界收緊。 */
	simplex: number
	/** 解完放鬆問題時，表裡最大的分子、分母（不算正負號）。 */
	largest: bigint
	/** 用完的是哪一維預算。 */
	exhausted?: 'nodes' | 'cases' | 'work'
}

/** 證明的幾個階段；`relax` 是 `solve` 裡面解放鬆問題的部分。 */
export type ProofPhase = 'ranges' | 'encode' | 'solve' | 'relax' | 'audit'

export interface ProofProbe {
	/** 開始一個階段；回傳的函式在結束時呼叫。時鐘由裝的人提供。 */
	readonly start: (phase: ProofPhase) => () => void
	readonly searched: (stats: SearchStats) => void
}

export const proofProbe: { current: ProofProbe | undefined } = { current: undefined }
