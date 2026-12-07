# Verdifold：R0 規格和實作基準

**日期：** 2026-12-06（Asia/Taipei）
**狀態：** 接受的 R0 基準。M1 到 M6 已實作，並在本機驗證過。
**專案名稱：** Verdifold（`@deviltea/verdifold`），套件放在 `DevilTea/specdesk`。

這份文件彙整設計討論中接受的決定。下面的規範性敘述描述商定的語意和架構。示意用的 wire 語法、還沒解決的細節和實作建議都會明確標示；它們不是新核准的公開契約。

## 1. 目的和範圍

Decision Graph 是可序列化、可組合的表示方式，表達一個在宣告的輸入值域上純粹、決定性、會終止的決策函式。它沒有狀態，可以在執行之前分析。

正規的控制流表示是有向無環圖（DAG）。決策樹、路徑和決策表都是衍生的檢視，不是互相競爭的正規格式。共用的下游節點不需要複製。

R0 包括 schema、精確的值和 predicate、definition、組合、結構和語意驗證、求值和 trace、圖和路徑的檢視、可達性、branch 遮蔽、有效條件、witness 和 assertion 驗證。

不在範圍內：任意計算、算術、使用者自訂的 predicate 或運算子、內嵌的可執行函式、外部副作用、可變狀態、循環或遞迴、隱含的資料取得、自動最佳化、圖的攤平，以及行為等價和 diff（最後這一組屬於之後的 R0.5 功能階段）。外部計算和外部資料必須當成輸入提供。

## 2. 語意的值模型

| 值域 | 意思 |
| --- | --- |
| boolean | true、false |
| integer | 任意精度的數學整數 |
| number | 任意精度的有限小數，包含所有整數 |
| enum | 明確列出的有限允許值集合 |
| record | 由純量欄位組成的封閉 record，可以當輸出 |

integer 是 number 的子集。數值比較是精確的，包括 integer 和 number 混合的比較。語意模型不包含 IEEE 754 的捨入，也沒有隱含的 JS 強制轉換。序列化的數值字面值帶有它的值域和精確的十進位字串，例如 `{"type":"integer","value":"100"}` 和 `{"type":"number","value":"0.125"}`。

輸入和輸出契約是嚴格的：沒有隱含的預設值、缺少或選用的輸入、多餘的 record 欄位，也沒有強制轉換。相容但比較寬的值域的回傳值，只有在證明屬於要求的值域時，才能收窄成 integer 或 enum 的子集。不相容的值種類會在結構上被拒絕。

十進位的詞法文法和正規化規則定義在 M1 接受的 [R0 wire format](wire-format.md)。

## 3. Definition 模型

接受的 definition 層級欄位：

| 欄位 | 角色 |
| --- | --- |
| inputs | 宣告的輸入值域 |
| constraints | 對輸入的合取假設（合法輸入值域） |
| output | 輸出的值域和結構 |
| defs | 詞法範圍的巢狀決策 definition |
| bindings | 具名、不可變的運算式 |
| entry | entry 節點的引用 |
| nodes | 有向的控制流圖 |
| assertions | 選用、量化的關係性質 |

契約定義允許的輸入和允許的輸出。表達業務保證的輸入、binding 和結果之間的關係，屬於 assertion，而不是任意的程式碼。

節點選擇有順序的分支，最後產生結果。分支使用 First Match 語意；前面的分支條件都不符合時走 fallback。一條邊的存在和另一條同目的地的邊無關。原始碼層級的節點可能不可達；可達性不等於結構合法。

正規的序列化欄位寫法記錄在 M1 接受的 [R0 wire format](wire-format.md)。

### 3.1 運算式和 predicate

先前設計範例裡已知的運算式形式：

```text
{ input: 'x' }
{ binding: 'tier' }
{ op: 'call', decision: 'membership', args: { /* explicit mapping */ } }
```

這些是可序列化的資料，不是 JS 函式。只要對應的運算式或值域允許，就可以使用 call，包括 predicate、參數、結果、binding 和 assertion。

