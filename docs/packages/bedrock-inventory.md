# bedrock 的盤點和整合設計

- 狀態：**owner 已確認（D311，2026-12-07）**：第 5 節的建議全部採用（內部 core、前綴命名、code 不加 namespace），另外決定 specdesk 給使用者看的文字裡的「merifold」改成 Lifecycle 的說法。RFC 的條文在 [26](../rfc/cross-cutting/26-packaging-migration.md) §9。
- 背景：D310（2026-12-07）把 `@deviltea/merifold` 和 `@deviltea/verdifold` 併成 private 套件 `bedrock`，subpath 是 `bedrock/lifecycle`（原 merifold 根入口）、`bedrock/lifecycle/vue`、`bedrock/lifecycle/schema.json`、`bedrock/decision`（原 verdifold），之後加 `bedrock/expression`。bedrock 只有 specdesk 用，可以改 API，但行為和語意不能變。
- 盤點的版本：`feat/bedrock` 分支的純搬移 commit（`packages/bedrock/src/lifecycle`、`src/decision`，和 origin/main `3f61d15f` 的 merifold、verdifold 程式碼相同）。下面的路徑都相對 `packages/bedrock/src/`。
- 規模：lifecycle 公開 24 個值、82 個型別，Vue subpath 另外加 `useRuntime` 和 `UseRuntimeOptions`；decision 公開 11 個值、44 個型別。lifecycle 有 33 個 diagnostic code，decision 有 38 個。

## 結論摘要

1. 兩邊**真正同名**的公開 export 只有三個型別：`Assertion`、`Definition`、`Diagnostic`，三個的形狀和意思都不同。另外有一批泛用名稱（`define`、`evaluate`、`trace`、`analyze`、`Snapshot`、`Runtime`、`Graph`、`Expression`、`Predicate`、`Literal`…）放在同一個套件裡會混淆，其中 decision 的 `Expression`、`Predicate`、`Literal` 會和之後的 `bedrock/expression`（D306、D307）直接撞名。
2. 可以共用而且**不改語意**的只有型別：`DeepReadonly`（兩邊定義逐字相同）、`SourcePath`、一個泛型的 Diagnostic 基底。執行時的程式（Diagnostic 的值、budget、快照和凍結、圖演算法、錯誤類別、結果型別）兩邊看起來像，但語意有實際差異，合併會改變行為，建議不合併。
3. 十進位數值只有 decision 有（精確十進位字串），lifecycle 沒有對應的實作，不是重複；它比較適合在 `bedrock/expression` 建立時搬過去，這一輪不動。
4. specdesk 只用 lifecycle：5 個原始碼檔、4 個測試檔，用到 14 個值、12 個型別；直接比對 2 個 diagnostic code，訊息和測試另外用到 3 個 code 字串。Workspace 存的資料有兩種會被 lifecycle 的格式綁住：Lifecycle 資源的 Config（D250），以及變更集和 commit trailer 記下的 `renames`（D287）。
5. 建議的設計：維持依功能分的 subpath，**暫時不開公開的 `bedrock/core`**，共用型別放在內部的 `src/core/`，由用到的 subpath re-export；同名或泛用的名稱加模組前綴（`LifecycleDefinition`、`DecisionDefinition`、`defineLifecycle`、`defineDecision`…）；**diagnostic code 和所有字串常值不改**，Diagnostic 只在型別層級共用基底。不採用 namespace 物件。

## 1. 同名不同義的 export

### 1.1 兩邊都 export 的型別

| 名稱 | lifecycle（`config.ts`、`model-definition.ts`、`model-diagnostics.ts`） | decision（`types.ts`） | 差異 |
| --- | --- | --- | --- |
| `Assertion` | 狀態機上的宣告式義務：`kind` 是 `invariant`、`transition`、`reachability`、`recoverability`、`response`，條件是 `SnapshotPredicate` 或 `TransitionPredicate`，可以帶 `within` 步數。由 `verifyAssertions` 在可達的狀態空間上檢查 | 決策圖的輸入、輸出性質：`kind` 是 `forall` 或 `exists`，`when`、`assert` 是 decision 的 `Predicate`（比較輸入和 `{ result: true }`）。由 `analyze(..., { kind: 'assertion' })` 用 solver 或有限窮舉檢查 | 量詞的對象不同（事件序列和狀態 vs. 輸入值的指派），沒有共同的欄位 |
| `Definition` | `ValidDefinition \| InvalidDefinition`：`define()` 的回傳值本身，`valid`、`data`（Config 的凍結快照）、`diagnostics`、`statistics`；`ValidDefinition` 也是之後所有 API 的 handle（品牌型別，registry 用 WeakMap） | 序列化的決策圖 wire 格式（`inputs`、`constraints`、`output`、`defs`、`bindings`、`entry`、`nodes`、`assertions`），也就是使用者寫的原始資料；驗證後的 handle 是另一個型別 `ValidatedDefinition` | lifecycle 的 `Definition` 是「驗證結果」，decision 的 `Definition` 是「輸入格式」。lifecycle 的輸入格式叫 `Config` |
| `Diagnostic` | `{ code: DiagnosticCode, severity: 'error' \| 'incomplete' \| 'warning', message, path: readonly string[], counterexample?, snapshot? }`，物件用 `Object.freeze` 凍結，code 是 33 個值的聯集 | `{ code: string, severity: 'error' \| 'warning' \| 'info', path: SourcePath, message, related?, details? }`，沒有凍結，code 是字串；目前只產生 `error` | 細節見 2.1 |

### 1.2 一邊獨有、但名稱泛用的值

| 名稱 | 所在 | 意思 | 在 bedrock 裡為什麼會混淆 |
| --- | --- | --- | --- |
| `define(input, options?)` | lifecycle | 擷取 Config 快照、編譯、完整驗證行為，回傳 `Definition`；只有完整驗證才得到 `ValidDefinition` | decision 對應的動作叫 `createDefinition`，回傳的是另一種結果型別（見 2.4） |
| `assertValidDefinition(definition)` | lifecycle | 不是 `ValidDefinition` 就丟出例外 | 「Definition」在兩邊意思不同 |
| `createRuntime(definition)` | lifecycle | 從 `ValidDefinition` 建立可以 `send` 事件的執行實例 | decision 的「runtime」指求值時的值（`RuntimeValue`、`RuntimeInputs`） |
| `transition(definition, snapshot, event)` | lifecycle | 純函式：在已驗證的圖上算一個 macrostep | 名稱是 lifecycle 的領域詞，decision 沒有對應，**混淆風險低** |
| `verifyAssertions(definition, options?)` | lifecycle | 檢查 lifecycle 的具名 assertion，回傳 `AssertionReport` | decision 的 assertion 由 `analyze` 檢查 |
| `compareBehavior`、`compareAssertions` | lifecycle | 比較兩個 lifecycle definition 對齊的觀察、assertion 結果 | decision 的行為比較叫 `compareDefinitions` |
| `renameConfig(config, renames)` | lifecycle | 依詞法範圍改名，回傳新的 Config 和每一處改動 | `Config` 是泛用詞 |
| `createDefinition(input)` | decision | 檢查 wire 格式和結構，再做必要的語意驗證（solver，不行時有限窮舉），回傳 `CreateDefinitionResult` | 和 lifecycle 的 `define` 是同一類動作，名稱不對稱 |
| `evaluate(handle, inputs)` | decision | 對一組輸入求值，回傳 `EvaluationResult` | 泛用動詞；`bedrock/expression` 之後一定也有「求值」 |
| `trace(handle, inputs, limit?)` | decision | 求值並記錄事件 | lifecycle 的轉移結果也有 `trace` 欄位（`MicrostepTrace`） |
| `analyze(handle, query)` | decision | 可達性、遮蔽、assertion 三種分析 | lifecycle 有 `analyzeTestPlanImpact` |
| `getGraph`、`getPaths` | decision | 決策圖的三種投影、結構路徑列舉 | lifecycle 的狀態圖查詢叫 `getReachableStates` 等，內部模組也叫 `model-graph.ts` |
| `inspectDefinition`、`compareDefinitions`、`flattenDefinition`、`optimizeDefinition` | decision | 結構檢視、行為比較、攤平、最佳化 | 「Definition」兩邊意思不同 |
| `definitionSchema` | decision | wire 格式的 JSON Schema（draft 2020-12，JS 物件） | lifecycle 的 schema 是 `bedrock/lifecycle/schema.json`（draft-07，JSON 檔） |

