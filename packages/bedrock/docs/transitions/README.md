# Transitions（`bedrock/transitions`）

給起點和「從這裡下一步可能怎麼走」，走過每一個狀態，回答四種主張：`invariant`、`reachability`、`recoverability`、`absence`。這裡不認得操作、Rule 或 Lifecycle（D344）：呼叫端把規格換成下面的輸入。語意照 [17 狀態模型](../../../../docs/rfc/domains/17-state-model.md) §2、§5.3 和 D570。

最重要的一條：**寧可說沒有查完，不能說錯成立或不成立**（D523）。

## 用法

```ts
import { checkTransitions, createTransitionGraph } from 'bedrock/transitions'

const graph = createTransitionGraph<number, string>({
	starts: [{ state: 0 }],
	next: stock => ({
		steps: [
			{ label: 'restock', to: stock + 1 },
			// 不知道通不通過的條件：可能做得到
			...(stock > 0 ? [{ label: 'sell', to: stock - 1, doubts: ['the approval is text only'] as const }] : []),
		],
	}),
	key: String,
}, { maxStates: 1000 })

checkTransitions(graph, { kind: 'invariant', assert: stock => stock < 3 })
// { status: 'fails', trace: { start: { state: 0 }, steps: [restock, restock, restock] }, … }
```

同一份 `graph` 可以問好幾條主張，每個狀態只問一次 `next`；`maxStates` 和 `stop` 是全部的主張共用的。

## 輸入

- **`starts`**：可能的起點。寫 `doubts` 是猜的，走得到的東西都只算可能。
- **`next(state)`** 回傳：
  - `steps`：每一步的 `label` 和走到的狀態 `to`。`doubts` 是「只是可能做得到」的原因，至少一個；沒寫就是確定做得到。
  - `{ lost: true, doubts }`：做了之後不知道會變成什麼。之後每一個條件都是不知道，所以碰到就不說成立。
  - `omitted`：還有別的走法，因為檢查的範圍沒有列出來，例如清單放不下。
- **`key(state)`**：相同的當成同一個狀態，後面的走法和每一個條件都要一樣。剛做的事有條件讀到時，要放進狀態。
- `next` 和條件要是純函式。邊不存 `label`，要印走法時再問一次 `next`；答案和上次不同時會丟出錯誤。
- **條件**：`(state) => true | false | { unknown: 原因 }`。
- **`applies`**：這個時刻要不要判斷，例如主張說的主體存在了沒有。主體還不存在、但是剛做的事說不出是對誰做的那一刻，`invariant`、`reachability` 也要判斷（D570 (6)）。
- **`limits`**：模型本身就沒有放進全部走法的原因，例如參數只試了幾個值。

## 結論

| `status` | 什麼時候 |
| --- | --- |
| `holds` | 可能的起點和步驟也都走過，沒有反例，沒有看到不知道的條件，也沒有走到 `lost`。`reachability` 是有一條確定的走法，走到 `assert` 確定成立 |
| `fails` | 確定的起點、確定的步驟，走到主張確定不成立的時刻；附最短的走法。`reachability`、`recoverability` 是連可能的路都沒有，而且沒有 `omitted` 和 `limits` |
| `undecided` | 其他。`reasons` 是全部的原因，`exhausted` 是用完哪一種預算，`possible` 是一條看不出結論的走法 |

- `recoverability` 的 `when`、`assert` 有些時刻是不知道沒有關係：從每一個 `when` 不是確定不成立的時刻，都有確定的路走到 `assert` 確定成立，就是成立。
- `absence` 每一刻先看 `until`，還在看才看 `never`，最後看 `after`；`after` 成立的那一刻看 `neverAtStart`。`trace.watchedFrom` 是從第幾個時刻開始看。
- **`vacuous`**：`subject` 是從來沒有要判斷的時刻，`premise` 是前提一次都不可能成立，`unsure` 是 `recoverability` 的 `when` 只有不知道。
- **呼叫端要自己看的**：成立只在列出來的範圍裡算數。有 `omitted` 時，碰不碰得到門檻（17 章 §5.1）、主體是做不到還是試得不夠（D570 (8)），這裡看不出來。

## 做法

分兩段，每個狀態只展開一次：先只從確定的起點走確定的步驟，照步數由少到多，所以第一個確定的反例是最短的；走完再走可能的。`absence` 走「狀態 × 有沒有在看」，`recoverability` 從終點倒著走，確定的路和可能的路各一次。

30 萬個狀態、300 萬條邊，展開加一條 `invariant` 約 2 秒 CPU，記憶體約 300 MB（`next` 很便宜時，2026-12-28 在開發機上量的）。

## 測試

- `check.unit.test.ts`：答案照 17 章手推的題目。
- `random.unit.test.ts`：每一種主張 4,000 個隨機小圖，兩種比法。一種是測試裡另外照定義直接算的答案；另一種把每一件不確定的事任意補成確定的，結論不能變。走法也逐步檢查是不是真的反例。