固定的 predicate 詞彙是 `eq`、`neq`、`gt`、`gte`、`lt`、`lte`、`in`、`all`、`any`、`not`。沒有使用者可以擴充的運算子。邏輯求值遵守順序和短路。型別相容性在求值之前檢查，需要證明的收窄則延到語意驗證。

### 3.2 組合和詞法範圍

- 決策名稱的解析從目前 definition 的 `defs` 開始，再往詞法上的祖先搜尋。最近的宣告遮蔽外層的宣告。
- 名稱在宣告的位置解析，不是在 call 的位置動態解析。
- 允許先引用後宣告；definition 之間不能有循環相依。
- 呼叫端不能存取兄弟 definition 內部的 `defs`。
- 值的範圍另外分開：輸入和 binding 只屬於目前的決策；不會隱含擷取父層的值。
- 每個必要的參數都透過明確的對應傳入。
- binding 是純粹、不可變、lazy、有 memo 的運算式，用到時每次呼叫最多求值一次；允許先引用後宣告，不允許循環的 binding 引用。
- 區分 definition 的身分、呼叫的出現位置和 binding 的身分。對同一個 definition 的不同 call 不共用呼叫層級的 memoization。

無環的控制流、call 和 binding 相依，加上有限的純原語，保證運算式和控制流的求值會終止；這不代表有一個和圖大小無關的實際上限。

## 4. Definition 的建立和合法性

所有 R0 核心 API 都是同步的。外部 WASM 的初始化、非同步的相依和 Worker 的編排都不在 R0 核心裡。不要預先加入公開的 solver 注入或非同步的 overload。

`createDefinition` 依序執行：

1. Schema 驗證
2. 結構驗證
3. 引用和範圍解析
4. 值域和型別相容性檢查
5. 符號 lowering
6. 強制的語意驗證

即使是沒用到的節點、binding 和 definition，也會檢查結構錯誤。語意的需求跟路徑有關：沒用到的 binding 或沒選到的分支，不能當成執行過的程式。要驗證輸入契約在宣告的原始值域上都有定義、合法輸入值域非空，而且在合法輸入上的執行是完整的，並產生符合輸出契約的值。用到的 call 必須滿足它們的輸入契約；需要證明的參數和回傳值收窄都必須證明。

assertion 的業務性質不成立，本身不會讓 definition 不合法。assertion 的結構錯誤是 definition 錯誤；assertion 求值違反契約時，回報成 invalid 的 assertion 結果。

概念上的公開結果 union：

```text
type CreateDefinitionResult =
  | { valid: true; status: 'valid'; data: ValidatedDefinition; diagnostics: Diagnostics }
  | { valid: false; status: 'invalid' | 'unverified'; diagnostics: Diagnostics }
```

確認的違規優先於未知的驗證結果；所有強制義務都證明時，結果是 valid。有強制義務無法判定、又沒有確認任何違規時，結果是 unverified。invalid 和 unverified 都不能公開執行。

已驗證的 definition 是不可變的快照，也是受信任的 runtime handle。可變的別名，以及序列化再反序列化物件，都不能略過驗證。序列化的 definition 必須重新驗證。強制的機制（例如私有的擁有權或 brand）是實作細節，不是新的公開 API。

診斷使用穩定的代碼、嚴重程度、來源路徑、訊息、選用的相關路徑和有型別的細節。相關時附上呼叫的身分和 witness 證據。要保留可以分辨的失敗：語法格式錯誤、缺少引用、循環、型別不相容、量化的反例、驗證不完整、無效的 runtime 輸入，以及內部不變量違規。

`inspectDefinition` 支援草稿的結構和圖檢視，不給已驗證的狀態，也不保證可以執行。

## 5. 求值和 trace

`evaluate` 接受已驗證的 definition 和嚴格的輸入值。沒有隱含的轉換，也不修改 definition 或輸入。結果以 Result 的形式回傳：

```text
type EvaluationResult<T> =
  | { success: true; output: T; terminal: AnalysisTarget }
  | { success: false; diagnostics: Diagnostics }
```

業務結果（例如 denied）只要是正當的輸出，就是成功的求值。輸入違反契約不是業務結果。不變量失敗表示實作有缺陷，不是合法的終端值。