### 1.3 一邊獨有、但名稱泛用的型別

| 名稱 | 所在 | 意思 | 混淆的對象 |
| --- | --- | --- | --- |
| `Snapshot` | lifecycle（`model-engine.ts`） | 狀態機的狀態快照：FSM 是 `{ [根 id]: 狀態 }`，composition 是 `{ [成員]: 子快照 }` | decision 內部的 `Snapshot<T>`（`definition.ts`）是「深層唯讀的型別」，等於 lifecycle 的 `DeepReadonly<T>` |
| `Runtime` | lifecycle | 執行實例的介面（`send`、`can`、`onTransition`、`destroy`…） | decision 的 `RuntimeValue`、`RuntimeInputs` 指求值的值 |
| `Counterexample` | lifecycle | `define()` 找到行為錯誤時的事件序列和 `EngineFailure` | decision 的 `AnalysisItem` 有 `counterexample?: Evidence`，是一組輸入和輸出 |
| `Config` | lifecycle | lifecycle 的輸入格式（FSM 或 composition） | 泛用詞；decision 的輸入格式叫 `Definition` |
| `ValidationLimits`、`ValidationStatistics` | lifecycle | `define()` 的上限和統計 | decision 也有驗證（`createDefinition`），但上限是內部常數 |
| `DiffLimits`、`DiffLimit`、`DiffOptions`、`DiffStatistics` | lifecycle | 比較的上限、未完成的原因、選項、統計 | decision 的比較叫 `Comparison*` |
| `Expression` | decision | 決策圖的 wire 運算式：常值、`{ input }`、`{ binding }`、`{ op: 'call' }`、`{ record }`、`{ field, of }`、`{ result: true }` | `bedrock/expression`（D306、D307）的 Expression 是「名詞和型別、Formula、Predicate」共用的運算式。兩者是否同一個東西是 D307 的待決問題（verdifold 是否、何時改用共用套件） |
| `Predicate` | decision | 比較、`in`、`all`、`any`、`not` 組成的條件 | lifecycle 的 `SnapshotPredicate`、`TransitionPredicate`；D306 的「Predicate 是回傳 Boolean 的 Expression」 |
| `Literal`、`NumericLiteral` | decision | `{ type: 'integer' \| 'number', value: <十進位字串> }`、boolean、enum | `bedrock/expression` 的常值和數值很可能要共用同一種表示法（D307「能共用就共用」），還沒決定 |
| `Node`、`BranchCase` | decision | 決策圖的節點（branch 或 result） | `Node` 泛用；`BranchCase` 帶領域詞，風險低 |
| `Graph`、`GraphEdge`、`GraphVertex`、`GraphProjection`、`GraphResult` | decision | 決策圖的控制流、決策相依、資料相依投影 | lifecycle 的狀態圖 |
| `Evidence` | decision | `{ inputs, output, terminal }`：一組輸入、它的輸出和終點節點 | lifecycle 的 witness（事件序列加快照）；specdesk 的「證據」和「驗證依據」（D264、D306 的四層證據）是 specdesk 自己的概念 |
| `AnalysisTarget`、`AnalysisQuery`、`AnalysisItem`、`AnalysisReport` | decision | 分析的目標位置（`path` 加 `invocationPath`）、查詢、結果 | lifecycle 內部也有 `AnalysisLimit`（`model-assertions.ts`） |
| `EvaluationResult`、`TraceEvent`、`TraceResult`、`RuntimeValue`、`RecordValue`、`RuntimeInputs` | decision | 求值的結果和值 | `bedrock/expression` 之後的求值 |
| `SourcePath` | decision | `readonly (string \| number)[]`，陣列索引是數字 | lifecycle 的 path 是 `readonly string[]`，陣列索引也是字串（例如 `['routes', '0', 'to', '1']`） |

### 1.4 內部同名

- `pathKey`：lifecycle（`model-rename.ts`）和 decision（`graph.ts`）都是 `JSON.stringify(path)`，意思相同，各自私用。
- 預算類別：lifecycle 的 `EngineBudget`、`EngineBudgetExceeded`；decision 的 `Budget`（solver）、`EvaluationBudget`、`SolverLimit`、`EvaluationLimit`、`InspectionLimit`。名稱不同、語意不同，見 3.4。
- 狀態字串：兩邊都用 `'complete' \| 'incomplete'`、`'invalid'`，但「上限用完」在 lifecycle 是 `incomplete`，在 decision 是 `unverified`（`createDefinition`）、`unknown`（分析和比較的 verdict）或 `incomplete`（報告的 status）。

## 2. 同義不同名、可能共用的概念

### 2.1 Diagnostic 的形狀和 severity

| 欄位 | lifecycle | decision | 能不能合併 |
| --- | --- | --- | --- |
| `code` | 33 個值的聯集 `DiagnosticCode`，UPPER_SNAKE | `string`，實際用到 38 個 UPPER_SNAKE 值 | 型別可以各自收窄成聯集；值不改（見 5.4） |
| `severity` | `error`、`incomplete`、`warning` | `error`、`warning`、`info`；實際只產生 `error` | **不能合併**：lifecycle 用 `incomplete` 這個 severity 表示「上限用完、沒有證明違規」；decision 用 `error` 加上特定的 code（`VERIFICATION_LIMIT`、`ANALYSIS_INCOMPLETE`、`COMPARISON_LIMIT`、`INPUT_INSPECTION_LIMIT`、`PATH_LIMIT`、`INSPECTION_LIMIT`）和外層的 `status: 'unverified'`、`verdict: 'unknown'` 表示同一件事。合成一個 severity 集合，就得改其中一邊產生的值 |
| `path` | `readonly string[]` | `SourcePath`（索引是數字） | 不改執行時的值。型別上 lifecycle 的 path 是 decision `SourcePath` 的子型別，可以共用 `SourcePath` 這個名字當上界，但 lifecycle 對外的型別要維持 `readonly string[]`（specdesk 把每一段當字串接成 JSON pointer） |
| 附加資料 | `counterexample?`、`snapshot?` | `related?`、`details?`（例如 `witness`、`runtimeDiagnostic`、`invocationPath`、`rootPhase`） | 各自保留 |
| 凍結 | `Object.freeze`（含 `path`） | 沒有 | 不改 |

可以共用的只有型別層級的基底，例如 `DiagnosticBase<Code extends string, Severity extends string, Path>`（`code`、`severity`、`message`、`path` 四個唯讀欄位），兩邊的 Diagnostic 各自延伸。這不改變任何執行時的值。

### 2.2 path 的表示法

見上表。specdesk 的 Lifecycle 檢查把 lifecycle 的 path 轉成資源內容裡的 JSON pointer（`/model/...`，`lifecycle-check.ts` 的 `modelPath`、`lifecycle-rename.ts` 的 `renameDiagnostic`）。decision 的數字索引如果之後也要轉 JSON pointer，轉出來的字串一樣，但這是 specdesk 整合層的事，套件裡不用統一。

### 2.3 預算和上限

