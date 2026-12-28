# Merifold（`bedrock/lifecycle`）

> 只提供 ESM 的套件。

依 D310，原本的 `@deviltea/merifold` 併進 private 套件 `bedrock`，從 `bedrock/lifecycle`、`bedrock/lifecycle/vue`、`bedrock/lifecycle/schema.json` 匯入，不發布到 npm。行為照舊；公開名稱依 D311 加上模組前綴（例如 `define` 改成 `defineLifecycle`、`createRuntime` 改成 `createLifecycleRuntime`，對照表見 `docs/packages/bedrock-inventory.md` 第 6 節），下面的範例已經是新名稱；npm 上既有的 `@deviltea/merifold` 版本（到 0.2.0）照舊留著，不再發布新版。

## 概覽

Merifold 是可以組合的引擎，用來建模、驗證和執行有限的行為規格。只提供 ESM 的 Core 沒有任何 runtime 相依套件。整個模型要先定義、驗證完，才能建立 runtime。多個 runtime 實例共用一份私有、已驗證的模型，不共用可變的狀態。

> Merifold 接替舊的 Tiny State Machine 套件，API 不相容。升級前先看遷移指南。

## 安裝

在這個 repo 的 workspace 裡用 `"bedrock": "workspace:*"` 相依。

## 單獨的 FSM

```ts
import { assertValidLifecycle, createLifecycleRuntime, defineLifecycle } from 'bedrock/lifecycle'

const definition = defineLifecycle({
	kind: 'fsm',
	id: 'download',
	initial: 'idle',
	states: {
		idle: { on: { start: 'working' } },
		working: { on: { finish: 'done' } },
		done: { type: 'final' },
	},
	emits: { completed: { target: 'done' } },
})
assertValidLifecycle(definition)

const runtime = createLifecycleRuntime(definition)
const stop = runtime.onTransition({ event: 'finish' }, ({ transition, signals, send }) => {
	console.log(transition.target.download) // 'done'
	console.log(signals) // ['completed']
	console.log(send) // null
})

runtime.send('start')
runtime.send('finish')
console.log(runtime.currentState) // { download: 'done' }
console.log(runtime.isFinal) // true

stop()
runtime.destroy()
```

每個模型都有非空字串的 `id`，`kind` 是 `fsm` 或 `composition`。FSM 是扁平的：一個初始狀態、一份非空的狀態表，每個狀態有一份「事件對應目標」的表。`type: 'final'` 的狀態沒有往外的邊。事件是字串，不帶 payload。signal 是事先宣告的名稱，只在實際比對成功的轉移（包括自我轉移）發生時送出。`emits` 裡 FSM 的 signal 選擇器至少要有 source、event、target 其中一項，多項之間是 AND。

## Composition

composition 用 `defs` 裡宣告的名稱引用其他模型來組合。即使好幾個成員引用同一個宣告，每個成員也各有獨立的狀態。composition 的公開事件對應到直接成員的事件；它的路由把成員的 signal 接到成員的事件。廣播和跨層定址成員都不會隱含發生。

```ts
import { assertValidLifecycle, createLifecycleRuntime, defineLifecycle } from 'bedrock/lifecycle'

const task = {
	kind: 'fsm',
	id: 'task',
	initial: 'idle',
	states: {
		idle: { on: { run: 'done' } },
		done: { type: 'final' },
	},
	emits: { completed: { target: 'done' } },
} as const

const definition = defineLifecycle({
	kind: 'composition',
	id: 'pipeline',
	defs: { task },
	members: { first: 'task', second: 'task' },
	events: { run: [{ member: 'first', event: 'run' }] },
	routes: [{
		from: { member: 'first', signal: 'completed' },
		to: [{ member: 'second', event: 'run' }],
	}],
	finalMembers: ['first', 'second'],
	emits: { completed: { final: true } },
})
assertValidLifecycle(definition)
const runtime = createLifecycleRuntime(definition)

runtime.onTransition(({ transition, signals, trace }) => {
	console.log(transition.target) // { first: 'done', second: 'done' }
	console.log(signals) // ['completed']
	console.log(trace.length) // 2 個 microstep
})
runtime.send('run')
```

- `defs` 放原始的 FSM 或 Composition config，不是 LifecycleDefinition 包裝。成員用字串引用宣告的 key。LifecycleDefinition 的 ID、宣告的 key 和成員的 key 彼此獨立。
- 宣告的查找是詞法範圍：內層的宣告遮蔽外層的同名宣告，可以先引用後宣告，被引用的 composition 在它自己宣告的位置解析自己的成員。宣告之間的相依循環不合法；FSM 狀態之間的循環合法。
- `events` 把每個公開事件對應到非空的成員目的地陣列。所有目的地都可用時，這個公開事件才可用。
- `routes` 把直接成員的公開 signal 對應到非空的目的地陣列。預設是必要投遞。標了 `optional: true` 的目的地不可用時會略過，但選用投遞不會掩蓋無效的引用、衝突或不終止。
- `emits` 轉發一個指名的成員 signal，或用 `{ final: true }` 宣告完成 signal。signal 保留出現的次數。初始快照不送出 signal。
- 有 `finalMembers` 時，它列出不重複、有完成契約的直接成員。內部的 macrostep 完整跑完之後，列出的成員全部是 final，composition 才是 final。沒有這份清單就沒有 composition 的 final 契約。
- composition 是 final 之後，不再接受任何公開事件，沒有列進 `finalMembers` 的成員還有可用的事件也一樣。完成 signal（`{ final: true }`）在這個 macrostep 的路由全部跑完之後才判斷和送出，所以只會送一次。

macrostep 是一個根事件引起的全部行為。它的 microstep 是同步的批次：每個批次都在同一份批次開始前的快照上判斷可用性，略過不可用的選用目的地；同一個成員剩下不只一個事件時，整批拒絕。子 composition 先跑完自己的 macrostep，它的公開 signal 才會到達父層。signal 路由到下一個批次。沒有隱含的優先順序，也不會去除重複。不終止的連鎖、可達的必要投遞失敗和可達的衝突，都在 definition 驗證時拒絕，不會藏在 `can()` 後面。

根 FSM 的快照把狀態包在模型 ID 底下；根 composition 的快照用成員的 key，一路遞迴。子 FSM 的 trace 用那個 FSM 自己的 ID，外層 composition 的快照則用成員的 key。

## LifecycleDefinition、診斷和驗證

```ts
import { createLifecycleRuntime, defineLifecycle } from 'bedrock/lifecycle'

const input: unknown = JSON.parse(jsonText)
const definition = defineLifecycle(input)
if (definition.valid) {
	const runtime = createLifecycleRuntime(definition)
	console.log(runtime.currentState)
}
else {
	console.error(definition.diagnostics, definition.statistics)
}
```

