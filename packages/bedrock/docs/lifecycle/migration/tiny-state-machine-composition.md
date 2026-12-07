# Merifold：從 Tiny State Machine 0.0.5 遷移

Merifold 合併了兩個舊套件，API 不相容。發布之後，把舊的相依套件換成 `@deviltea/merifold`；Vue 的使用端另外安裝選用 peer 範圍內的 Vue 3.5。Core 從根 import，adapter 從 `@deviltea/merifold/vue` import。兩個進入點共用同一個 Definition registry。不要把舊的 definition 和 runtime 跟 Merifold 混用。不提供自動的資料遷移，也沒有舊名稱的別名。

## 單獨的模型

之前（0.0.5）：

```ts
import { assertValidDefinition, createMachine, defineMachine } from '@deviltea/tiny-state-machine'

const definition = defineMachine({
	initial: 'idle',
	states: { idle: { on: { finish: 'done' } }, done: { type: 'final' } },
})
assertValidDefinition(definition)
const machine = createMachine(definition)
machine.send('finish')
console.log(machine.currentState) // 'done'
```

之後：

```ts
import { assertValidDefinition, createRuntime, define } from '@deviltea/merifold'

const definition = define({
	kind: 'fsm',
	id: 'task',
	initial: 'idle',
	states: { idle: { on: { finish: 'done' } }, done: { type: 'final' } },
})
assertValidDefinition(definition)
const runtime = createRuntime(definition)
runtime.send('finish')
console.log(runtime.currentState.task) // 'done'
```

保存的 Config 要加上非空的 ID 和 `kind` 判別欄位。定義新模型之前，先拿掉明確的 undefined 值，包括巢狀的 metadata。持久保存的是 Config 資料，不是加了 brand 的 Definition 包裝。檢查診斷和統計：warning 不會阻擋執行，incomplete 的驗證和 error 會。

## API 對照

| 0.0.5 | Composition API |
| --- | --- |
| `MachineConfig` | `FSMConfig`、`CompositionConfig` 或 `Config` |
| `defineMachine(config)` | `define(config, options?)` |
| `Machine<C>` / `createMachine(definition)` | `Runtime<D>` / `createRuntime(definition)` |
| 字串的 currentState | 唯讀的根 Snapshot；單獨的 FSM 用它的 ID，composition 用成員 key |
| `can(event)` 型別 predicate | 布林的可用性檢查；結果是 false 不代表事件名稱沒有宣告 |
| `StateKeyOf`、`EventKeyOf`、轉移的型別 | `StateOf<T>`、`EventOf<T>`、`SignalOf<T>`、`TransitionOf<T>`、`TransitionResultOf<T>`；FSM 宣告用 `StateKeyOf<T>` 和 `DeclaredTransitionOf<T>` |
| `{ transition, machine, send }` | `{ transition, signals, trace, runtime, send }` |
| `{ source: 'idle', target: 'done' }` | `{ source: { task: 'idle' }, target: { task: 'done' } }` |
| `onBeforeDestroyed` / `onAfterDestroyed` | `onBeforeDestroy` / `onAfterDestroy` |
| `getEvents(definition, state)` | `getEnabledEvents(definition, snapshot)` |
| `transition(definition, state, event)` | `transition(definition, snapshot, event)` 回傳完整的結果或 undefined |
| `getStates` / `getTransitions` | FSM 用 `getDeclaredStates` / `getDeclaredTransitions`；可達的 macrostep 用 `getReachableTransitions` |
| `getReachableStates(definition, start?)` | `getReachableStates(definition)`，從根的初始狀態出發的快照 iterable |
| `getUnreachableStates(definition, start?)` | `getUnreachableStates(fsmDefinition)`，從根的初始狀態出發不可達的宣告狀態 key |
| `getFinalStates` / `getDeadEndStates` | 只包含可達快照的 iterable |
| `useMachine` | `useRuntime`，新增唯讀的 `isFinal` |
| Core 的 `schema.json` | `@deviltea/merifold/schema.json`，遞迴的 Config schema |

## Composition 和 filter

成員用 key 引用原始的 definition。成員是 `{ primary: 'task', secondary: 'task' }` 的根 composition，快照像是 `{ primary: 'idle', secondary: 'done' }`；它們是獨立的實例，不是巢狀的 runtime 物件。見 [Core 的 composition 範例](https://github.com/DevilTea/specdesk/blob/main/packages/bedrock/docs/lifecycle/README.md#composition)。

父層只送出宣告過的公開事件，只路由直接成員的公開 signal。多步的路由會當成一個 macrostep 驗證和提交。在根的轉移上用深層的部分快照 filter，不要用點分隔的路徑或中間的 trace。handler 拿到的有型別 send 指向目前的 runtime，不是當時的目標快照。

## 純函式分析

初始狀態用 `getInitialState(definition)`，根圖精確的大小用 `getReachableStateCount(definition)`（`bigint`，給 JSON 用時以 `.toString()` 轉換）。只有圖夠小時才收集 `[...getReachableStates(definition)]`。還沒發布的 composition 統計欄位 `reachableSnapshots` 換成了 `materializedSnapshots`；它計算所有宣告實際的驗證索引項目和額外的診斷快照，不是邏輯上的根狀態數。不保留相容的別名。結構分析仍然包括不可達的 FSM 宣告，但用不可達的快照呼叫純函式查詢，現在會丟出 `SnapshotError`。它也會分辨格式錯誤的快照和未知的狀態 key。查詢結果不可變；不要修改圖的陣列或狀態。

## Vue

從 `@deviltea/merifold/vue` import `useRuntime`，傳入驗證過的 runtime。把 `currentState.value === 'done'` 這類比較改成 `currentState.value.task === 'done'`；要判斷的是完成時，改用 `isFinal.value`。預設的借用擁有權和明確的 `autoDestroy: true` 選項維持不變。已釋放的 binding 保留最後的狀態和 final 旗標。根和 Vue subpath 共用一個套件版本。

## 驗證

從 repo root 執行 `pnpm packages:check` 和 `pnpm packages:mutation:lifecycle`。建置 Merifold 之後，`pnpm --filter specdesk-packages run test:packages`（透過 `packages/scripts/test-fsm-package.mjs`）會打包 Merifold，安裝到有 Vue 和沒有 Vue 的獨立使用端，檢查選用 peer 的 metadata，import schema 和 ESM exports，驗證嚴格的正向和反向 TypeScript 契約，測試共用的 Core 身分和計畫來源，並把根進入點打包成不含 Vue 的瀏覽器 bundle。版本升級、release tag 和 npm 發布和這次遷移分開。