| 項目 | lifecycle | decision |
| --- | --- | --- |
| 公開的上限 | 有，使用端可以調：`ValidationLimits`（`maxWork`、`maxDataNodes`、`maxDepth`、`maxSnapshots`、`maxTransitions`、`maxMacrostepWork`）、`AssertionLimits`、`DiffLimits`（`maxWork`、`maxSnapshots`、`maxTransitions`）、`TestPlanLimits`（再加 `maxCases`），透過 `{ validation }`、`{ analysis }` 選項傳入；不合法的上限丟 `RangeError` | 幾乎沒有。只有 `trace` 的 `traceLimit`（預設 10,000）和 `getPaths` 的 `maxPaths`；其他是內部常數：快照 1,000,000 work、深度 256（`shape.ts`），lowering 100,000，solver 2,000,000，有限窮舉 10,000 組、20,000,000 work（`finite-inputs.ts`），攤平和最佳化的大小上限 |
| 計數方式 | `EngineBudget.consume(n)`：`n > maxWork - used` 時丟出，所以剛好允許 `maxWork` 單位；有父子關係（macrostep 的子預算同時扣全域的 work）和深度上限（最多 128） | `tick(cost)`：`remaining -= cost`，小於 0 時丟出，也剛好允許上限的單位；沒有父子關係和深度 |
| 用完時 | 丟 `EngineBudgetExceeded(limit)`，上層轉成 `incomplete` 和原因（`work`、`depth`、`macrostep`、`snapshots`、`transitions`、`cases`） | 丟 `SolverLimit`、`EvaluationLimit`、`InspectionLimit` 或 `RangeError`，各自的 `catch` 只接自己那一種，轉成 `unverified`、`unknown` 或特定的 code |
| 對外看得到的數字 | `statistics.work`、`exploredSnapshots`、`maxMacrostepWork` 等；**specdesk 直接用這些數字**（`lifecycle-check.ts` 的上限、`event-path.ts` 用 `statistics.maxMacrostepWork` 估算重放成本） | 不公開 work 數 |

計數規則「剛好允許上限的單位」兩邊等價，但共用一個類別沒有好處：lifecycle 的父子預算和深度上限 decision 用不到；decision 靠錯誤類別區分是哪一種上限，換成共用的錯誤類別會讓 `catch` 接到原本不該接的錯誤。任何改動計數位置或扣的量的重構，都會改變 lifecycle 什麼時候回報 `incomplete`、`statistics` 的數字，這是 specdesk 看得到的分析結果。**建議不合併**，只統一命名慣例（上限一律 `max*`，lifecycle 內部已經一致）。

### 2.4 valid／invalid 的結果型別

| | lifecycle `define()` | decision `createDefinition()` |
| --- | --- | --- |
| 成功 | `ValidDefinition`：`{ valid: true, data: <Config 快照>, diagnostics: <warning>, statistics }`，物件本身就是之後 API 的 handle | `{ valid: true, status: 'valid', data: ValidatedDefinition, diagnostics: [] }`，handle 在 `data`，`data.definition` 是 wire 格式的快照 |
| 失敗 | `InvalidDefinition`：`{ valid: false, data: unknown, diagnostics, statistics }`；上限用完也是 `valid: false`，靠 severity `incomplete` 區分 | `{ valid: false, status: 'invalid' \| 'unverified', diagnostics }`；上限用完是 `unverified` |
| 例外 | 選項不合法丟 `RangeError`；`assertValidDefinition` 丟例外 | 不丟例外，一律回傳 |

兩邊都有 `valid` 判別欄位和 `data`、`diagnostics`，但 `data` 的意思相反（lifecycle 是原始資料的快照，decision 是 handle），handle 的位置也不同。合成一種結果型別要改 lifecycle 的整個 handle 設計（所有查詢函式都接 `ValidDefinition`），specdesk 的呼叫端全部要改，而且沒有語意上的收穫。**建議不合併**，只讓命名對稱（見第 5 節）。

其他報告型別的 status 也各自不同：lifecycle `AssertionReport` 是 `pass`、`fail`、`incomplete`，`BehaviorDiff` 是 `same`、`different`、`unaligned`、`incomplete`；decision `AnalysisReport` 是 `complete`、`incomplete`、`invalid`，`ComparisonReport` 是 `equivalent`、`different`、`unknown`、`incompatible`、`invalid`。這些字串是對外行為（specdesk 會比對 lifecycle 的 status），不改。

### 2.5 `DeepReadonly`

lifecycle 公開的 `DeepReadonly<T>`（`model-definition.ts`）和 decision 私用的 `Snapshot<T>`（`definition.ts`）定義逐字相同：`T extends object ? { readonly [K in keyof T]: X<T[K]> } : T`。**可以共用**，只是型別，沒有執行時的差異。decision 改用共用的 `DeepReadonly` 之後，`ValidatedDefinition['definition']` 的型別結構不變。

### 2.6 witness、evidence、counterexample

| 名稱 | 所在 | 內容 |
| --- | --- | --- |
| `Counterexample` | lifecycle | `{ modelPath, events, failure: EngineFailure }`：從初始狀態走到行為錯誤的事件序列 |
| `AssertionWitness` | lifecycle | 三種形狀：事件序列加快照（可以帶 `minimumSteps`）；事件序列、快照、延續和目標（`deadline` 或 `dead-end`）；事件序列加轉移和 signal |
| `BehaviorWitness` | lifecycle | 兩個版本在同一條事件序列上第一個不同的觀察 |
| `Evidence` | decision | `{ inputs, output, terminal }` |
| `ComparisonWitness` | decision | `{ inputs, before, after }`：同一組輸入在兩個版本的求值結果 |
| `details.witness` | decision 的 Diagnostic | `{ inputs }`：讓驗證失敗的輸入 |

意思都是「可以重放的具體證據」，但 lifecycle 的證據是事件序列，decision 的是輸入指派，沒有共同的欄位。**不合併**，只建議命名慣例：可以重放、證明「存在」的叫 witness，證明「違反」的叫 counterexample，兩邊已經大致這樣用。

### 2.7 JSON Schema 驗證

| | lifecycle | decision |
| --- | --- | --- |
| 公開的 schema | `bedrock/lifecycle/schema.json`（`schemas/lifecycle.json`），draft-07 | `definitionSchema`，draft 2020-12，JS 物件（`schema.ts`，深層凍結） |
| 執行時怎麼驗證 | 不用 schema：`model-compiler.ts` 手寫的結構檢查加 `define()` 的語意檢查 | 不用 Ajv：`shape.ts` 有一個小的直譯器，只支援 `definitionSchema` 用到的關鍵字 |
| Ajv | **只在測試**（`ajv` 是 devDependency；`definition.unit.test.ts`、`model-compiler.unit.test.ts`、`model-assertions.unit.test.ts`、`model-future.unit.test.ts` 用 `Ajv`） | **只在測試**（`schema.unit.test.ts`、`shape.unit.test.ts` 用 `ajv/dist/2020.js`），當成獨立的 oracle |

兩邊都沒有執行時的 Ajv，草案版本也不同。沒有可以共用的執行時程式；`ajv` 維持 devDependency。

## 3. 重複的工具程式