`trace` 和 `evaluate` 使用同一個引擎。definition 和輸入相同時，trace 不能改變求值結果。trace 是記錄實際執行的有序事件序列，包括呼叫的開始和結束、輸入檢查、進入節點、predicate 求值、分支選擇、binding 的求值和重用，以及產生結果。來源路徑和呼叫路徑提供脈絡；巢狀關係可以從這些身分重建。

不要把略過的條件或 binding 記成已求值，不要把略過的條件標成 false，也不要附上不決定性的時間戳記。trace 截斷是明確的，不能影響執行結果。

## 6. 符號語意

使用內部的符號 DAG，不要一開始就完整列舉路徑。每個符號值都有一個值運算式和一個 definedWhen guard；predicate 保留 First Match、短路和 lazy 需求的語意。

在 lowering 之前先解析詞法引用。用不同的出現位置身分來 lowering 呼叫。正規化 ITE 運算式時，用有 guard 的相等和全新的變數保留條件值的語意。record 輸出在內部依欄位拆成純量。

契約有定義、合法值域非空、完整性和輸出成員資格是分開的義務。值域成員資格和整數性可以出現在內部的 solver IR 裡，不必擴充公開的 predicate 詞彙。

驗證方式是在適當的值域和 guard 下，判斷否定義務的可滿足性。可滿足的指派是違規的證據；UNSAT 證明了義務；UNKNOWN 則沒有。

## 7. 專用的同步 solver

solver 和 Decision Graph 的 schema 及求值器分開。R0 包含一個專用的 solver，沒有 SMT 的 runtime 相依。

- 把邏輯搜尋和理論推理分開；避免一開始就展開成 DNF。
- 把順序限制編碼成非嚴格和嚴格的有向邊，相等編碼成互相的不等式；必要時對不等關係做分支。
- 偵測互相矛盾的嚴格循環。
- 處理有限的 boolean/enum 值域，以及精確的 integer 和十進位混合順序限制，包括整數性和非整數性的要求。
- 把密集數的限制投影到整數錨點。原本的 Bellman–Ford 提案在 M4 針對只有順序的理論做了修正：SCC 收縮偵測矛盾的嚴格循環，再用一趟拓樸排序傳遞精確的下界並依整數錨點捨入。見 [solver](m4-solver.md)。
- 先用重新計算的理論閉包，不做推測性的增量最佳化。M6 在每個搜尋分支內 memo 重複的帶正負號 formula 目標，不在不同選項之間共用可變的理論狀態。
- 建構實際、精確的 witness；需要時在開放的密集區間裡選有限的小數。
- 回傳 SAT 加上 witness、UNSAT，或 UNKNOWN 加上原因。強制明確的資源預算；用完或不支援的工作絕對不能偽裝成證明。

有限的代表模型和 Z3 是獨立的開發和測試 oracle，不是正式 solver 的相依。有限的參考模型必須保留相關的相等和順序關係、整數成員資格，以及每個間隔有足夠多的代表值（多個變數可以互相比較時，不能每個區間只取一個）。回傳的 witness 要獨立重播。

這是接受的 solver 方向，不證明所有整合情況都已經正確實作。

## 8. 圖、路徑和分析

### 8.1 目標的身分

概念上的身分：

```text
type AnalysisTarget = {
  path: SourcePath
  invocationPath: readonly SourcePath[]
}
```

來源路徑指出來源結構，呼叫路徑區分不可變快照裡的出現位置。目標可以指節點、選到的分支或測試的條件、binding、呼叫的出現位置或結果。測試的條件和選到的分支，可達性的意思不同。

### 8.2 圖和路徑的檢視

`getGraph` 支援控制流、決策相依和資料相依三種投影。宣告但沒用到或不可達的結構仍然看得到。

`getPaths` 列舉結構上的路徑，依邊的序列區分，不只看節點序列。回傳節點和邊的身分、條件和終端。結構上存在不等於可行。預設不攤平組合；路徑上限必須產生明確的不完整狀態。

有效條件表示成引用來源的 DAG，帶有呼叫和範圍的脈絡，在合法輸入值域內保持等價。不要把內部的符號 solver IR 當成公開的條件格式。

決策表是衍生的檢視，保留有效條件和 result 運算式。result 運算式不一定是常數。