`defineLifecycle(input, options?)` 接受有型別的字面值，也接受 unknown 的輸入，回傳 discriminated union `LifecycleDefinition<C>`。只有完整、成功的驗證才會產生真正的 `ValidLifecycleDefinition<C>`。所有宣告的模型（包括沒用到的宣告）都會分別驗證：先探索它們可達的公開事件路徑，再驗證父層的協作。valid definition 裡有不可變的原始 config 資料、診斷和統計。invalid definition 把原始輸入保留成 unknown。複製品、反序列化出來的包裝，以及另一個套件實例產生的包裝，都不能建立 runtime；要持久保存的是 config 資料，之後再呼叫一次 `defineLifecycle`。

診斷有 `code`、`severity`、`message` 和由字串片段組成的 `path`。行為錯誤附上模型內的反例：公開事件序列和失敗的 frame，包括宣告和成員的路徑、來源快照和進行中的快照、待處理的事件和部分 trace。廣度優先探索在探索過的模型裡找到最短的公開事件反例，但內部的 microstep 序列不一定最短。

| Severity | 意思 |
| --- | --- |
| `error` | 已知的結構、引用或行為契約違規 |
| `incomplete` | 必要的驗證沒辦法在上限內完成；不允許執行 |
| `warning` | 已驗證的觀察，例如不可達的狀態、沒用到的宣告、不可用的事件、不是 final 的 dead end 或沒用到的路由；不影響執行 |