| 項目 | lifecycle | decision | 是否等價 | 建議 |
| --- | --- | --- | --- | --- |
| 十進位數值 | 沒有。數字只出現在上限、`within`（整數步數）和計數；可達狀態數用 `bigint`，測試計畫的分母是 bigint 轉成的十進位字串（`TestPlanDenominators`） | `values.ts`：`parseNumeric`（十進位字串轉成 `{ sign, digits, scale }`）、`compareNumeric`、`isIntegral`、`equalValues`；`numeric-theory.ts` 用 `bigint` 加 scale 做順序和整數性的求解；`runtime-values.ts` 檢查值域。全部是精確十進位，不經過 JS `number` | 不是重複：只有 decision 有 | 不搬進 core。`bedrock/expression` 建立時，Formula 的精度和四捨五入（D306）需要精確數值，到時候把 `values.ts` 原封不動搬到共用位置，decision 改 import，語意逐字保留 |
| 輸入快照和凍結 | `model-compiler.ts` 的 `snapshot(input, budget, maxDataNodes, count)`：每個節點扣 `EngineBudget` 的 work（算進 `statistics.work`），深度上限是 budget 的 `maxDepth`（≤ 128），另有 `maxDataNodes`；陣列要求原型是 `Array.prototype`；輸出的物件是一般原型（`Object.fromEntries`）；錯誤是 `DataFailure(path, incomplete)` | `shape.ts` 的 `snapshot(value, path, ancestors, budget)`：固定 1,000,000 work、深度 256；陣列不檢查原型，只檢查索引是否稠密、沒有多餘的屬性；輸出的物件是 null 原型（`Object.create(null)`）；錯誤是 `InvalidJson` 或 `InspectionLimit`；path 的索引是數字 | **不等價**：接受的輸入不同（例如原型被改過的陣列，lifecycle 拒絕、decision 接受），深度和計數不同，輸出物件的原型不同 | 不合併 |
| 深層凍結 | 快照時逐層 `Object.freeze`；診斷、統計也逐一凍結 | `schema.ts` 的 `freeze` 遞迴凍結 schema；快照時逐層凍結 | 凍結本身等價，但都和各自的快照綁在一起 | 不另外抽 |
| 穩定序列化和 digest | 沒有 digest。`snapshotKey`（`model-engine.ts`）把快照正規化後 `JSON.stringify` 當索引 key；多處用 `JSON.stringify([...])` 當 Map 的 key | 沒有 digest。`pathKey`、`targetKey`（`lowering.ts`）、`keyOf`（`structure.ts`）都是 `JSON.stringify` | 只是 Map 的 key，不是穩定 digest | 不需要共用（specdesk 的 Lifecycle digest 在 specdesk 的 `lifecycle.ts`） |
| 圖演算法 | 隱式的狀態空間：從初始快照 BFS（`model-definition.ts`、`model-factorization.ts` 的分解索引、`model-test-plan.ts`、`model-assertions.ts` 的反向排名），witness 用 `compareWitness` 排出最短、字典序最小的事件序列，每一步扣 `EngineBudget` | 顯式的結構圖：`structure.ts` 的控制流和呼叫的循環檢查，`lowering.ts` 的 Kahn 拓樸排序，`numeric-theory.ts` 的 SCC，`graph.ts` 的 `getPaths` 路徑列舉（`maxPaths`） | **不等價**：圖的來源、走訪順序和預算都不同；lifecycle 的走訪順序決定 witness 和 `statistics`，是對外的分析結果 | 不合併 |
| budget 計數 | 見 2.3 | 見 2.3 | 計數規則等價，父子關係、深度和錯誤類別不同 | 不合併 |
| 錯誤類別 | 公開：`SnapshotError(code, path)`、`ObservableBudgetError`；內部：`EngineBudgetExceeded`、`DataFailure`、`AnalysisLimit`、`ExplorationLimit`、`DiffBudgetExceeded`、`PlanLimit` | 全部內部：`SolverLimit`、`EvaluationLimit`、`InspectionLimit`、`InvalidJson`、`ContractFault`；公開 API 不丟例外 | 各自的 `catch` 依類別分流 | 不合併 |

## 4. specdesk 依賴的部分

specdesk 只用 `bedrock/lifecycle`，沒有用 `bedrock/decision`、`bedrock/lifecycle/vue`。`app/` 和 `server/` 沒有直接 import。

### 4.1 import 的名稱

| 檔案 | 值 | 型別 |
| --- | --- | --- |
| `src/platform/semantic/lifecycle-check.ts` | `define`、`verifyAssertions` | `AssertionLimits`、`AssertionReport`、`AssertionResult`、`Definition`、`Diagnostic`（別名 `MerifoldDiagnostic`）、`ValidationLimits` |
| `src/platform/semantic/lifecycle-lint.ts` | `getReachableStateCount`、`getReachableStates`、`getReachableTransitions`、`isFinalState` | `Definition`、`ValidDefinition` |
| `src/platform/semantic/derived-paths.ts` | `generateTestPlan` | `Snapshot`、`TestPlanLimits` |
| `src/platform/semantic/event-path.ts` | `getEnabledEvents`、`getInitialState`、`transition` | `Snapshot`、`ValidDefinition` |
| `src/platform/semantic/lifecycle-rename.ts` | `renameConfig` | `Diagnostic`（別名 `MerifoldDiagnostic`）、`Rename`、`RenameChange` |
| `tests/lifecycles.test.ts` | `define`；`vi.mock` 包住 `define` 計數 | — |
| `tests/lifecycle-rename.test.ts` | `analyzeTestPlanImpact`、`assertValidDefinition`、`compareBehavior`、`define`、`generateTestPlan`、`renameConfig`；`vi.mock` 換掉 `renameConfig` | `Config` |
| `tests/lifecycle-lint.test.ts` | `define`、`getEnabledEvents`、`getReachableStates`、`transition` | `ValidDefinition` |
| `tests/derived-paths.test.ts` | `generateTestPlan` | — |

合計 14 個值、12 個型別（在多個檔案出現的只算一次）。改名時這 9 個檔案的 import、`vi.mock` 裡的屬性名稱和程式碼裡的呼叫要一起改。

### 4.2 用到的欄位和字串值

- Diagnostic：`severity` 的三個值（`error`、`incomplete`、`warning`）、`code`、`message`、`path`、`snapshot`、`counterexample.events`。
- `Definition.valid`、`statistics.compiledModels`、`statistics.maxMacrostepWork`。
- `AssertionReport.status`、`AssertionResult` 的 `status`（`pass`、`fail`、`incomplete`）、`reason`、`path`、`witness` 的 `snapshot`、`transition`。
- `TestPlan.scopes`、`reason`（`cases` 等）和案例的步驟；`TestPlanLimits.maxCases`。
- `RenameResult.ok`、`config`、`changes`（`path`、`before`、`after`）、`diagnostics`。

### 4.3 diagnostic code

- **直接比對**：`lifecycle-rename.ts` 的 `renameDiagnostic` 比對 `INVALID_RENAME`（轉成 `lifecycle.invalid_rename`）和 `VALIDATION_BUDGET_EXCEEDED`（轉成 `lifecycle.check_incomplete`），其他一律轉成 `lifecycle.model_invalid`。
- **放進訊息**：`lifecycle-check.ts` 的 `describe` 產生 `merifold <CODE>: <message>`，`lifecycle-rename.ts` 產生 `... (11 §7.6): <CODE>: <message>`。這些訊息透過 HTTP、MCP 和衍生索引的驗證結果給使用者看。就我查到的範圍（`lifecycle-check.ts`、`derived-index/validate.ts`、`database/schema.ts`），它們在讀取和驗證時計算，沒有看到存進資料庫或 Workspace；這一點沒有逐一核對所有呼叫端。
- **測試比對訊息裡的 code**：`tests/lifecycles.test.ts` 比對 `UNKNOWN_TRANSITION_TARGET`、`DEAD_END_STATE`，`tests/lifecycle-lint.test.ts` 比對 `UNREACHABLE_STATE`。
- **i18n**：`app/i18n/locales/*.json` 的 key 是 specdesk 自己的 code（`lifecycle.model_invalid`、`lifecycle.define_warning`、`lifecycle.check_incomplete`…），沒有直接對應 merifold 的 code；但 `en-US.json` 的 `lifecycle.model_invalid`、`lifecycle.model_extra_field` 文字寫了「merifold」。
- **specdesk 自己的 code 已經用 `lifecycle.*`、`decision_table.*`、`event_path.*` 這些 namespace**（`src/platform/derived-index/validate.ts` 的表）。

### 4.4 Workspace 和資料庫裡存的資料