### 8.3 分析報告

`analyze` 是有型別的查詢 API，例如可達性查詢。報告包含 complete 或 incomplete 的狀態、個別的結果和診斷。即使其他項目超出預算，也要保留有結論的項目。格式錯誤的選擇器是查詢錯誤，不是不可達的結果。

可達性判定：reachable（附 witness）、unreachable（已證明）、unknown（附原因）。R0 包括不可達和被遮蔽分支的偵測；不要推論出自動、保留行為的刪除或化簡。

witness 和反例證據通常包含精確的輸入和輸出值，適用時透過求值重新驗證。輸入契約和 assertion 運算式違規這類失敗需要診斷的脈絡：它們不一定都能重播成成功的一般求值。

### 8.4 Assertion

assertion 用 `forall` 和 `exists` 對合法輸入值域量化，有選用的 `when` guard 和一個 `assert` predicate，重用 predicate 詞彙，並依商定的方式允許使用輸入、binding 和 result 欄位。

| 量詞 | Satisfied | Violated |
| --- | --- | --- |
| forall | 沒有適用的輸入讓 assertion 不成立；空真另外回報 | 反例 |
| exists | 適用而且滿足的 witness | 不存在適用而且滿足的輸入 |

另外的判定：unknown（證明不完整）、invalid（assertion 求值或契約違規）。無法判斷適用性時，空真本身可以是 true、false 或 unknown。不成立的存在 assertion 是 UNSAT 的發現，不是單一的反例輸入。

一般的 assertion 失敗是分析結果，不是 createDefinition 的強制失敗；結構合法仍然是強制的。

## 9. R0 的公開介面

| API | 職責 |
| --- | --- |
| definitionSchema | 序列化 definition 的 schema |
| createDefinition | 同步建立和強制的語意驗證 |
| inspectDefinition | 草稿的結構和圖檢視 |
| evaluate | 執行已驗證的 definition |
| trace | 執行並產生決定性的觀察事件 |
| getGraph | 圖的投影 |
| getPaths | 結構路徑和衍生的條件 |
| analyze | 可達性、遮蔽、assertion 和證據 |

wire 的欄位寫法已經接受；函式 overload 和事件的判別值在各自的里程碑實作時，對照正規的 fixture 定案。這張表沒有加入文件沒寫的 overload、API 或公開的相依注入 hook。行為比較和等價延後處理。

## 10. 實作路線圖（RM1–RM8）

M1 到 M6 是先前接受的六個 R0 實作里程碑（以前標成 R0.1 到 R0.6）在本機使用的別名，避免把第五個里程碑和之後的 R0.5 功能階段搞混。這只是文件上的說明，不改變範圍或版本。

| 里程碑 | 交付內容 | 完成門檻 |
| --- | --- | --- |
| M1 | 規格、schema、精確的值模型、predicate 語意、診斷原語、fixture | 精確的序列化和比較；值域和 predicate 的測試 |
| M2 | 範圍、引用、拓樸、相依、循環、結構型別驗證、inspectDefinition | 不合法的結構即使沒用到也會被拒絕；需要證明的檢查另外區分 |
| M3 | 內部求值器、契約、組合、lazy binding、trace | 決定性、短路、呼叫隔離、trace 等價；M4 之前只有內部執行 |
| M4 | 專用的 solver、符號 lowering、強制驗證、createDefinition | 獨立的 oracle 在有結論的測試上一致；witness 可以重播；unknown 時拒絕；已驗證的快照不能被修改 |
| M5 | 圖、路徑、可達性、遮蔽、assertion、有效條件 | 正確的出現位置身分、可行性、空真、部分報告和證據 |
| M6 | 整合、套件和工具鏈、效能、文件 | 端到端的差分測試、typecheck、套件和 runtime 測試、決定性的行為和記錄的上限 |

相依方向：Schema、Values、Predicates → 結構驗證 → 各自獨立的求值引擎和符號 lowering。solver 依賴值和理論層，不依賴圖。語意驗證依賴 lowering 和 solver；createDefinition 依賴驗證。公開的 runtime 依賴已驗證的 definition 和求值器。分析可以使用驗證和求值器的證據。圖的檢視依賴結構資訊。