`DefineLifecycleOptions.validation` 接受部分的 `LifecycleValidationLimits`：`maxWork`、`maxDataNodes`、`maxDepth`、`maxSnapshots`、`maxTransitions` 和 `maxMacrostepWork`。這些上限由編譯和所有宣告的模型共用，另外每個完整的 macrostep 還有自己的上限。用更大、合適的預算重試，可能讓 incomplete 的 definition 完成驗證，但不會讓真正的違規變成合法。值必須是非負的安全整數；depth 最多 128。統計回報完整或部分的狀態、資料節點數、編譯和驗證過的模型數、`materializedSnapshots`（所有宣告的模型保留的可達索引項目，加上為了診斷額外立即建立的快照）、`exploredTransitions`（求值過的可用 macrostep）、work，以及觀察到的最大 macrostep work。work 單位是實作內部的計數，不保證牆上時間、heap 或 sandbox。校準過的預設值是 10,000,000 個 work 單位、100,000 個資料節點、depth 128、50,000 個快照、250,000 個轉移，以及每個 macrostep 250,000 個 work 單位。第一個用完的上限會停止驗證。`maxSnapshots` 和 `maxTransitions` 限制的是驗證實際的計數，不是圖在邏輯上的大小。安全的時候，引擎會自動對比較大的獨立乘積使用精確的相依分解，否則用明確的廣度優先探索。共用的事件和路由會把參與的成員綁在一起；有 final 閘門的 composition 改用明確探索。兩種做法都會驗證每個宣告的模型和完整的可達行為。資源計數描述實際的演算法，不保證是邏輯圖的下界。量測到的取捨和可重現的 benchmark 見[驗證報告](https://github.com/DevilTea/specdesk/blob/main/packages/bedrock/docs/lifecycle/verification/tiny-state-machine-composition.md)。

發布的 draft-07 JSON Schema 在 `bedrock/lifecycle/schema.json`，它驗證遞迴的 LifecycleConfig 結構，不驗證引用、可達性或行為。LifecycleConfig 資料要和 JSON 相容：一般物件或 null prototype 物件、密集陣列、有限的數字、字串、布林值和 null。明確的 undefined、accessor、不可列舉的自有欄位、symbol、循環和特殊物件都會被拒絕。LifecycleConfig 和狀態的 metadata 會保留；路由和選擇器的結構不接受未知欄位。這不是給不受信任的 JavaScript proxy 用的 sandbox。

## 純函式的圖 API

所有查詢都要求真正的 valid definition。以快照為參數的查詢要求快照完整、已知而且可達，比較的是值，不是物件的同一性。`LifecycleSnapshotError.code` 分成 `INVALID_SNAPSHOT`、`UNKNOWN_STATE` 和 `UNREACHABLE_SNAPSHOT`。

| 函式 | 結果 |
| --- | --- |
| `getInitialState(definition)` | 初始快照 |
| `getEnabledEvents(definition, state)` | 可用公開事件的唯讀陣列 |
| `getObservables(definition, state)` | 唯讀的具名布林觀察值 |
| `isFinalState(definition, state)` | 是否完成 |
| `transition(definition, state, event)` | 完整的 macrostep 結果；事件不可用時是 undefined |
| `getReachableStateCount(definition)` | 從根可達的快照的精確數量（`bigint`），不需要列舉 |
| `getReachableStates(definition)` | 從根可達的快照（包括初始快照）的 iterable |
| `getReachableTransitions(definition)` | 根上可用的 macrostep 結果的 iterable |
| `getFinalStates(definition)` | 可達的 final 快照的 iterable |
| `getDeadEndStates(definition)` | 可達、不是 final、沒有可用事件的快照的 iterable |
| `getDeclaredStates(fsmDefinition)` | FSM 宣告的狀態 key（包括不可達的）的唯讀陣列 |
| `getDeclaredTransitions(fsmDefinition)` | FSM 宣告的 source、event、target 三元組的唯讀陣列 |
| `getUnreachableStates(fsmDefinition)` | FSM 宣告但不可達的狀態 key 的唯讀陣列 |

可達性查詢依廣度優先的發現順序走已驗證的索引。宣告層級的 FSM 分析用排序過的 key；這個順序不是執行的優先順序。大的可達結果是 lazy 的 iterable。分解過的索引保留精確的可達性和廣度優先的發現順序，不需要保留整個笛卡兒積。列舉的成本仍然和輸出量成正比，可能需要很大的 frontier；圖很大時改用數量查詢（用 JSON 傳輸時轉成十進位字串）或只取有限的前綴，不要整個展開。快照相等是比值；不要依賴重複查詢回傳同一個物件。模型不保留完整的轉移表，也不列舉 composition 不可達的笛卡兒積。純函式查詢不會修改 runtime，也不會呼叫 observer。

## 宣告式 assertion

任何 FSM 或 Composition 都可以加上選用的 `assertions` 表，宣告具名的驗證義務，不改變轉移的語意。例如：

```ts
import { assertValidLifecycle, defineLifecycle, verifyLifecycleAssertions } from 'bedrock/lifecycle'

const config = {
	kind: 'fsm',
	id: 'attempt',
	initial: 'running',
	states: {
		running: { on: { cancel: 'cancelled', finish: 'completed' } },
		cancelled: { on: { staleCompletion: 'cancelled' } },
		completed: { type: 'final' },
	},
	assertions: {
		preserveCancellation: {
			kind: 'transition',
			event: 'staleCompletion',
			when: { kind: 'state', is: 'cancelled' },
			assert: { kind: 'unchanged' },
		},
		canComplete: {
			kind: 'reachability',
			assert: { kind: 'final' },
		},
	},
} as const

const definition = defineLifecycle(config)
assertValidLifecycle(definition)
const report = verifyLifecycleAssertions(definition)
```

`defineLifecycle()` 檢查 assertion 的結構和每一個引用（包括短路的分支），輸入無效時給 `INVALID_ASSERTION` 診斷。它不證明命題本身。`verifyLifecycleAssertions()` 要求真正的 valid definition，對每個有 assertion 的宣告在它原本的詞法範圍驗證一次，沒用到的宣告也一樣。它不修改 definition，不改變事件的可用性；義務不成立時也不阻止建立 runtime。

| LifecycleAssertion kind | 量化方式 |
| --- | --- |
| `invariant` | 所有可達的已提交快照（包括初始快照）裡，符合選用的快照 predicate `when` 的，都必須滿足 `assert`。 |
| `transition` | 選用的公開事件 `event`（省略時是所有事件）所有可用的 macrostep 裡，來源符合選用的 `when` 的，都必須滿足 `assert`。`assert` 裡的快照 predicate 看的是目標快照。 |
| `reachability` | 至少一個可達的已提交快照滿足 `assert`；沒有 `when` 欄位。 |
| `recoverability` | 從每個符合選用的 `when`、可達的已提交快照出發，都有某個合法、有限的後續走到 `assert`；有選用的 `within` 時，要在這麼多個 macrostep 內走到。 |
| `response` | 從每個符合條件、可達的已提交快照出發，每一條極大的合法後續都要在必填的 `within` 個 macrostep 內走到 `assert`。 |

predicate 是格式固定的 JSON 物件。選用的 `member` 選一個直接成員；省略時選宣告本身。它是字面的 key，不是用點分隔的路徑。

| Predicate | 欄位和語意 |
| --- | --- |
| `state` | `is: string`、選用的 `member`；選到的模型必須是 FSM，而且這個狀態必須有宣告。 |
| `final` | 選用的 `member`；選到的模型必須有完成契約。 |
| `enabled` | `event: string`、選用的 `member`；選到的模型必須宣告這個公開事件。成員的可用性只就那個成員本身而言，不保證父層會路由或公開這個事件。沒有 `member` 時，在 assertion 裡被 `allowTransition` 濾掉的事件不算可用（見下）。 |
| `deadEnd` | 選用的 `member`；選到的模型不是 final，而且沒有可用的公開事件。沒有 `member` 時，在 assertion 裡可用的事件全部被 `allowTransition` 濾掉也算（見下）。 |
| `observable` | `name: string`、選用的 `member`；選到的模型宣告的具名布林 export。 |
| `signal` | 只用在 transition assertion；`signal: string` 必須是這個宣告的公開 signal。選用的非負安全整數 `count` 指定確切的次數（包括零）；沒有 `count` 時要求至少一次。 |
| `unchanged` | 只用在 transition assertion；選用的 `member`。依值比較來源和目標快照。最後的快照沒變時，內部仍可能發生轉移。 |
| `all`、`any` | `of`：非空的 predicate 陣列。 |
| `not` | `of`：一個 predicate。 |
| `implies` | `if`、`then`：predicate，解讀成實質蘊含。 |

巢狀的 composition 除了 final、可用性、dead end 的觀察和快照淨相等之外，還可以公開具名的布林觀察值。本地的 assertion 用宣告自己單獨的完整圖；父層的 assertion 觀察父層實際可達的協作。沒有 callback、context、microstep predicate、任意的歷史運算子、牆上時間的期限或公平性假設。這驗證的是有限模型，不是外部的 UI、網路或業務資料實作。

未來狀態的義務只在觸發點判斷 `when`，之後不需要一直成立。目標可能一開始就成立（零步）。上界是非負的安全整數，計算所有已提交的公開 macrostep，包括自我轉移和無關的獨立事件，不計內部的 microstep，也不是秒數。對 response 來說，在目標之前結束的極大路徑（包括 final 或不是 final 的 dead end）算失敗；避開目標的循環可以把整個上界用完。模型不假設可用的事件真的會被送出。

`verifyLifecycleAssertions(definition, { analysis: { maxWork, maxSnapshots, maxTransitions } })` 接受選用的部分上限（預設 10,000,000、50,000、250,000）。所有宣告、assertion 和獨立的分析案例共用這些上限。每個求值的 macrostep 都用原本驗證過的引擎和它量測過的上限。計數的是實際發現的分析代表和求值過的邊（不同 assertion 之間重複的也算），不是邏輯上的覆蓋，也不是牆上時間。每個結果都有宣告內的 assertion `path`、`kind` 和 `status`：

- `pass`、`fail` 是確定的結論。invariant 和 transition 失敗時附上最短的公開事件 witness，以及違規的快照或 source、event、target 和公開 signal。reachability 成功時附上最短的 witness；reachability 失敗時不會捏造反例。recoverability 失敗時回報走到違規快照的最短前綴，以及 `minimumSteps`（精確的最短恢復距離，沒有路徑時是 null）。response 失敗時回報最短的觸發前綴、違規快照、決定性的合法 `continuation`、結束的 `target` 和 `reason: deadline | dead-end`；合起來的 trace 不一定是全域最短。未來狀態的 pass 附上 `maximumSteps`（所有符合條件的來源裡最大的最短恢復距離或最差的回應長度，空真時是 null）。
- 全稱的 pass 附上 `applicability: 'matched' | 'none'`；`none` 表示沒有符合條件的快照或邊。`assert` 裡的蘊含也可能空真；前件的覆蓋不會另外追蹤。
- `incomplete` 帶著用完的上限。分析用完上限之後，剩下的義務都標成 incomplete。incomplete 的結果不會被提升成 pass。只要有一個結果是 fail，報告的狀態就是 fail；否則只要有一個 incomplete，就是 incomplete；否則是 pass。要分辨只分析了一部分的報告，請看個別的結果。

選用的 `allowTransition({ declaration, snapshot, event })` 過濾要探索的邊：`declaration` 是宣告的路徑（最上層是空陣列，巢狀是 `['defs', 名稱, …]`），`snapshot` 是邊的起點，`event` 是根事件。回傳 false 的邊不探索，每一種義務都只看剩下的子圖；可用的事件全部被濾掉的快照沒有後繼，對未來狀態的義務來說是 dead end。給了過濾時不做下面說的因式分解和閒置延遲的加速，每個宣告都探索完整的可達圖。過濾必須是決定性的純函數；模型本身和它的可用事件不變，這只是分析的假設。每個被分析的宣告（巢狀的 `defs` 也是）自己的、沒有 `member` 的狀態謂詞也照那個宣告的過濾判斷：被濾掉的事件在那個快照不算 `enabled`，不是 final、可用的事件全部被濾掉的快照是 `deadEnd`（每檢查一條邊扣一單位工作量）。宣告自己的 `observable` 讀到這兩個謂詞時也一樣；assertion 以外讀 observable 的地方（`getObservables`、可用事件表、測試計畫）沒有過濾，照模型本身。用 `member` 選的謂詞照那個 member 自己的模型判斷，不看過濾：過濾看的是宣告的快照和宣告的事件，對不上 member 的模型。

選用的 `uncertain: { transition, view }` 標出「不知道存不存在」的邊：`transition` 的參數和 `allowTransition` 相同，對留下的邊回傳 true 的就是。每一條各自可能在、可能不在。一次只問一邊：`view: 'pessimistic'` 的 `pass` 是不管那些邊在不在都成立，`view: 'optimistic'` 的 `fail` 是不管在不在都不成立；其他的結果只表示不能確定，附的 witness 是可能的反例（reachability 是可能走得到的路）。兩邊都要問才知道三種答案裡是哪一種。只看「全部都在」和「全部都不在」兩張圖不夠：`a` 到 `b`、`b` 回 `a` 都不確定時，兩張圖都從每個快照走得回 `a`，但是只有去的那一條在時走不回來。每種義務這樣算：

| 義務 | `pessimistic` 成立 | `optimistic` 不成立 |
| --- | --- | --- |
| invariant、transition | 走全部的邊，每個走得到的快照（或邊）都成立 | 只走確定的邊就有反例 |
| reachability | 只走確定的邊就走得到 | 走全部的邊也走不到 |
| recoverability | 走全部的邊走得到的每個快照，只走確定的邊就回得去 | 只走確定的邊走得到的一個快照，走全部的邊也回不去 |
| response | 走全部的邊走得到的每個快照，每一條可能的後續都及時走到；沒有確定的邊的快照也可能停在那裡 | 只走確定的邊走得到的一個快照，不管怎麼選不確定的邊都有一條後續走不到 |

沒有 `member` 的 `enabled` 和 `deadEnd` 也照這兩邊看：`when` 在 `pessimistic` 是可能成立就要看，`assert` 要一定成立；`optimistic` 相反。不確定的邊當成彼此無關，所以兩邊都不能確定時，不一定真的有兩種選法讓結論不同。沒有邊是不確定的時候，兩邊的結果都和沒有給這個選項相同。

結果不可變，而且和 JSON 相容。長度相同的 witness 依 UTF-16 的事件 key 順序排。空的表產生通過的空報告。投影可以讓沒被觀察的獨立成員停在初始狀態：這是精確的相依閉包，不是抽樣。沒有閘門的獨立群組可以做本地分析，大型的全事件義務可以按事件群組檢查；涵蓋整個根的 dead end 查詢，以及耦合或有 final 閘門的模型，仍然可能需要完整探索。驗證器重用已驗證的可達性成員資格和可用性，同時用新的分析帳本走相關的路徑。未來狀態的分析在暫時的有界圖上用反向排名。recoverability 可以略過無關的獨立事件；response 則把它們最長可能的延遲算進去，遇到循環時在內部當成無限。耦合或有 final 閘門的模型保守地探索整個相關的圖。另外重播 witness 也會消耗預算。跨 assertion 的快取、任意的時序邏輯和無界的 liveness 延後處理。

## 可組合的 observable

模型可以在 `observables` 底下宣告具名的布林值。每個值都是在已提交快照上求值的快照 predicate。它們不增加狀態、不改變事件的可用性、不送出 signal，也不會在每次 runtime 轉移時執行。

```ts
const config = {
	kind: 'fsm',
	id: 'task',
	initial: 'idle',
	states: {
		idle: { on: { finish: 'done' } },
		done: { type: 'final' },
	},
	observables: {
		completed: { kind: 'state', is: 'done' },
	},
	assertions: {
		canComplete: {
			kind: 'recoverability',
			assert: { kind: 'observable', name: 'completed' },
			within: 1,
		},
		mustComplete: {
			kind: 'response',
			assert: { kind: 'observable', name: 'completed' },
			within: 1,
		},
	},
} as const
```

父層可以用 `{ kind: 'observable', member: 'task', name: 'completed' }` 讀直接成員的具名 export。在父層的 observable 或 assertion 裡用這個 atom，就不必公開內部後代的路徑。observable 宣告只能引用直接子層的 observable；assertion 還可以引用宣告自己的 export。其他所有快照 predicate 形式都支援。沒有邊的 predicate、本地 observable 引用的循環、callback 或任意計算出來的業務資料。子層的 `enabled` 和 final 觀察維持上面說明的本地語意。defineLifecycle 會驗證每個詞法範圍裡的 observable 宣告（包括沒用到的），結構或引用無效時給 `INVALID_OBSERVABLE` 診斷。初始的 export 在共用的驗證預算內求值並保留；這不代表對 observable 的值做了一般性的證明。

`getObservables(definition, snapshot)` 回傳根 export 的凍結布林表（沒有時是空表）。它和其他純函式查詢一樣，驗證 definition 是真正的，而且快照完整、可達。`ObservableOf<T>` 推導字面的名稱，`ObservablesOf<T>` 推導唯讀的值；宣告被放寬或是選用時，保守地推導成選用。求值使用 definition 的 work 和 depth 上限；超過上限時丟出帶 `reason` 的 `ObservableBudgetError`，不會捏造值。同一次查詢內的 memoization 會重用重複的子運算式；沒有跨查詢或跨狀態的快取。R1 到 R3 的分析把求值算在自己共用的分析預算裡，必要時回傳 incomplete。runtime 和 Vue binding 沒有改變；Vue 的使用端可以在需要時計算 `getObservables(definition, currentState.value)`。

## 以模型產生測試計畫

`generateTestPlan(definition, options?)` 從真正、已驗證的 definition 推導出不可變、和 JSON 相容的測試素材。它不執行應用程式，也不改變 LifecycleConfig、LifecycleRuntime 或 assertion 的語意。

```ts
import { assertValidLifecycle, defineLifecycle, generateTestPlan } from 'bedrock/lifecycle'

const definition = defineLifecycle(config)
assertValidLifecycle(definition)

const plan = generateTestPlan(definition, {
	coverage: { kind: 'groups', pairs: [['payment', 'panel']] },
	includeDisabled: true,
	compact: true,
	analysis: { maxCases: 1_000 },
})
```

覆蓋選項：

- `{ kind: 'global' }`（預設）：每個可達的已提交根快照和每條可用的公開 macrostep 邊，受上限限制。
- `{ kind: 'groups', pairs?: readonly (readonly [string, string])[] }`：每個獨立的根相依群組，加上明確選擇的兩群組代表子圖。每一組 pair 用屬於群組的任一個直接成員 key 選出兩個不同的群組；兩個群組完整的路由閉包都會保留。未知的成員、同一群組的 pair 和重複的 pair（包括順序相反的別名）都會被拒絕。其他座標維持初始值。沒有獨立分割時，不帶 pairs 的 groups 請求只有一個明確回報的 global 範圍；帶 pairs 則被拒絕。不會自動展開所有 pair，也不會悄悄從 global 退回 groups。
- `{ kind: 'effects' }`：在全域的根圖上，每個不同的事件 effect 一個最短的案例。effect 是公開事件，加上每個直接成員事前和事後的狀態；這裡的成員指接收到這個事件，或狀態在 macrostep 的來源和目標快照之間不同的成員，例如經過路由之後。在一個 macrostep 內改變又變回來的成員，在 step 層級觀察不到，不算。FSM 根的 effect 是事件加上根狀態的來源和目標。自我迴圈也算。路徑用 BFS 依 UTF-16 的事件順序找，所以每個案例都是最短路徑，平手時依字典序決定。沒有初始的空案例。有 `includeDisabled` 時，每個不可用的事件和接收它的成員的目前狀態各加一個終端探測。`compact` 會丟掉路徑是另一個保留案例的嚴格前綴的合法案例。唯一的範圍回報成 `global`，使用全域的分母，`planned` 計算保留案例每一步裡不重複的義務。在 SpecDesk 的 change-set fixture 上，這樣是 52 個案例，而不是 160 個。

每個範圍都從根的初始快照開始。沒有壓縮的計畫包含一個初始的空案例，以及到每一條可達、可用的邊的一條最短路徑（最短的來源 witness 加上那條邊，依 UTF-16 的事件順序）。`includeDisabled` 另外為那個範圍字母表裡每個有宣告但不可用的事件產生一個終端負向探測。負向探測不是合法的轉移；預期的結果是被拒絕，快照、observable 和可用事件都不變，也沒有公開 signal。`compact` 只在合法案例的路徑是同一個範圍裡另一個保留案例的嚴格前綴時才移除它。這要求每個前綴的重設和觀察都等價。終端負向探測會保留。兩個選項的預設都不是 true。壓縮保留計畫中的狀態、邊和負向探測覆蓋，不保留重複執行或任意歷史的覆蓋。

報告包含：

- `formatVersion: 2`、凍結的原始 `config`、正規化的 `coverage`、旗標和 `limits`；保存成證據時，呼叫端要釘住來源的版本和 adapter 的身分。
- `initial: { snapshot, enabled, observables }`，以及範圍的 `cases`：每個案例有合法的 `events`、選用的終端 `disabled` 和預期的 `steps`。每一步有 `event`、`accepted`、`source`、目標 `snapshot`、目標的可用事件 `enabled`、根的 `observables` 和公開的 `signals`（包括次數和順序）。
- `denominators: { states, transitions, disabled }`：精確的十進位字串；數量還沒確定時是 null。全域的狀態數來自已驗證的索引；全域探索或所有因子的探索完成時，全域的可用和不可用的狀態與事件數量就是精確的，即使之後的 pair 探索沒有完成。本地的數量只涵蓋自己的範圍和它的事件字母表。沒有要求負向探測時，也會算出不可用的數量。
- `planned`：產生的案例代表的不重複狀態、邊和負向探測義務的數量，加上保留的案例數。根的數量是所有選到的範圍裡不重複的 GLOBAL 代表；範圍的數量則是每張代表圖各自計算。這些**不是實際的測試覆蓋率**。成功的分群計畫不能宣稱涵蓋整個全域。報告沒有測試通過與否的狀態。
- 計畫的 `status: 'complete' | 'incomplete'`、選用的用完上限 `reason`、範圍的狀態 `complete | incomplete | not-started`，以及統計：發現的分析快照、求值的邊、壓縮前產生的案例和 work。如果建立範圍本身就用完 work，範圍就還沒確立。部分的案例仍然可以重播。資源用完不會被提升成 complete。

預設的分析上限是 maxWork 10,000,000、maxSnapshots 50,000、maxTransitions 250,000、maxCases 250,001；覆寫值必須是非負的安全整數。帳本由所有範圍共用，產生的路徑步數也要計費，包括被壓縮掉的候選。已經驗證過、精確的初始觀察（包括 export）和選項的正規化不算在探索帳本裡；之後的 export 會算進去。work 不是牆上時間、序列化位元組或記憶體大小的上限。完整的 JSON 序列化會重複快照和步驟，可能很大。產生的上限要配合外部 test runner 設定。

外部的 runner 必須把真正的應用程式重設到等價的初始狀況，把模型事件綁到 UI、API 或環境的動作，等應用程式明確表示就緒，再在每一步比較實際的觀察。可用事件是集合（比較前先正規化順序），公開 signal 保留順序和次數。不可用的 UI 動作可以用觀察它是否 disabled 來測，不必強制送出；只回報實際測過的觀察。錯誤、取消、缺少的觀察和逾時都要當成不完整或失敗的證據。保存具體的重播路徑和預期、實際的結果。不要把預期的資料當成實際的觀察。只有比對成功的執行證據才算進實際的覆蓋。

完整的邊計畫不能驗證所有的歷史、交錯、隱藏的資料、時序或並行。額外明確寫出的序列、PBT、E2E 和實際的 adapter 整合仍然互補。即使 assertion 失敗，也可以拿產生的計畫來診斷；規格核准流程應該另外要求合適的 assertion 報告。Core 不包含 runner、瀏覽器相依、不受信任成品的解析器或持久化機制。

## 可達圖上的分析

下面幾個函式在真正、已驗證的 definition 上分析根的可達圖，都是純函式，不修改 runtime，也不呼叫 observer。

| 函式 | 結果 |
| --- | --- |
| `getLifecycleEnabledEventTable(definition, options?)` | 可用事件表：每個可達快照一列，有 `final` 和可以發生的根事件、走到的快照（照事件名稱的順序；沒有列出的事件在那裡不能發生） |
| `hasLifecycleStateChangingTransition(definition, options?)` | `found`：有沒有可達的轉換讓根快照改變；每個可達的轉換都回到原來的快照、或根本沒有可達的轉換時是 false |
| `findLifecycleStatesUnableToFinish(definition, { events }, options?)` | 只用 `events` 裡的根事件時，走不到 final 快照的可達快照；從可達的 final 快照沿著只用這些事件的轉換反向找。沒有可達的 final 快照時，每個可達快照都在結果裡 |
| `foldLifecycle(definition, { member?, merge? }, options?)` | 折疊：把可達圖投影到一台 FSM member，依 `merge` 把細狀態換成粗狀態；回傳粗狀態的初始狀態、狀態、final、邊（同一對粗狀態的事件合在一起，包括自我迴圈）和非決定性 |
| `getLifecycleReachableProjections(definition, { members, whenEnabled? }, options?)` | 可達快照在指定 FSM member 上的投影，去掉重複；有 `whenEnabled` 時只看那個根事件可以發生的快照 |
| `replayLifecycleEvents(definition, events, options?)` | 從初始快照依序送出根事件：全部走得通時是 `walked` 和走到的快照；第一個走不通的位置是 `blocked`，附上當時的快照和可以發生的根事件 |

```ts
import { assertValidLifecycle, defineLifecycle, findLifecycleStatesUnableToFinish, foldLifecycle } from 'bedrock/lifecycle'

const definition = defineLifecycle(config)
assertValidLifecycle(definition)

// 只靠 submit 和 approve，有哪些可達快照走不到 final？
findLifecycleStatesUnableToFinish(definition, { events: ['submit', 'approve'] })
// 只看 payment 這個 member，把 retrying 併進 pending。
foldLifecycle(definition, { member: ['payment'], merge: { retrying: 'pending' } })
```

- **member 路徑**是從根往下的直接 member key 陣列，要剛好停在一台 FSM 上；根是 FSM 時寫空的陣列（`foldLifecycle` 的 `member` 可以不寫）。路徑不存在、停在 composition 上都丟 `RangeError`；型別不對丟 `TypeError`。
- **事件**：`findLifecycleStatesUnableToFinish` 的 `events` 和 `whenEnabled` 要是根事件的名稱，否則丟 `RangeError`。`replayLifecycleEvents` 接受任何字串：不是根事件的名稱和當時不能發生的事件一樣算走不通，和 `transition()` 一致。
- **折疊**：`merge` 是細狀態對粗狀態，兩邊都要是那台 FSM 宣告的狀態，沒有列出的狀態就是自己。對應只套用一次，所以要是平坦的：粗狀態不能再被併進別的狀態（寫成自己除外），鏈要先由呼叫端整理好，否則丟 `RangeError`。非決定性是同一個粗狀態、同一個根事件，在可達的轉換上走到不只一個粗狀態，留在原來的粗狀態也算一個。粗狀態和邊照第一次出現的可達快照、轉換的順序；事件和非決定性的目標照名稱排序。
- **順序**：可達快照照已驗證索引的廣度優先發現順序（第一個是初始快照），和 `getReachableStates` 相同。
- **上限**：`options.analysis` 有 `maxWork`、`maxSnapshots`、`maxTransitions`，預設 10,000,000、50,000、250,000，覆寫值必須是非負的安全整數。可達快照數超過 `maxSnapshots` 時不列舉，直接回報；`maxTransitions` 是重新求值的轉換數，重放時是步數；work 是共用的 `EngineBudget`，求值每條邊用模型驗證時量到的 macrostep 上限。用完時回傳 `{ status: 'incomplete', reason }`（`reason` 是 `snapshots`、`transitions`、`work`、`depth` 或 `macrostep`），不附部分的結果；重放另外回報停在第幾步。incomplete 不是模型有問題的證據。
- **共用的可達圖**：`getLifecycleEnabledEventTable`、`hasLifecycleStateChangingTransition`、`findLifecycleStatesUnableToFinish`、`foldLifecycle` 用同一份可達圖，依 definition 和上限快取，同一組上限只列舉一次，所以這幾種分析一起完成或一起沒有完成。投影只讀已驗證的可達快照，不求值轉換；重放只走給定的事件，不列舉可達圖。
- 這些分析只看模型的結構和可達性，不含資料、次數和時間；要把哪些事件交給分析、怎麼解讀結果，由呼叫端決定。

## 行為差異和影響分析

這三個分析函式接受真正、已驗證的 definition，不修改 LifecycleConfig 或 LifecycleRuntime：

```ts
import { analyzeTestPlanImpact, compareLifecycleAssertions, compareLifecycleBehavior, generateTestPlan } from 'bedrock/lifecycle'

const behavior = compareLifecycleBehavior(before, after)
const assertions = compareLifecycleAssertions(before, after)
const previousPlan = generateTestPlan(before, { includeDisabled: true })
const impact = analyzeTestPlanImpact(before, after, previousPlan)
```

**行為比較。** 預設的 `projection: full` 對齊要求根 ID、根 kind 和遞迴的快照 key、葉節點結構都相同。狀態標籤、公開事件名稱和 signal 名稱都是字面的觀察；不推測重新命名，也沒有自訂對應。內部的宣告 ID 和 key 可以改，不影響這些觀察。比較的是初始和可達的已提交快照、根 observable 的值、可用事件集合、final 和 dead end 狀態，以及有順序的公開 signal 序列（包括次數）。物件 key 的順序不重要；陣列的順序會保留。內部的 microstep trace、observer 的行為、assertion 運算式和外部應用程式的行為都不在這個投影裡。

`compareLifecycleBehavior` 另外用 `structuralChanged` 回報 LifecycleConfig 結構是否相等，加上 `interfaces`（新增或移除的宣告事件、signal 和 observable 名稱，以及 final 契約的變化）。不可達的介面變化可以和狀態 `same` 同時存在。這些 metadata 欄位還沒確定時是 null。它的狀態是：

- `same`：在指定的觀察投影下完全相等；這不代表一般的 API 相容，也不代表實作等價。
- `different`：走到觀察差異的最短共同合法事件序列，附上事前和事後的觀察、改變的 `fields`，以及適用時最後一個 macrostep 的公開 `signals`。空路徑表示初始觀察就不同。可用性的差異停在可用事件不同的來源快照。
- `unaligned`：根 ID、kind、快照結構（full）或 observable 介面（observables）沒辦法對齊。不猜測重新命名。
- `incomplete`：用完分析上限；選用的 `knownDifference` 是真的 witness，但不保證是全域最短。

明確指定 `compareLifecycleBehavior(before, after, { projection: "observables" })` 時，比較的是名稱相同、非空的根 export 和它們的布林值、可用事件、final 和 dead end，以及有順序的公開 signal。它要求根 ID 和 kind 相同，但允許內部的快照結構不同。底層的快照保留下來給診斷用的 witness，不參與投影後的相等判斷。成對狀態的 BFS 必須追蹤兩邊完整的快照，因為只靠相等的觀察沒辦法預測之後的行為；這個模式使用保守、有界的完整成對探索。

**投影對齊。** after 版本擴充 before 版本時（例如在任意深度新增成員），把 `alignment: "project"`（預設是 `"exact"`）傳給 `compareLifecycleBehavior` 或 `analyzeTestPlanImpact`。它要求根 ID 和 kind 相同，而且 before 快照的每一條路徑都要存在於 after 快照裡，葉節點或 composition 的種類也相同。否則結果是 `unaligned`，原因是 `snapshot-shape`。

接著比較會：

- 把 after 快照投影到 before 的結構上；
- 把可用事件和公開 signal 限制在 before 的根宣告過的名稱；
- 依名稱比較 before 的 observable export；
- 把 dead end 定義成「沒有任何 before 宣告的事件可用」。

新增的事件、signal 和 export 會被隱藏；`interfaces` 的差異仍然會列出它們。移除的事件、signal 或 export 算差異。探索只在完整的成對狀態上使用 before 的公開事件，所以只能經由新增事件到達的行為不在這個投影裡。

witness 的 `after` 觀察和影響分析的 `actual` 步驟都是投影過的。結果帶有 `alignment`。搭配 `projection: "observables"` 時，仍然要求結構包含關係和非空的 before export 集合，隱藏新增的 export，把移除的 export 回報成差異。這不是 weak bisimulation、refinement 或摺疊檢視：在路徑中隱藏事件和合併狀態屬於整合層的工作。

最短的 witness 依 UTF-16 的事件順序排。沒有閘門的獨立 composition 比較兩個版本相依分割的聯集，包括事件歸屬的改變。完整比較也會合併每個具名 observable 在兩個版本的相依關係；涵蓋整個根的相依關係改用完整探索。新耦合在一起的群組必須一起分析。有閘門或分不開的圖用完整探索。witness 是第一個例子，不是每條改變的邊的清單。

**明確的重新命名。** `renameLifecycleConfig(config, renames, options?)` 是純粹的 LifecycleConfig 轉換，不是分析。用它宣告哪些名稱改了。每個重新命名是 `{ kind, path?, from, to }`：

- `kind` 是 `state`、`event`、`signal`、`observable` 或 `member`。
- `path` 是宣告的詞法路徑，例如 `["defs", "merge"]`。預設是根。

轉換先編譯輸入，再改寫宣告的名稱和每個指向它的詞法引用，包括成員解析到這個宣告的父 composition 裡的引用：`events`、`routes`、`emits`、`finalMembers`，以及 predicate 的 `member`、`is`、`event`、`name`、`signal` 欄位。其他宣告裡同名的名稱，或同一個宣告裡其他命名空間的同名名稱，都不會動。未知的 metadata 欄位照原樣複製。所有重新命名同時套用，所以可以互換名稱。結果是全有或全無：

- 成功時是 `{ ok: true, config, changes }`。`config` 是凍結、重新編譯過的。`changes` 依改寫後 LifecycleConfig 裡的路徑列出每個改寫的 key 或值，讓外部的錨點可以跟著更新。
- 失敗時是 `{ ok: false, diagnostics }`，內容是編譯器的診斷、位在 `["renames", index, field?]` 的 `INVALID_RENAME`（格式錯誤的項目、未知的路徑、宣告沒有的 kind、未知或重複的 `from`，或重新命名之後撞名），或 `VALIDATION_BUDGET_EXCEEDED`。

選項使用 `defineLifecycle` 的 `validation.maxWork`、`maxDataNodes` 和 `maxDepth`。它不驗證行為；請對結果呼叫 `defineLifecycle`。要跨重新命名比較時，先重新命名舊的 LifecycleConfig 再比較：`compareLifecycleBehavior(defineLifecycle(renamed.config), after)`。分析影響時，用原本的選項從重新命名過的舊 LifecycleConfig 重新產生先前的計畫。JavaScript 一律把看起來像整數的物件 key 排在前面，所以重新命名的 key 只在非整數 key 之間保持原本的位置。

**LifecycleAssertion 比較。** `compareLifecycleAssertions` 用字面的宣告路徑加上 assertion key 配對，包括沒用到和重複使用、在原本詞法範圍裡的宣告。每個項目回報 `expression`（added、removed、changed、same）和 `outcome`（added、removed、changed、same、unknown），以及事前和事後的 R1 結果或 null。outcome 比較的是證明狀態和成功時的 applicability；只有 witness 或量到的 maximumSteps 改變時，outcome 不變。配對到的結果是 incomplete 時，outcome 是 unknown。added 和 removed 描述的是存在與否，不是真假。報告包含兩份驗證報告（還沒開始時是 null），以及狀態 complete 或 incomplete；結果可能只是部分清單。兩次驗證共用剩下的 work、快照和轉移上限，配對和比較另外計 work。

**測試計畫預期的影響。** `analyzeTestPlanImpact` 只接受 `generateTestPlan` 針對傳入的 before definition 回傳的那份真正、凍結的計畫，不接受複製品、重建的物件或從 JSON 匯入的資料。原本的 definition 和計畫要放在一起保存。要分析持久保存的素材時，先確認它的來源，再從釘住的舊 LifecycleConfig、產生器版本和選項重新產生計畫。沒有提供匯入不受信任成品的 API。它拿原計畫的初始觀察和每個保留案例的預期步驟，和 after definition 比較；每個案例在第一個改變的觀察停止。移除的宣告事件即使是不可用探測也會回報。報告包含 `unchanged`、附上範圍、案例和步驟索引（初始是 -1）的 `changed` 項目、原因、預期和實際的值、`notAnalyzed` 和 `priorPlanStatus`。complete 表示傳入計畫的所有案例都比較過了；先前 incomplete 的計畫仍然是不完整的證據。unaligned 和 incomplete 的報告不會把沒看過的案例歸類成 unchanged。不評估新模型的覆蓋和實際的測試執行。預期沒有改變，不代表可以略過外部測試或重用舊的執行證據。

每個 API 都接受選用的 `{ analysis: { maxWork, maxSnapshots, maxTransitions } }`，預設 10,000,000 / 50,000 / 250,000，必須是非負的安全整數。work 計算比較和求值器的工作量，不是牆上時間或序列化的位元組。行為比較的計數是發現的成對代表和比較過的可用邊；assertion 比較的計數是兩次證明的總和；影響分析計算每個案例的重設和每一步觀察，以及嘗試比較的事件（包括不可用探測）。所有結果都不可變，而且和 JSON 相容。巢狀的行為改變時，要重新驗證父層。版本釘選、功能對應、adapter 的版本管理、實際的執行證據和驗收政策屬於整合層。

## LifecycleRuntime 和 TypeScript

`LifecycleRuntime<D>` 提供唯讀的 `currentState`、`isFinal`、`isDestroyed`，以及 `can(event: string): boolean`、有型別的 `send(event)`、`onTransition(handler)`、`onTransition(filter, handler)`、`onBeforeDestroy(handler)`、`onAfterDestroy(handler)` 和 `destroy()`。方法由 closure 實作，不依賴 receiver。

- 每個成功的根 macrostep 都先提交完整的快照，再通知 observer 一次。不可變的 payload 剛好是 `{ transition, signals, trace, runtime, send }`。純函式的結果沒有 runtime 和 send。trace 由 microstep 組成，每個 microstep 有以成員 key 為索引、內容是遞迴結果的 `transitions` 表，以及記錄略過的選用路由的 `skipped`。FSM 的 trace 是空的。
- filter 用深層的部分快照和自有 key，比對 source、event、target 的任意組合。filter 在註冊時複製。空的 filter 比對所有轉移，實際發生的自我轉移也會通知 observer。
- final 的 runtime 不接受事件，但仍然可以讀取、訂閱或銷毀。目標是 final 時 payload 的 send 是 null，否則是 runtime 自己的 send 函式。它作用在目前的 runtime 上，不是當時擷取的歷史狀態。
- 巢狀的 send 依 FIFO 排隊；callback 是同步的，看到的是已提交的狀態。移除的 listener 會被略過，新的 listener 從下一次轉移開始。同步的錯誤不會阻止其他 observer 或排隊的事件；只有一個例外時原樣重新丟出，多個時合併成一個。Promise 的 rejection 由呼叫端負責。
- 通知期間要求的 destroy 延到那次通知結束才執行，並丟棄排隊的工作。before-destroy 的 callback 可以讀 state、final 和 can，但不能 send、訂閱或 destroy。after-destroy 的 callback 在清理之後執行。銷毀後的 runtime 拒絕存取狀態和其他操作，只能讀 `isDestroyed` 和呼叫取消訂閱的函式。共用同一個模型的其他 runtime 不受影響。

`StateOf<T>`、`EventOf<T>`、`SignalOf<T>`、`ObservableOf<T>`、`ObservablesOf<T>` 接受 LifecycleConfig 或 LifecycleDefinition。從字面的 config 推導型別時，會保留巢狀成員狀態的 union 和公開名稱，包括詞法引用。深層的部分 filter 會收窄必填的欄位；單獨的 FSM filter 保留依宣告的邊和目標推導 send 的能力。Composition 的型別不模擬排程或可達性。範圍很廣的 JSON 輸入和遞迴很深的型別會保守地退回比較寬的型別；需要保留字面值時視情況使用 `as const` 或 `satisfies LifecycleConfig`。所有模型仍然需要 runtime 的驗證。

領域資料和副作用放在應用程式自己的 closure 或 store；Core 不提供 Context、guard、action、actor、reset 或直接的子 runtime。

## Vue adapter

使用 adapter 時，安裝 peer 範圍內的 Vue 3.5。Core 不需要 Vue。

```sh
pnpm add vue
```

```ts
import { assertValidLifecycle, createLifecycleRuntime, defineLifecycle, useLifecycleRuntime } from 'bedrock/lifecycle/vue'

const definition = defineLifecycle({
	kind: 'fsm',
	id: 'download',
	initial: 'idle',
	states: {
		idle: { on: { start: 'working' } },
		working: { on: { finish: 'done' } },
		done: { type: 'final' },
	},
})
assertValidLifecycle(definition)
const runtime = createLifecycleRuntime(definition)

const { currentState, isFinal, isDisposed, send, can, dispose } = useLifecycleRuntime(runtime)

send('start')
console.log(currentState.value.download) // working
console.log(can('finish')) // true
send('finish')
console.log(isFinal.value) // true
dispose()
```

adapter 直接 re-export Core，單獨的 FSM 和遞迴的 composition 都能用。它只觀察已提交的根 macrostep，不觀察中間的 microstep。狀態和完成與否從同一筆 reactive 紀錄發布。

| Binding 成員 | 意思 |
| --- | --- |
| `currentState` | 唯讀的 computed 快照，帶有巢狀成員的型別 |
| `isFinal` | 唯讀的 computed 完成旗標 |
| `isDisposed` | 唯讀的 computed 已釋放旗標 |
| `send(event)` | 有型別的 runtime 事件送出 |
| `can(event)` | reactive 的事件可用性，接受任意字串 |
| `dispose()` | 可重複呼叫的取消訂閱，可選擇一併清理擁有的 runtime |

### 擁有權和釋放

`useLifecycleRuntime(runtime)` 預設借用既有的實例。啟用中的 Vue effect scope 停止時會釋放 binding，但不銷毀 runtime。多個 binding 可以觀察同一個 runtime。只有 binding 獨占那個 runtime 時才設 `autoDestroy: true`。在啟用中的 scope 之外，要手動呼叫 `dispose()`。

runtime 從外部被銷毀時，binding 會標成已釋放。釋放後保留最後觀察到的快照和 final 旗標，can 回傳 false，send 會被拒絕。已釋放的 binding 不能重用。銷毀 runtime 時的錯誤會往外傳，但清理仍然會完成。綁定已經銷毀的 runtime 會被拒絕。

Core 的查詢（包括 `getObservables(definition, currentState.value)`）也會 re-export。需要時再計算具名的布林觀察值（例如用 Vue 的 computed）；binding 不會在每次轉移時主動求值。

Vue 是選用的外部 peer；adapter 不自己實作轉移、路由或 final 狀態的邏輯。

從 `useMachine` 和 0.0.5 Core API 的改變見[遷移指南](https://github.com/DevilTea/specdesk/blob/main/packages/bedrock/docs/lifecycle/migration/tiny-state-machine-composition.md)。


## 遷移和驗證

見 [0.0.5 遷移指南](https://github.com/DevilTea/specdesk/blob/main/packages/bedrock/docs/lifecycle/migration/tiny-state-machine-composition.md)。Merifold 是單一套件；Vue 是選用的 subpath。不保留舊 API 的別名。以前只當 metadata 的 `observables` key 現在有語意了；不相關的 metadata 請移到別的 key。測試計畫 formatVersion 2 要求初始和每一步都有根 observable 表（沒有時是空表）。version 1 的素材要從釘住的原始輸入重新產生；這不代表舊的執行證據可以重用。

從 repo root 執行 `pnpm packages:check` 和 `pnpm packages:mutation:lifecycle`。測試包括獨立產生的圖和路由 oracle、schema 一致性、TypeScript 契約、Vue 整合，以及在隔離環境安裝打包後的套件的使用端測試。這些是測試，不是函式庫實作的形式證明。

## 授權

[MIT](https://github.com/DevilTea/specdesk/blob/main/packages/bedrock/LICENSE) License © 2023-PRESENT [DevilTea](https://github.com/DevilTea)