| 資料 | 位置 | 綁住的格式 | 依據 |
| --- | --- | --- | --- |
| Lifecycle 資源的 `model` | `semantic/lifecycles/<id>.json` | lifecycle 的 Config：所有欄位名稱（`kind`、`id`、`initial`、`states`、`on`、`type`、`emits`、`defs`、`members`、`events`、`routes`、`finalMembers`、`assertions`、`observables`，以及 assertion、predicate、route 裡的欄位）和字串值（`'fsm'`、`'composition'`、`'final'`、assertion 和 predicate 的 `kind`） | D250：Config 格式改變等於 Workspace 的 schema 改變 |
| Lifecycle 改名紀錄 | 變更集的資料表（`src/platform/database/schema.ts`）和 commit trailer（`src/platform/change-sets/trailers.ts`） | `renameConfig` 的 `Rename`：`{ kind, path?, from, to }`，`kind` 是 `state`、`event`、`signal`、`observable`、`member` | D287 |
| Config 的 schema | `tests/lifecycles.test.ts` 釘住 `bedrock/lifecycle/schema.json` 的 sha256（和 npm 上 `@deviltea/merifold@0.2.0` 的 `schema.json` 逐 byte 相同） | schema 一改測試就失敗 | D250 |

**型別名稱可以改**（`Config` 改成 `LifecycleConfig` 不影響存的資料）；**欄位名稱和字串值不能改**。decision 的 wire 格式目前沒有存在任何 Workspace 裡，但 specdesk 之後採用時同樣算 Workspace 的 schema（26 §6.2 的待決問題）。

## 5. 建議的整合設計

### 5.1 subpath

維持 D310 的 `bedrock/lifecycle`、`bedrock/lifecycle/vue`、`bedrock/lifecycle/schema.json`、`bedrock/decision`，之後加 `bedrock/expression`。

**暫時不開公開的 `bedrock/core`。** 盤點的結果是：能不改語意共用的只有三個型別（`DeepReadonly`、`SourcePath`、`DiagnosticBase`），執行時沒有可以共用的程式。為三個型別開一個公開的 subpath，使用端多一個 import 來源，卻沒有實質的共用。建議：

- 建立內部的 `src/core/`，放共用的型別。用到它的 subpath 自己 re-export（例如 `bedrock/lifecycle` 照舊 export `DeepReadonly`），使用端不用知道 core。
- 等 `bedrock/expression` 建立、真的出現兩個以上模組共用的**執行時**程式（例如精確十進位、Expression 的常值）時，再決定要不要公開 `bedrock/core`。到那時要把 tsdown 改成同一份建置，讓各個 subpath 共用同一份 chunk，否則同一個類別會在兩個 bundle 各有一份，`instanceof` 和 WeakMap 的身分會分裂。

如果 owner 偏好現在就開 `bedrock/core`，內容就是上面三個型別，不含 budget、結果型別和十進位數值（理由見 2.3、2.4、第 3 節）。

### 5.2 命名規則（前綴）

1. **兩個模組都有的名稱**：兩邊都加模組前綴（`Assertion`、`Definition`、`Diagnostic`）。
2. **一邊獨有、但是 bedrock 層級的泛用詞**：加該模組的前綴。泛用詞指 Definition、Diagnostic、Assertion、Config、Snapshot、Runtime、Counterexample、Validation、Diff、Expression、Predicate、Literal、Node、Graph、Evidence、Analysis、Comparison、Evaluation、Trace、Value、Inputs、Paths，以及衍生出來的 `*Limits`、`*Options`、`*Report`、`*Result`。
3. **已經帶模組特有領域詞的名稱不改**：TestPlan、Behavior、Rename、FSM、Composition、Member、Route、Observable、State、Event、Signal、Transition、Branch、Flatten、Optimization、Narrowing、Transformation、Engine、Microstep 等。
4. **函式**：泛用動詞改成「動詞加模組名詞」（`defineLifecycle`、`defineDecision`、`evaluateDecision`）；已經帶領域詞的不改（`generateTestPlan`、`getReachableStates`、`transition`）。
5. **字串常值一律不改**：diagnostic code、`status`、`kind`、`reason`、`verdict` 的值和 Config、wire 格式的欄位名稱。這些是行為和資料，不是名稱。

`defineLifecycle` 和 `defineDecision` 名稱對稱，但回傳的結果形狀不同（2.4），文件要寫清楚，不要讓名稱暗示兩者可以互換。

### 5.3 namespace 物件和前綴命名的比較

| 面向 | namespace 物件（`import { lifecycle } from 'bedrock'`） | 前綴命名（`import { defineLifecycle } from 'bedrock/lifecycle'`） |
| --- | --- | --- |
| 套件結構 | 要有根入口 `bedrock`，D310 的 exports 沒有根入口；根入口一次載入所有模組 | 照 D310 的 subpath，不用根入口 |
| 載入和隔離 | 根入口會連 decision 一起載入；打包工具對 `export * as` 的 tree-shaking 通常可行，但屬性存取的寫法容易讓它失效。lifecycle 和 decision 的使用端檢查（瀏覽器 bundle 不含 Vue、decision 的 schema bundle 不含驗證程式）要重新設計 | subpath 天然隔離，現有的使用端檢查照用 |
| 型別 | `lifecycle.Definition` 寫起來清楚，但 hover、錯誤訊息和 `.d.mts` 裡顯示的仍是 `Definition`，搜尋時分不出是哪一個 | 名稱本身就唯一，搜尋、錯誤訊息、文件都分得出來 |
| specdesk 的呼叫端 | 改成 `lifecycle.define(...)`；specdesk 自己也有 `Diagnostic`（`src/domain/validation`），現在要寫 `Diagnostic as MerifoldDiagnostic`，namespace 之後可以寫 `lifecycle.Diagnostic` | 改成 `defineLifecycle(...)`；`LifecycleDiagnostic` 不再撞名，不用別名 |
| 測試替身 | `vi.mock('bedrock')` 要換掉巢狀物件的屬性 | `vi.mock('bedrock/lifecycle')` 照舊換掉單一 export |
| 名稱長度 | 短 | 長一些（`compareLifecycleBehavior`） |

**建議採用前綴命名**，不做 namespace 物件。喜歡 namespace 寫法的使用端，現在就可以寫 `import * as lifecycle from 'bedrock/lifecycle'`，套件不用另外支援。

### 5.4 Diagnostic

- **形狀**：不合成一種執行時的形狀。改成 `LifecycleDiagnostic` 和 `DecisionDiagnostic` 兩個型別，都延伸內部的 `DiagnosticBase`。severity 各自保留（lifecycle 的 `incomplete`、decision 的 `info`），理由見 2.1。
- **code 的型別**：decision 新增 `DecisionDiagnosticCode` 聯集（現在用到的 38 個值），`DecisionDiagnostic.code` 從 `string` 收窄成它；lifecycle 的 `DiagnosticCode` 改名 `LifecycleDiagnosticCode`。只改型別。
- **code 的值不加 namespace**（不改成 `lifecycle.INVALID_STATE`、`decision.INPUT_DOMAIN`）。理由：
  1. specdesk 自己的 diagnostic code 已經用 `lifecycle.*` 這個 namespace（`lifecycle.model_invalid`、`lifecycle.invalid_rename`、`lifecycle.check_incomplete`…），也有 `decision_table.*`。bedrock 的 code 再用 `lifecycle.` 開頭，兩層的 code 會混在同一個命名空間，讀的人分不出哪個是套件的、哪個是 specdesk 的。
  2. specdesk 把套件的 code 原樣放進訊息，三個測試比對訊息裡的 code，`lifecycle-rename.ts` 直接比對兩個 code。改值會改變使用者看到的訊息和整合層的分流，屬於行為改變。
  3. 兩邊的 code 沒有重複的值（lifecycle 的 33 個和 decision 的 38 個沒有交集），不加 namespace 也不會混淆；需要知道來源時，看型別（`LifecycleDiagnostic` 或 `DecisionDiagnostic`）就夠了。
- 如果之後 specdesk 需要在同一個列表裡混放兩邊的診斷，建議由 specdesk 的整合層加上自己的來源欄位，不改套件的 code。

### 5.5 共用的型別放哪裡