求值器和符號 lowering 必須依照同一份規格，但維持獨立的實作，讓差分測試能偵測不一致。不要讓求值器依賴 solver。不要公開沒有檢查的內部求值。

## 11. 驗證策略和 release 門檻

- 範例測試：語意真值表、診斷、無效的值域、優先順序、fallback、詞法遮蔽、轉發、循環和契約的邊界情況。
- 性質測試（fast-check）：精確的值；predicate 和範圍的不變量；產生的合法圖；決定性；序列化和驗證的來回轉換；witness 重播；evaluate 和 trace 的等價。
- 差分測試：獨立的求值對照 lowering；專用 solver 在有結論的查詢上對照有限模型和 Z3；端到端產生的 definition 同時對照求值器和 solver。
- 對適當限制大小的有限值域做窮舉的有限測試。
- Mutation 測試（StrykerJS）：偵測被破壞的 predicate 語意、guard 處理、範圍解析、契約檢查、solver 矛盾和 witness 產生。
- 型別測試、lint、typecheck、build、Node 和瀏覽器的套件整合，以及 tree-shaking 檢查。
- Benchmark：小和大的 DAG、共用的子圖、巢狀 call、solver 分支、精確十進位的大小、最壞情況的預算。回報工作量、執行時間、基準、結果和 unknown 的比例；不要捏造效能保證。
- 對抗性測試：穩定的快照擁有權、格式錯誤的資料、不安全的物件 key、資源上限、部分結果和失敗隔離。公開的 exports 裡不能有只給測試用的驗證後門。

關鍵的回歸 fixture：
1. 相鄰的整數邊界和密集的十進位區間。
2. 數學上相等、序列化表示不同的混合數值的相等。
3. 整數性和非整數性混合的矛盾。
4. 短路讓會失敗的 call 或 binding 不會被用到。
5. 前面符合的分支遮蔽後面的分支。
6. 同一個子決策用不同的參數呼叫，會產生不同的出現位置證據。
7. 結構不合法但沒用到的節點、binding 或巢狀 definition 仍然會被拒絕。
8. 用到的 call 超出它的合法值域時，語意驗證失敗。
9. guard 不可滿足的全稱 assertion 空真地成立。
10. 用完的預算預設不能產生已驗證的 definition 或 UNSAT。
11. trace 截斷不改變求值。
12. 通往同一個節點的平行邊仍然是不同的結構路徑。

測試提供的是回歸證據，不是實作的數學證明。先前的 PoC 分別評估了 solver、值域限制和 lowering；它們回報的比較結果令人鼓舞，但沒有和完整的正規 schema 及正式的精確數值模型整合。它們的歷史結果不能證明 R0。

## 12. 實作的準備度和還沒解決的細節

已接受：核心的行為模型、同步 API 的方向、專用 solver 的設計、驗證和求值的分離、分析和 trace 的設計，以及路線圖。M1 到 M3 已完成並接受；M4 的 solver、強制驗證和已驗證的執行已實作、測試並接受。M5 的圖、路徑和分析 API 已實作、測試並接受。M6 的本機整合、效能和品質驗證已完成：設定好的完整原始碼 mutation 門檻以 90.16% 通過。runtime 值和 trace 的寫法已接受。M4 的實作細節記錄在 [solver](m4-solver.md) 和[驗證](m4-verification.md)。

M1 解決了序列化的 schema、fixture 和十進位文法。具體的 API 在各自的里程碑實作時定案。真的需要重要的新公開契約時，把它記成提議的差異，不要悄悄核准。內部表示、檔案組織、確切的資料結構和測試機制都是實作細節，受上面的要求約束。

repo 和套件的身分現在已經確定：Verdifold 放在 DevilTea Labs monorepo。R0 的實作和它的 npm release 準備在功能 pull request 裡 review。registry 的初始化寫在 [release 程序](../../../docs/release-cutover.md)。

M5 具體的報告和選擇器契約記錄在[分析](m5-analysis.md)。M6 的驗證記錄在[驗證紀錄](m6-validation.md)。本機驗證已通過。除非發現實際的不一致或不可行，否則不要擴大 R0 的範圍。