| 型別 | 位置 | 對外 |
| --- | --- | --- |
| `DeepReadonly<T>` | `src/core/types.ts` | `bedrock/lifecycle` 照舊 export；decision 內部的 `Snapshot<T>` 改用它，`bedrock/decision` 也 export |
| `SourcePath` | `src/core/types.ts` | `bedrock/decision` 照舊 export；lifecycle 的 path 維持 `readonly string[]` |
| `DiagnosticBase<Code, Severity, Path>` | `src/core/diagnostic.ts` | 不 export（使用端用各模組的 Diagnostic） |

### 5.6 實作的順序和驗證（給下一輪）

1. 建 `src/core/`，搬共用型別；dist 的執行時程式碼要和這一輪逐字相同（型別只影響 `.d.mts`）。
2. 依第 6 節改名，specdesk 的 9 個檔案一起改。測試名稱（`describe`、`it`）和字串常值不改；測試數維持 655。
3. 驗證：bedrock 的測試、coverage、typecheck、打包後的使用端檢查；`dist` 的 `.mjs` 除了 export 名稱以外逐字比對；specdesk `pnpm check`；`tests/lifecycles.test.ts` 的 schema sha256 不變；跑完整的 mutation（lifecycle 和 decision 各一次，門檻 90），和遷移時的分數比較。

## 6. 命名對照表

「specdesk」欄：**用** 表示 specdesk 的原始碼或測試用到，改名時要一起改。字串常值、Config 和 wire 格式的欄位名稱都不在表裡，一律不改（4.4、5.2 第 5 條）。

### 6.1 `bedrock/lifecycle` 的值

| 舊名 | 新名 | specdesk |
| --- | --- | --- |
| `define` | `defineLifecycle` | 用 |
| `assertValidDefinition` | `assertValidLifecycle` | 用（測試） |
| `createRuntime` | `createLifecycleRuntime` | |
| `verifyAssertions` | `verifyLifecycleAssertions` | 用 |
| `compareBehavior` | `compareLifecycleBehavior` | 用（測試） |
| `compareAssertions` | `compareLifecycleAssertions` | |
| `renameConfig` | `renameLifecycleConfig` | 用 |
| `SnapshotError` | `LifecycleSnapshotError` | |
| `analyzeTestPlanImpact` | 不變 | 用（測試） |
| `generateTestPlan` | 不變 | 用 |
| `transition` | 不變 | 用 |
| `getInitialState`、`getObservables`、`getEnabledEvents`、`isFinalState` | 不變 | `getInitialState`、`getEnabledEvents`、`isFinalState` 用 |
| `getReachableStateCount`、`getReachableStates`、`getReachableTransitions`、`getFinalStates`、`getDeadEndStates` | 不變 | 前三個用 |
| `getDeclaredStates`、`getDeclaredTransitions`、`getUnreachableStates` | 不變 | |
| `ObservableBudgetError` | 不變 | |

### 6.2 `bedrock/lifecycle` 的型別

| 舊名 | 新名 | specdesk |
| --- | --- | --- |
| `Definition` | `LifecycleDefinition` | 用 |
| `ValidDefinition` | `ValidLifecycleDefinition` | 用 |
| `InvalidDefinition` | `InvalidLifecycleDefinition` | |
| `DefineOptions` | `DefineLifecycleOptions` | |
| `ValidationLimits` | `LifecycleValidationLimits` | 用 |
| `ValidationStatistics` | `LifecycleValidationStatistics` | |
| `Counterexample` | `LifecycleCounterexample` | |
| `Diagnostic` | `LifecycleDiagnostic` | 用 |
| `DiagnosticCode` | `LifecycleDiagnosticCode` | |
| `Config` | `LifecycleConfig` | 用（測試） |
| `Assertion` | `LifecycleAssertion` | |
| `AssertionLimits` | `LifecycleAssertionLimits` | 用 |
| `AssertionOptions` | `LifecycleAssertionOptions` | |
| `AssertionReport` | `LifecycleAssertionReport` | 用 |
| `AssertionResult` | `LifecycleAssertionResult` | 用 |
| `AssertionStatistics` | `LifecycleAssertionStatistics` | |
| `AssertionWitness` | `LifecycleAssertionWitness` | |
| `AssertionDelta` | `LifecycleAssertionDelta` | |
| `AssertionDiff` | `LifecycleAssertionDiff` | |
| `DiffLimit` | `LifecycleDiffLimit` | |
| `DiffLimits` | `LifecycleDiffLimits` | |
| `DiffOptions` | `LifecycleDiffOptions` | |
| `DiffStatistics` | `LifecycleDiffStatistics` | |
| `Snapshot` | `LifecycleSnapshot` | 用 |
| `Runtime` | `LifecycleRuntime` | |
| `DeepReadonly` | 不變（移到 `src/core`，照舊從這裡 export） | |
| `FSMConfig`、`FSMStateConfig`、`FSMTransitionFilter`、`CompositionConfig`、`MemberEvent`、`MemberSignal`、`Route` | 不變 | |
| `SnapshotPredicate`、`TransitionPredicate` | 不變 | |
| `AlignmentFailure`、`BehaviorAlignment`、`BehaviorDiff`、`BehaviorDiffOptions`、`BehaviorField`、`BehaviorObservation`、`BehaviorProjection`、`BehaviorWitness`、`InterfaceDelta`、`NameDelta` | 不變 | |
| `TestCaseImpact`、`TestPlanImpact`、`TestPlanImpactOptions` | 不變 | |
| `TestPlan`、`TestPlanCase`、`TestPlanCounts`、`TestPlanCoverage`、`TestPlanDenominators`、`TestPlanLimit`、`TestPlanLimits`、`TestPlanObservation`、`TestPlanOptions`、`TestPlanScope`、`TestPlanStatistics`、`TestPlanStep` | 不變 | `TestPlanLimits` 用 |
| `EngineFailure`、`FailureFrame`、`MicrostepTrace`、`PendingEvent`、`SkippedRoute` | 不變 | |
| `Observables` | 不變 | |
| `Rename`、`RenameChange`、`RenameKind`、`RenameResult` | 不變（`Rename` 的欄位存在變更集和 trailer，D287） | `Rename`、`RenameChange` 用 |
| `TransitionHandler`、`TransitionPayload` | 不變 | |
| `DeclaredTransitionOf`、`EventOf`、`ObservableOf`、`ObservablesOf`、`SignalOf`、`StateKeyOf`、`StateOf`、`TransitionFilter`、`TransitionOf`、`TransitionResultOf` | 不變 | |

### 6.3 `bedrock/lifecycle/vue`

| 舊名 | 新名 | specdesk |
| --- | --- | --- |
| `useRuntime` | `useLifecycleRuntime` | |
| `UseRuntimeOptions` | `UseLifecycleRuntimeOptions` | |
| 其他 | 和 `bedrock/lifecycle` 相同（直接 re-export） | |

`bedrock/lifecycle/schema.json`：路徑和內容都不變。

### 6.4 `bedrock/decision` 的值

| 舊名 | 新名 |
| --- | --- |
| `createDefinition` | `defineDecision` |
| `evaluate` | `evaluateDecision` |
| `trace` | `traceDecision` |
| `analyze` | `analyzeDecision` |
| `compareDefinitions` | `compareDecisions` |
| `inspectDefinition` | `inspectDecision` |
| `flattenDefinition` | `flattenDecision` |
| `optimizeDefinition` | `optimizeDecision` |
| `getGraph` | `getDecisionGraph` |
| `getPaths` | `getDecisionPaths` |
| `definitionSchema` | `decisionSchema` |

specdesk 目前都沒有用。

### 6.5 `bedrock/decision` 的型別

| 舊名 | 新名 |
| --- | --- |
| `Definition` | `DecisionDefinition` |
| `ValidatedDefinition` | `ValidatedDecisionDefinition` |
| `CreateDefinitionResult` | `DefineDecisionResult` |
| `Diagnostic` | `DecisionDiagnostic` |
| （新增） | `DecisionDiagnosticCode` |
| `Assertion` | `DecisionAssertion` |
| `Expression` | `DecisionExpression` |
| `Predicate` | `DecisionPredicate` |
| `Literal` | `DecisionLiteral` |
| `NumericLiteral` | `DecisionNumericLiteral` |
| `Node` | `DecisionNode` |
| `ScalarDomain` | `DecisionScalarDomain` |
| `OutputDomain` | `DecisionOutputDomain` |
| `Evidence` | `DecisionEvidence` |
| `AnalysisTarget` | `DecisionAnalysisTarget` |
| `AnalysisQuery` | `DecisionAnalysisQuery` |
| `AnalysisItem` | `DecisionAnalysisItem` |
| `AnalysisReport` | `DecisionAnalysisReport` |
| `ComparisonCheck` | `DecisionComparisonCheck` |
| `ComparisonKind` | `DecisionComparisonKind` |
| `ComparisonReport` | `DecisionComparisonReport` |
| `ComparisonWitness` | `DecisionComparisonWitness` |
| `EvaluationResult` | `DecisionEvaluationResult` |
| `TraceEvent` | `DecisionTraceEvent` |
| `TraceResult` | `DecisionTraceResult` |
| `RuntimeValue` | `DecisionValue` |
| `RecordValue` | `DecisionRecordValue` |
| `RuntimeInputs` | `DecisionInputs` |
| `Graph` | `DecisionGraph` |
| `GraphEdge` | `DecisionGraphEdge` |
| `GraphVertex` | `DecisionGraphVertex` |
| `GraphProjection` | `DecisionGraphProjection` |
| `GraphResult` | `DecisionGraphResult` |
| `InspectionGraphs` | `DecisionInspectionGraphs` |
| `InspectionResult` | `DecisionInspectionResult` |
| `PathsOptions` | `DecisionPathsOptions` |
| `PathsReport` | `DecisionPathsReport` |
| `SourcePath` | 不變（移到 `src/core`，照舊從這裡 export） |
| `BranchCase`、`EffectiveCondition`、`StructuralPath`、`NarrowingObligation`、`FlattenReport`、`OptimizationReport`、`TransformationProvenance` | 不變 |

`Literal`、`NumericLiteral`、`ScalarDomain`、`Expression`、`Predicate` 加前綴之後，`bedrock/expression` 可以自由使用這些名字。之後如果訂單付款 spike 決定 decision 改用 expression 的常值和運算式（D307 的待決問題），再把 decision 的型別改成 expression 的型別。

### 6.6 diagnostic code

全部**不變**，只多了型別名稱。`LifecycleSnapshotError`（原 `SnapshotError`）的 `code`（`INVALID_SNAPSHOT`、`UNKNOWN_STATE`、`UNREACHABLE_SNAPSHOT`）也不變。

| 模組 | code | 型別 | specdesk |
| --- | --- | --- | --- |
| lifecycle | `INVALID_DATA`、`INVALID_CONFIG`、`INVALID_ASSERTION`、`INVALID_OBSERVABLE`、`INVALID_ID`、`INVALID_INITIAL`、`INVALID_STATES`、`INVALID_STATE`、`INVALID_STATE_TYPE`、`INVALID_TRANSITIONS`、`INVALID_TRANSITION_TARGET` | `LifecycleDiagnosticCode` | 放進訊息 |
| lifecycle | `UNKNOWN_INITIAL_STATE`、`UNKNOWN_TRANSITION_TARGET`、`FINAL_STATE_HAS_TRANSITIONS`、`UNKNOWN_DEFINITION`、`DEFINITION_CYCLE`、`UNKNOWN_MEMBER`、`UNKNOWN_EVENT`、`UNKNOWN_SIGNAL`、`UNMATCHED_SIGNAL_FILTER`、`INVALID_FINAL_CONTRACT` | 同上 | 放進訊息；`UNKNOWN_TRANSITION_TARGET` 有測試比對 |
| lifecycle | `VALIDATION_BUDGET_EXCEEDED` | 同上 | **直接比對**（`lifecycle-rename.ts`） |
| lifecycle | `ROUTE_EVENT_UNAVAILABLE`、`INPUT_CONFLICT`、`NONTERMINATING_MACROSTEP` | 同上 | 放進訊息 |
| lifecycle | `DEAD_END_STATE`、`UNREACHABLE_FINAL`、`NEVER_ENABLED_EVENT`、`UNREACHABLE_STATE`、`UNTRIGGERED_ROUTE`、`OPTIONAL_ROUTE_NEVER_DELIVERED`、`UNUSED_DEFINITION` | 同上（warning） | 放進訊息；`DEAD_END_STATE`、`UNREACHABLE_STATE` 有測試比對 |
| lifecycle | `INVALID_RENAME` | 同上 | **直接比對**（`lifecycle-rename.ts`） |
| decision | `JSON_INVALID`、`SCHEMA_INVALID`、`INSPECTION_LIMIT` | `DecisionDiagnosticCode`（新增） | |
| decision | `NODE_NOT_FOUND`、`INPUT_NOT_FOUND`、`BINDING_NOT_FOUND`、`DECISION_NOT_FOUND`、`FIELD_NOT_FOUND`、`CONTROL_FLOW_CYCLE`、`DECISION_CYCLE`、`BINDING_CYCLE`、`ARGUMENT_MISSING`、`ARGUMENT_UNEXPECTED`、`RECORD_FIELD_MISSING`、`RECORD_FIELD_UNEXPECTED`、`RECORD_NESTED`、`FIELD_OF_SCALAR`、`TYPE_INCOMPATIBLE`、`PREDICATE_TYPE_INCOMPATIBLE`、`RESULT_OUTSIDE_ASSERTION` | 同上 | |
| decision | `INPUT_DOMAIN_EMPTY`、`INPUT_CONTRACT_UNDEFINED`、`DECISION_NOT_TOTAL`、`VERIFICATION_LIMIT`、`VERIFICATION_MISMATCH` | 同上 | |
| decision | `DEFINITION_NOT_VALIDATED`、`INPUT_INVALID`、`INPUT_DOMAIN`、`INPUT_CONSTRAINT`、`INPUT_INSPECTION_LIMIT`、`OUTPUT_DOMAIN` | 同上 | |
| decision | `QUERY_INVALID`、`PATH_LIMIT`、`ANALYSIS_INCOMPLETE`、`COMPARISON_LIMIT`、`COMPARISON_MISMATCH`、`COMPARISON_INPUT_DOMAIN`、`COMPARISON_OUTPUT_DOMAIN` | 同上 | |

decision 的 38 個 code 是從原始碼裡的字串常值收集的（`grep` 非測試檔），建立 `DecisionDiagnosticCode` 時要用型別檢查確認沒有漏掉動態組出來的 code（目前所有 `code` 參數都是常值或常數）。

### 6.7 規模

| 範圍 | 改名 | 不變 |
| --- | --- | --- |
| lifecycle 的值（24） | 8 | 16 |
| lifecycle 的型別（82） | 25 | 57 |
| Vue subpath 的新增名稱（2） | 2 | 0 |
| decision 的值（11） | 11 | 0 |
| decision 的型別（44），加 1 個新增 | 36 個改名、1 個新增 | 8 |
| diagnostic code（33 + 38） | 0 | 71 |

specdesk 用到的 26 個名稱裡有 14 個要改，分布在 9 個檔案：值 5 個（`define`、`assertValidDefinition`、`verifyAssertions`、`compareBehavior`、`renameConfig`），型別 9 個（`Definition`、`ValidDefinition`、`ValidationLimits`、`Diagnostic`、`Config`、`AssertionLimits`、`AssertionReport`、`AssertionResult`、`Snapshot`）。`MerifoldDiagnostic` 這個別名可以拿掉。

## 7. 風險和不確定處

- **「不改語意」的驗證範圍**：改名本身不改執行時的值，但 `dist` 的 export 名稱和 chunk 內容會變，不能再逐字比對整個檔案；要改成「去掉名稱之後逐字相同」加上測試和 mutation。mutation 的完整執行很久（遷移時 lifecycle 約 15 分鐘，decision 用 concurrency 10 約 43 分鐘），decision 的分數離門檻只有 0.54 個百分點（docs/packages/README.md 的遷移紀錄），改名之後要重跑確認。
- **decision code 清單**：38 個是從字串常值收集的，沒有對照 decision 的文件逐一核對；`DecisionDiagnosticCode` 建立時用型別檢查補齊。
- **前綴的範圍是判斷**：第 5.2 節的泛用詞清單（例如 `Diff*` 加前綴、`Behavior*` 不加）是我依「放在同一個 specdesk 檔案裡會不會看不出來源」判斷的，owner 可能想要更少或更多前綴。最保守的版本是只改 1.1 的三組同名型別和 decision 的 `Expression`、`Predicate`、`Literal`。
- **和 specdesk 的概念撞名**：specdesk 有自己的 Decision（審查留言串的決定，`thread.json`）和決策表（`decision_table.*`）。`bedrock/decision` 的名稱是 D310 定的；specdesk 的程式碼裡同時出現兩種 Decision 時，`DecisionDefinition` 這類前綴也只能區分 bedrock 內部，和 specdesk 的 Decision 仍然要靠模組路徑區分。
- **使用者看得到的「merifold」字樣**：specdesk 的訊息（`merifold <CODE>: ...`、`merifold renameConfig refused ...`）、i18n 文字（「not a valid merifold model」）、MCP 和 HTTP 的工具說明都寫 merifold。這一輪照 D310 只改套件，沒有改這些文字；要不要改成 lifecycle 或 bedrock，是 UX 文字的決定，改了會讓比對訊息的測試跟著改。
- **共用型別的 re-export**：`DeepReadonly` 從兩個 subpath 都 export 時，型別相同不會衝突；但 `.d.mts` 由兩份 tsdown 建置各自產生，同一個型別會出現在兩份宣告檔裡。只是型別，不影響執行；之後改成同一份建置時會合併。
- **會推翻這份設計的證據**：如果 `bedrock/expression` 的 spike 顯示 decision 的 `Literal`、`Expression` 應該直接成為共用的 Expression，6.5 的前綴就只是過渡，會再改一次；如果 owner 決定公開 `bedrock/core`，5.1 和 5.5 的位置要改，命名規則不變。

## 8. F-05：搬進 `bedrock/lifecycle` 的分析（D325、D344）

11 §7.4「搬進 `bedrock/lifecycle`」〔推得：D325〕列的六項在 F-05 搬進 bedrock，specdesk 改用它們，specdesk 自己的可達圖列舉（`lifecycle-lint.ts` 的 `lifecycleGraph`）和上限（`LIFECYCLE_GRAPH_MAX_STATES`、`LIFECYCLE_GRAPH_MAX_TRANSITIONS`）刪掉，預算只剩 bedrock 一套。第 6 節的前綴規則照用：新的名稱都帶 `Lifecycle`，用通用的說法（member、狀態、事件集合、merge 表、事件序列），不提 SpecDesk。文件在 `packages/bedrock/docs/lifecycle/README.md` 的「可達圖上的分析」。

| 11 §7.4 的一項 | 新的值 | 新的型別 | 模組 | specdesk 的呼叫端 |
| --- | --- | --- | --- | --- |
| 可用事件表 | `getLifecycleEnabledEventTable` | `LifecycleEnabledEventTable`、`LifecycleEnabledEventRow`、`LifecycleEnabledTransition` | `model-analysis.ts` | `lifecycle-lint.ts` 的 `enabled` 檢視（截斷到 1000 列、狀態 key 留在 specdesk） |
| 有沒有改變狀態的可達轉換（空的狀態機） | `hasLifecycleStateChangingTransition` | `LifecycleStateChangeCheck` | `model-analysis.ts` | `lifecycle.empty_state_machine`（「改寫成 Rule」的訊息和種類留在 specdesk） |
| 只用一組指定事件時走不到 final 的可達狀態 | `findLifecycleStatesUnableToFinish` | `LifecycleFinishQuery`、`LifecycleStatesUnableToFinish` | `model-analysis.ts` | `lifecycle.user_cannot_finish`（選出使用者能無條件發動的事件、排除過渡步驟、D296 的資訊歸屬留在 specdesk） |
| 可達快照在某些 member 上的投影，可以限定某個事件可以發生 | `getLifecycleReachableProjections` | `LifecycleProjectionQuery`、`LifecycleReachableProjections` | `model-analysis.ts` | 還沒有：跨模型 guard 檢查（D263、D282）的組合是 P1-33，留在 specdesk |
| 折疊（投影到一個 member、依 merge 表合併、非決定性） | `foldLifecycle` | `LifecycleFoldSpec`、`LifecycleFoldView`、`LifecycleFoldEdge`、`LifecycleFoldNondeterminism` | `model-fold.ts` | `lifecycle.fold_nondeterministic` 和 `folded` 檢視（fold 鏈的正規化、D301 的診斷、mermaid 留在 specdesk） |
| 事件序列重放和第一個走不通的位置 | `replayLifecycleEvents` | `LifecycleReplay` | `model-replay.ts` | `event-path.ts` 的重放（D110 的引用解析、診斷種類、「經過檢查」留在 specdesk） |
| 共用的上限 | — | `LifecycleAnalysisLimits`、`LifecycleAnalysisOptions`、`LifecycleAnalysisLimit`、`LifecycleAnalysisIncomplete` | `model-analysis.ts` | `lifecycle-lint.ts` 的 `lifecycleAnalysisLimits()`、`event-path.ts` 的 `eventPathReplayMaxWork()`（D427 之後照設定換算） |

- **規模**：lifecycle 的公開值從 24 個變成 30 個，型別多 17 個；沒有新的 diagnostic code（用完上限回傳 `{ status: 'incomplete', reason }`，`reason` 沿用 `BudgetLimit` 加上 `snapshots`、`transitions`，和測試計畫一樣）。
- **預算**（2.3 節的 lifecycle 欄）：分析用同一個 `EngineBudget`，上限是 `maxWork`、`maxSnapshots`、`maxTransitions`，預設和測試計畫相同（10,000,000、50,000、250,000）。可達圖取自 `defineLifecycle` 已驗證的索引，只重新求值已驗證的邊，沒有第二個排程器；可達快照數超過 `maxSnapshots` 時不列舉。四種用可達圖的分析依 definition 和上限快取同一份圖。
- **既有行為不變**（D310）：既有的 API、測試和 mutation 的範圍只多了三個模組，既有的測試內容沒有改。
- **specdesk 看得到的差異**：lint 和檢視的輸出和改之前相同（`tests/lifecycle-analysis-outputs.test.ts` 在改之前產生的快照：四份 fixture、cross 模型、400 份隨機 Lifecycle）。「相同」指預算以內；預算邊界上有兩項行為變化（上限數值依 D250 在實作時決定）：(1) 整合層檢查多了工作量的上限 2,000 萬：之前在狀態和轉換上限以內就能完成的寬模型（例如 11 個獨立開關加 100 個共用開關，4,096 個狀態、約 4.9 萬條轉換），現在回報 `lifecycle.check_incomplete`，`enabled`、`folded` 檢視變成 `unavailable`；之前這類模型要跑約 6～71 秒（這幾個數字是 F-05 review 在開發機上量的）。(2) `eventPath` 的重放從「步數 × 最大的 macrostep」的估計改成 bedrock 實際扣的工作量：之前估計超過就回報 unknown，現在可能重放完成（walked），或在用完預算之前走不通而變成 blocked（已知矛盾）；實際也超過時要先走到用完才停；`event_path.replay_incomplete` 的訊息改成寫停在第幾步。
