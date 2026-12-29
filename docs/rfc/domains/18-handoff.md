# 18 實作交接

[← 索引](../README.md)

## 1. 定位〔共識：交接文件 §7〕

- ~~Developer Agent 能依 Feature、Scenario 或指定範圍，取得精確、完整、版本一致的規格上下文，不必自己搜尋整個 repo、猜測資源之間的關係。~~ 2026-12-18 由 D458 修訂：交接是「取用規格材料」，任何 Agent 依這次的工作（實作、測試、審查、撰寫規格），依 Feature、Scenario 或指定範圍取得版本固定的材料〔共識：D458〕。
- 基礎沿用 uiux 現有的 Handoff。

## 2. Implementation Context〔共識：D153、D156〕

**輸入**：

- 來源：一個長期分支或 tag，由呼叫端指定，沒有預設值（D84）。指定變更集時產生的是預覽，標明「未核准」。
  - 2026-12-13：tag 當來源延到第 6 階段，和 release 快照一起做（[28](../cross-cutting/28-release-snapshot.md)）；在那之前來源只接受長期分支和變更集〔共識：D390〕。
  - 長期分支讀的是最近一次 fetch 到的遠端分支；變更集要是開啟中的，讀它目前的 head。不是長期分支的分支、已經放棄或已經 merge 的變更集，照「來源不存在」拒絕〔推得：D84、D390〕。
    - 分支要寫分支名稱本身。`release/1~1` 這種 git 的 revision 寫法符合長期分支的樣式 `release/*`，讀到的卻是另一個 commit，所以不算分支，照「來源不存在」拒絕〔推得：D83、D84〕。
- 範圍：Feature、Rule、Scenario；或 View、Flow、~~Partition~~、API operation、應用（第 2 階段）、API 的服務（第 4 階段）（2026-12-19 由 D475 修訂，展開見下面第 0 步）。
  - 2026-12-13（W-03h1）：第 1 階段只有語意模組，範圍接受 Feature、Rule、Scenario 和 Lifecycle（§2.1）；View、Flow、~~Partition~~ 應用、API operation、服務等各自的模組做的時候加上〔推得：D46、D250〕（2026-12-19 由 D475 修訂）。
- 材料種類〔共識：D458〕：呼叫時可以指定要哪幾類材料，例如 Rule、Scenario、Lifecycle、名詞和定義、Decision、範例資料、readiness；沒有指定時照下面的展開規則全給。範圍、`pinned`、摘要加 `uri`、分頁都不變。這是之後的工作（[plan/phase-1](../../plan/phase-1.md)「之後的工作」）；在那之前交接沒有這個選項，照下面的規則全給。
  - ~~工具改名、參數的形狀、只選部分材料時 `pinned` 怎麼記、`get_test_basis`（[24](../cross-cutting/24-mcp-skills.md) §1）要不要併進來，到實作這一項時再定〔時機已定：D458〕。~~ 2026-12-18 定了，見下面四條。
  - 工具名稱〔共識：D461〕：`get_implementation_context` 改名為 `get_spec_materials`，不留別名；呼叫舊名時拒絕，訊息指向新名。
  - 參數〔共識：D461〕：選填的 `materials`，是材料種類的白名單：`rules`、`scenarios`、`lifecycles`、`definitions`（名詞和定義）、`decisions`、`fixtures`、`readiness`（包括 `unresolved` 和 `normalization`）。沒有給時全給；空陣列或不認得的值拒絕。不論選了哪些，回應都帶表頭（`contextId`、`scope`、`pinned`、`provenance`、`authority`、`assumptions`）、範圍節點本身、`references` 和動機 Story 的摘要。（2026-12-19 由 D478 修訂：範圍是 Lifecycle 時展開到的 Feature 當成範圍的一部分，和範圍節點、動機 Story 一樣一律帶；HTTP 的 `GET …/handoff` 也收 `materials`，和 MCP 相同。）
  - `pinned`〔共識：D461〕：`gitCommit` 和展開的節點清單照舊全記；每個資源的 digest 只記選到的材料，加上一律回傳的範圍節點和動機 Story（2026-12-19 由 D478 修訂：加上範圍是 Lifecycle 時展開到的 Feature，改了就算過期）；`contextId` 把材料清單算進去。判斷過期只看選到的材料和一律回傳的節點：內容改了，或這些種類的節點增減，才算過期；沒選的材料種類增減節點不算（§2.1「節點清單不同也標成過期」在給了 `materials` 時照這一條）。選了 `readiness` 時全記，因為 readiness 依賴範圍內的全部內容。全部的材料種類都選時，`pinned` 和沒有給 `materials` 時相同（`contextId` 因為算進材料清單而不同）。（2026-12-19 由 D478 修訂：過期照上面的規則判斷。多引用一份範例資料要改到 Scenario 的 `fixtures` 或例子列，選了 `scenarios` 時算過期；只改範例資料的內容、沒選 `fixtures` 時不過期。從沒選的材料推出來的欄位照樣回傳，但要選了來源材料，才會因來源改變而過期，例如 Rule 的 `coverage`、`evidence` 來自 Scenario，Lifecycle 的錨點來自 Rule。留言串和 Decision 不論選了哪些材料都不參與過期判斷（D281），它們改變 `coverage`、`evidence` 時也不過期。）
  - 測試依據〔共識：D461〕：不另外做 `get_test_basis`（修訂 D93）；測試案例模組加一種材料 `tests`，範圍的種類（Flow、~~Partition~~ 應用、API operation、服務）隨各自的模組加上（[19](19-test-cases.md) §5）（2026-12-19 由 D475 修訂）。
  - ~~現況〔實作〕：還沒有做，工具照舊是 `get_implementation_context`，沒有 `materials`（Issue #269）。~~
  - 留言串、Decision 和 readiness 照整個範圍算〔推得：D478〕：不論選了哪些材料，算進交接的留言串、Decision 和 readiness 都照整個範圍算，同一條 Rule 的 `coverage`、`evidence` 不隨 `materials` 改變。
  - 現況〔實作：#284〕（Issue #269，2026-12-19）：MCP 工具改名為 `get_spec_materials`，舊名不列出，呼叫時拒絕（`tool.renamed`，代碼是實作時定的），訊息指向新名。MCP 和 HTTP 的 `GET …/handoff` 都收 `materials`；HTTP 寫成逗號分隔（`materials=rules,scenarios`，和語意規格畫面的 `kinds`、留言串清單的 `states` 相同），驗證、拒絕、回應、`uri` 和 `contextId` 兩邊相同，不給時照舊全給。`materials` 照上面的白名單，重複的值當成一個；空陣列、不認得的值（包括 `tests`，還沒有測試案例模組）和不是清單的值由輸入檢查拒絕（`malformed_payload`，和 `detail` 不認得的值相同）。沒選的材料的欄位不出現在回應裡：`fixtures`、`lifecycles`、`nouns` 和 `definitions`（`definitions`）、`decisions`、`readiness`、`unresolved` 和 `normalization`（`readiness`）；`items` 只留範圍節點、範圍是 Lifecycle 時展開到的 Feature，和選到的 Rule、Scenario。例子列跟著它的 Scenario pin，範圍內 Rule 自己的公式、Predicate、決策表屬於 `definitions`。算進交接的留言串和 Decision 照範圍內全部的節點找，不隨選了哪些材料改變：同一條 Rule 的 `coverage`、`evidence`，以及 `decisions`、`readiness` 都和不給 `materials` 時相同。`stale.changes` 只列選到的材料和一律回傳的節點的差別。`uri` 另外帶 `materials`，用 `uri` 讀時照同樣的材料重算 `contextId`，沒選的材料的節點照 `handoff.ref_not_in_context` 拒絕。沒選 `readiness` 時不讀 base（D459）。工具說明和 skill 寫明推出來的欄位要選了來源材料才會因來源改變而過期（D478）。

**展開規則**：
0. **起點**〔共識：D156〕：範圍是語意節點時直接從它開始。範圍是 View、Flow、~~Partition~~ 或 API operation 時，先反查一步，找到它連到的 Rule、~~Clause、~~Feature（View、Flow 用 `realizes`；API operation 用 ~~`governedBy` 和 `invokes` 的另一端~~ 它引用的語意操作（2026-12-18 由 D463 修訂，見下一條）），再從這些節點照下面的規則展開。
   - 2026-12-18 由 D463 修訂：`governedBy`、`invokes` 拿掉。範圍是 API operation、View、Flow 時，沿 API operation 的 `operation`、轉場和 View 動作的 `operation`、Variant 的 `represents` 找到語意操作，再反查一步找到錨在這個操作上的 Rule，從這些 Rule 照下面的規則展開；操作本身當成定義照 D362 展開（§2.1）〔共識：D463〕。範圍是 Feature 時，錨在同一個操作上、屬於別的 Feature 的 Rule 只列參照，比照錨在同一份 Lifecycle 上的 Rule（`lifecycle.anchor`）〔共識：D463〕。細節見 [research/modeling-extension](../research/modeling-extension.md) §9.2。
   - 2026-12-19 由 D475 修訂：拿掉 Partition 範圍（取代 D156、D461 (4) 的 Partition 範圍）。前後台的範圍用推的：範圍可以是應用（第 2 階段）或 API 的服務（第 4 階段）；從應用的 View、Flow，或服務的 API operation，找到它們呼叫或實現的語意操作，反查錨在上面的 Rule 和 `realizes` 的 Feature，再照下面的規則展開〔共識：D475〕。只啟用核心模組時不分前後台，用章（D460）整理閱讀〔共識：D475〕。
     - 現況〔實作：#287〕：程式本來就沒有 Partition 範圍（範圍只接受 Feature、Rule、Scenario、Lifecycle，§2「輸入」的現況），這一項只改了說明範圍的註解。
1. Feature → 它的 Rule、示範它的 Scenario、~~約束它的 Contract 和 Clause~~ `constrains` 指向它或它的 Rule 的 Rule（D336）；另外用 `motivates` 反查，加上動機 Story 的摘要（actor、goal、value）〔共識：D156〕。
   - ~~用 `constrains` 加進來的 Rule 要不要照樣展開它自己的錨點和引用、它所屬的 Feature 是不是只列出參照，由交接的設計（W-03h、P1-16）定案〔待討論〕；F-00 設計提案的建議是展開那條 Rule，所屬的 Feature 只列參照、不展開它的其他 Rule。~~ 2026-12-09：用 `constrains` 加進來的 Rule 和範圍內的其他 Rule 一樣，沿錨點和結構性引用展開；它所屬的 Feature 不在第 1 步的範圍裡，只列參照，不展開那個 Feature 的其他 Rule〔推得：D336〕。
     - 2026-12-13（W-03h1）：用 `constrains` 加進來的 Rule 不另外帶示範它的 Scenario；那些 Scenario 屬於它自己的 Feature，要看的時候把範圍指定成那條 Rule〔推得：D336〕。
   - **範圍是 Rule 或 Scenario**〔共識：D389〕：往外走一步。
     - Rule：加上示範它的 Scenario 和 `constrains` 指向它的 Rule；它所屬的 Feature 只列參照，附上動機 Story 的摘要，不展開那個 Feature 的其他 Rule。
     - Scenario：加上它示範的 Rule，和範圍內的 Rule 一樣展開；那些 Rule 所屬的 Feature、它直接示範的 Feature 只列參照。
       - Scenario 直接示範 Feature 時，那個 Feature 只以 `demonstrates` 這個關係列成參照，不照第 1 步展開它的 Rule〔推得：D389〕。
   - 範圍內的節點有關係指向範圍外的節點時（例如範圍內的 Scenario 另外示範別的 Feature 的 Rule），目標只列參照，不展開〔推得：D156、D389〕。
2. → 透過 `realizes`、`illustrates` 找到的**正式** View、Variant、Flow；View 包含 `purpose`、`behaviors` 和導覽，不包含 `notes`（D104）。
3. → 從 IR 計算出的 Widget 類型、i18n key、Asset。
4. → ~~`invokes` 和 `governedBy` 的 API operation~~（2026-12-18 由 D463 修訂：範圍內的 Rule 錨定的語意操作，和實現它的 API operation）。

**範圍外的 UI**〔共識：D156〕：範圍是 View、Flow 或 ~~Partition~~ 應用（2026-12-19 由 D475 修訂）時，UI 只展開範圍內的 View 和 Flow；範圍外、也實現同一條 Rule 的 View 只列出參照，不展開內容。只做前台時不會拉進後台的畫面，但仍然看得到這條規則在別處也有畫面。

**輸出**：

```text
ImplementationContext
├── contextId, scope
├── pinned: { gitCommit, resources[{ref, revision, digest}], designSystems[] }   # 範圍可能跨多個應用（D475；原本寫 Partition，D51、D52）
├── items[]: { ref, kind, title, summary, uri }        # 分頁，可選詳細程度
├── widgets[]: { type, capability, implementationReferences }   # 來自 Design System 套件的 widget catalog 和實作參照（D34）
├── i18n[]: { dictionaryId, keys[], values }         # i18n 模組；每份字典一筆，範圍內的 key 和各 Locale 的原始值（D53、D55）
├── apis[]: { api, operationId, uri }                 # API 模組
├── tests[]: { ref, steps[], verifies[], fixtures[] } # 測試案例模組（D92）
├── fixtures[]: { ref, name, schema?, uri }            # 範圍內引用到的範例資料（D91、D93）
├── decisions[]: { ref, anchor, text }               # 範圍內的 Decision（資料庫和已歸檔的，D76）
├── readiness: { blocking[], advisory[] }             # 關卡 G2
├── unresolved: { openThreads[], danglingLinks[] }
└── provenance
```

- 內容透過 `uri` 按需讀取，避免一次塞進太多上下文。
- 只包含已啟用模組的內容（D46）。
- **第 1 階段的輸出**（2026-12-13，W-03h1）：上面的欄位裡，`widgets[]`、`i18n[]`、`apis[]`、`tests[]` 和 `pinned.designSystems` 屬於還沒有的模組，先不輸出〔推得：D46〕。以下是實作時補上的形狀，欄位名稱之後可以調整：
  - `authority`：「結構化內容是權威」的說明文字（§2.1，D261）；`provenance: { source, gitCommit, preview, approval }`，`approval` 是 `merged` 或 `unapproved`〔推得：D84、D261〕。
  - `references[]: { ref, kind, title, uri, relations[], from[] }`：只列參照的節點（§2.1），`relations` 是帶到它的關係或結構性引用，`from` 是持有引用的範圍內節點；引用的是內嵌元素（另一條 Rule 的公式、名詞的欄位）時，列持有它的資源〔推得：D324、D362〕。2026-12-14（W-03h3）多兩種參照：錨定在整份帶進來的 Lifecycle 上的範圍外 Rule（relation `lifecycle.anchor`，`from` 是那份 Lifecycle），和展開的名詞的 `definition` 文字引用的目標（relation `definition.ref`，`from` 是那個名詞）；只在依賴鏈上走到的定義，持有它的範圍外 Rule 的 relation 是 `definition.dependency`〔推得：D250、D362〕。
  - `stories[]: { ref, title, actor, goal, value, motivates[], uri }`：動機 Story 的摘要〔推得：D156〕。
  - `decisions[]` 的每一筆另外帶 `recordedAt` 和 `changeSetId`〔推得：D76〕。列的是算進交接的留言串記錄的 Decision：長期分支內容上的、已經 merge 而且來源包含那次 merge 的變更集的，以及來源變更集自己的；被放棄的、別的還開著的變更集的不列〔共識：D391、D394〕。
  - `readiness.blocking[]`、`advisory[]` 的每一筆是 `{ kind, finding { code, node, path }, message, target?, thread? }`，`kind` 是 11 §7.4 的四種，加上「開著的阻擋性留言串」和「失效的關聯」〔推得：D265、D126、D110〕，以及「merge 本來就會擋的其他 validate error」（`validationError`）〔共識：D393〕。
    - 現況〔實作：#288〕：`finding` 照 D483 (5) 是 `{ code, path, node?, file? }`。屬於節點的項目帶 `node`；不屬於節點的項目帶 `file`、不帶 `node`，和 validate 對非節點檔案的診斷同一個慣例，現在只有 Workspace 設定讀不到或不合法的提醒 `handoff.settings_unreadable`（`file` 是 `workspace.json`，D483 (4)）；正式交付遇到這種情況要拒絕，取用材料只提醒〔共識：D578〕。現在只有取用材料：提醒的訊息、MCP 的說明和準備度面板都寫明設定修好之前不能正式交付；拒絕的動作隨正式交付在第 6 階段實作。豁免綁節點，沒有 `node` 的項目不查豁免。Workbench 的準備度面板沒有 `node` 時顯示檔名。
    - 2026-12-18 由 D472 修訂：`readiness` 照問題的級別列（[21](../cross-cutting/21-relations.md) §4「問題的分級」）：B、C（沒有豁免的）、F 是 `blocking`，D 是 `advisory`，E 照 Workspace 設定，資訊不列；正規化提示和探索性 assertion 的 FAIL 兩種例外照舊列 `advisory`（D277、D402）〔共識：D472〕。
      - 現況〔實作：#288〕：E 照來源 commit 上的 `handoff.blockingCoverageGaps`（[20](../cross-cutting/20-storage-identity.md) §2 的現況）；列了 `exampleTargets` 時，D455 的目標缺口（哪些結果算缺口照 D482 (2)）以 `coverage.example_target` 列在 `blocking`，位置是目標在 Rule 裡的位置，沒列時不出現。
      - 2026-12-21 由 D492 補充：操作的結果目標的缺口照 `exampleTargets` 一樣處理，範圍是交接範圍內的 Rule 錨定的操作（交接以 API operation 為範圍時加上它找到的語意操作，D463 (5)）〔共識：D492 (2)〕。
        - 現況〔實作：#296〕：列了 `exampleTargets` 時，這些操作的每個結果缺口（哪些結果算缺口照 D492 (1)，和 Rule 的目標相同）也以 `coverage.example_target` 列在 `blocking`，`finding.node` 是操作，`path` 是結果在操作檔案裡的位置（`/outcomes/<i>`）；求值預算用完、結果目標沒有查完的操作以 `coverage.outcome_targets_incomplete` 列在 `advisory`（檢查沒有完成，D276、D472 的 D 級，`finding.node` 是操作，`path` 是 `/outcomes`）；沒列時缺口不出現，`coverage.outcome_targets_incomplete` 也不出現〔推得：D472 (D)、D492 (2)〕（理由：這項檢查只為 D492 (2) 的擋 G2 服務，沒設定時結果缺口本身不進交接，這項檢查有沒有做完也不進；validate 的預算用完時照舊報 `example.evaluation_incomplete`）。和 base 比對 `preExisting` 時結果缺口用結果 ID 代替位置〔推得：D459、D483 (2)、D463 (1)〕（[11](11-semantic-spec.md) §6）。交接以 API operation 為範圍（D463 (5)）還沒有實作，API operation 範圍在它實作時接上（[11](11-semantic-spec.md) §6）。
  - `unresolved` 另外有 `validation[]`：範圍內節點上不屬於四種診斷、也不是失效關聯的 validate error（引用的目標存在但種類不對、內容不合 schema 等），和 `readiness.blocking` 裡 `validationError` 的那幾筆相同，有目標的帶 `target`；`warning` 不列〔共識：D393〕。失效的關聯只算目標不存在或已經軟刪除的〔推得：D58、D110、D393〕。
  - **還沒算完時**〔共識：D499〕：範圍內的主張（證明和抽樣，[11](11-semantic-spec.md) §6「證明和抽樣在哪裡算」）還沒算完時不能交接。做法〔推得：D499〕〔實作：#307〕：
    - 最多等 40 秒，還沒算完就回 409 `handoff.checks_pending` 和 `checksPending: { remaining }`，不給半份材料：`readiness` 會少列矛盾，證據的層級也還不對。檢查在背景繼續，再要一次接著等。算過沒有結果的是 `handoff.checks_unavailable`，列出是哪幾個；再要一次會再算一次。整份輸出、分頁、用 `uri` 讀一個節點都一樣，選了哪些材料也一樣。
    - 只看範圍內的：範圍內的 Rule 的全部主張、依賴展開帶進來的公式和 Predicate、展開的操作上兩個 `effect` 的比對和操作後的值（D519），和範圍內的 invariant 錨點連到的 Predicate 依賴的全部定義。錨在同一個操作上的範圍外 Rule，它的 `effect` 算進前面幾項；它自己的公式和性質不看。範圍外的還沒算完、或每次都算不出來，都不擋。這樣得到的交接，擋的項目（`blocking`）和全部算完時相同：沒有等的檢查都不產生已知矛盾。`advisory` 可能不同〔共識：D579〕：依賴帶進來的操作，它的結果有沒有輸入選得到（[11](11-semantic-spec.md) §7.4，D531）只在已經有結果時才列，還沒算完時少「這個檢查沒有做完」那一筆，也可能多一筆挑值的檢查沒有做完（知道那個結果選不到之後就不列），這兩種的 `preExisting` 也照 base 當時有沒有結果。
    - 例子：Feature 甲的 Rule 用到 Feature 乙的公式 `doubled`。交接甲要等 `doubled`；乙的另一個公式每次都讓檢查停掉，不影響甲。
    - base 上的同一組主張也等，`preExisting` 才標得準。base 上算過沒有結果的不擋：那個位置當成 base 上沒有，不標 `preExisting`，比照 merge 的「新造成的」。base 的同一個位置上沒有的矛盾，拿反例到 base 重放，那裡也不成立的照樣標（[11](11-semantic-spec.md) §6，D505）。
  - **base 上就有的項目**〔共識：D459〕：來源是變更集（預覽）時，`readiness.blocking[]`、`advisory[]` 裡由 validate 的診斷和覆蓋報告（缺口和發現）來的每一項，和變更集的 base（目標分支同步到的 commit）上同一組檢查的結果比，base 上就有的標 `preExisting: true`。
    - 比對規則和 `validate_change_set` 相同（[plan/handoff](../../plan/handoff.md) §1.2.20）：診斷來的比等級、診斷碼、檔案、位置、節點和目標，覆蓋報告來的比診斷碼、節點、位置和目標；都不比訊息，同樣的項目 base 上有幾筆，就最多標幾筆。`unresolved.danglingLinks[]`、`validation[]` 的對應項目一起標。
    - 阻擋和建議的分法、豁免的判斷都不變。開著的阻擋性留言串不標：它不是 Git 的內容，屬於哪個變更集寫在 `unresolved.openThreads[].changeSetId`。
    - `readiness` 另外帶 `base`：比對的 commit；讀不到時（Git 資料遺失）是 null，這時都不標。來源是長期分支時沒有 base，不標，也不帶 `base`。
    - base 的覆蓋用和來源相同的留言串、記錄的 Decision 和 Workspace 設定（覆蓋缺口是否擋 G2）算，只換成 base 的內容〔推得：D459〕：D459 說的是「同一組檢查」，留言串和 Workspace 設定不是 Git 的內容，沒有 base 的版本。例子：一條 Rule 有「接受為驗證依據」，綁的是 base 上的 digest；變更集改了這條 Rule，Decision 在來源上失效，出現覆蓋缺口。base 上同樣的 Decision 有效、沒有缺口，所以這個缺口不標 `preExisting`，看得出是這次的修改造成的；不帶 Decision 算 base 的話，base 上也有缺口，就會誤標。
    - 現況〔實作〕：已實作（Issue #263，#277）。`validate_change_set` 和交接用同一段比對，逐筆比來源的全部診斷，所以兩邊標的是同樣的診斷。用 `uri` 讀一個節點、MCP 分頁的第二頁以後不算 base（回應裡沒有 `readiness`）。Workbench 變更集頁的 `readiness` 畫面還沒有顯示這個標記。
  - `normalization`（2026-12-15，W-07）：交接只放一行正規化覆蓋率，正規化的提示列在 `readiness.advisory`，是資訊（11 §6〔共識：D402〕）。這一行的形狀 `{ counted, structured, notNeeded, hints }`、算的是 `items` 裡的 Rule、提示的 `code` 是 `rule.normalization_hint`、`kind` 是 `information`，是實作時定的。
    - D413 實作（W-08）之後，提示的條件改成只看數值片段（11 §6〔共識：D413〕）；沒有標示的數字（11 §6）不列進 `readiness`，交接也不另外列，一行比例的形狀不變〔推得：D276、D402、D413〕。
  - 動機 Story 和 `fixtures[]` 列出的範例資料也各 pin 一筆 digest：交接帶了它們的摘要，內容改了，交接就不是原來那一份〔推得：D281、D93、D156〕。
- **`uri` 和讀取**（2026-12-13，W-03h1）〔推得：D78、D281〕：`uri` 的寫法是 `specdesk://handoff?branch=…|changeSet=…&scope=…&context=…&ref=…&digest=…`，帶來源、範圍、當時的 `contextId`、節點和它 pin 的 digest。拿 `uri` 讀到的是那個節點目前的內容，和讀取工具同一份；回應的 `changed` 標明內容和當初 pin 的 digest 是否相同。`ref` 已經不在交接裡時拒絕。
- **`contextId` 和過期的回報**（2026-12-13，W-03h1）〔推得：D78、D254、D281、D321、D357〕：不保留 bundle，每次讀取都從來源目前的內容重算。
  - `contextId` 是來源、範圍、展開的節點清單和每一筆 pin 的 digest 的雜湊，不含 `gitCommit` 和 revision；和交接無關的 commit 不改變它，兩次讀到同一個 `contextId` 就是沒有過期。給了 `materials` 時，`contextId` 用的節點清單和 digest 只含選到的材料和一律回傳的節點，另外算進材料清單；沒選的材料種類增減節點不改變它（§2「材料種類」）〔共識：D461〕。
  - 呼叫端帶著之前的 `contextId` 來讀（直接給、在分頁游標裡，或在 `uri` 裡）而且和現在的不同時，回應帶 `stale`。另外給了之前的 `pinned.gitCommit` 時，伺服器用那個 commit 重算當時的 `pinned`；算出來的 `contextId` 和呼叫端給的相同，才在 `stale.changes` 列出差別（節點清單多了、少了哪些，哪些資源的 digest 改了、多了、少了），否則只標過期。
  - 過期的游標照樣回傳那一頁的項目，連同 `stale`，由呼叫端決定要不要從頭重讀。
- **介面和分頁**（2026-12-13，W-03h1）〔推得：D78、D84〕：
  - HTTP：`GET /api/projects/:slug/handoff` 一次輸出整份（2026-12-19 由 D478 修訂：也收 `materials`，逗號分隔，見上面「材料種類」）；`GET /api/projects/:slug/handoff/node?uri=…` 讀一個節點。
  - MCP：~~`get_implementation_context(at, scope, detail, cursor, limit, contextId, gitCommit, uri)`~~ `get_spec_materials(at, scope, materials, detail, cursor, limit, contextId, gitCommit, uri)`（2026-12-19 依 D461 改名、加上 `materials`，見上面「材料種類」）。`at` 是 `{ branch }` 或 `{ changeSetId }`，必填、沒有預設值（D84）；`items[]` 分頁，預設每頁 50 筆、最多 200 筆；第一頁帶整份交接的其他欄位，之後的頁只帶 `contextId`、`items`、`totalItems`、`nextCursor`。給 `uri` 時讀那一個節點，不另外做 MCP resource。
  - 所有成員都能讀（D122），專案狀態照 [29](../cross-cutting/29-platform-accounts.md) §8。錯誤代碼：`handoff.source_not_found`、`handoff.source_unavailable`、`handoff.scope_not_found`、`handoff.scope_deleted`、`handoff.scope_kind`、`handoff.invalid_input`、`handoff.invalid_cursor`、`handoff.invalid_uri`、`handoff.ref_not_in_context`，HTTP 和 MCP 相同。
- ~~可以用 Partition 當作範圍，例如只產生前台的 Implementation Context（D51）；widget 資訊來自那個 Partition 的 Design System。~~ 2026-12-19 由 D475 修訂：可以用應用當作範圍（第 2 階段，D475 (4)），例如只產生前台的材料；widget 資訊來自那個應用的 Design System〔推得：D475〕。
- **版本一致性**：讀取時比對 `pinned` 的 revision，不一致就標為過期。
  - 〔共識：D281〕2026-12-04 起，「過期」以 `pinned` 鎖定的 digest 判斷，不看檔案 revision：只改 `derivedFrom`、`notes` 或順序都不會讓交接過期（D254、D271、D275）。revision 只用來快速判斷「有沒有可能變了」，再用 digest 確認。uiux 的 Handoff schema 已經有 `gitCommit` 欄位，但從來沒有填過；新工具一律填上。
- **G2**（D84）：檢查項目見 [01 生命週期](../01-lifecycle.md) §3。Implementation Context 一律可以產生，結果放在 `readiness`；有阻擋項目時，拒絕執行正式交付的動作（例如 `prepare_work_items`）。
  - **算進交接的留言串**〔共識：D387〕：`readiness` 和 `unresolved.openThreads` 只算開在長期分支內容上的留言串（不屬於任何變更集）；來源是變更集時再加上那個變更集自己的。別的變更集的留言串不算。
    - 2026-12-13 由 D391 補充：別的變更集看它的結果。已經 merge 的照長期分支內容上的算（內容已經在長期分支上）；被放棄的、還開著的不算〔共識：D391〕。查不到紀錄的變更集當成不在長期分支上，不算〔推得：D391〕。
      - 已經 merge 的還要看來源有沒有那次 merge 的內容：來源的 commit（`pinned.gitCommit`）包含那次 merge 的 commit 才算。變更集 A merge 進 dev、main 還沒有 A 的內容時，main 的交接不算 A 的留言串和 Decision，dev 的交接算；dev merge 進 main 之後 main 的交接才算〔共識：D394〕。
      - 來源是變更集的預覽時也一樣：那個變更集的 head 包含那次 merge 才算。在 A merge 之前開的變更集 B，更新到包含 A 的 merge 之前，B 的預覽不算 A 的〔推得：D394〕。
      - 來源是合併變更集（分支合併，[23](../cross-cutting/23-git-team-server.md) §5.1）的預覽時，它要 merge 進來的那個來源分支 commit 也算來源的一部分：合併變更集的 head 在 merge 之前只接在目標分支上，來源分支的內容卻已經在預覽裡。dev → main 的合併變更集，預覽算已經 merge 進 dev 的變更集的〔推得：D394〕。
      - 紀錄上沒有 merge 的 commit，或那個 commit 不在服務的 clone 裡時，當成來源沒有那次 merge，不算；Git 判斷不出包不包含時照「來源讀不到」回報，不當成不包含〔推得：D394〕。
    - 長期分支內容上的留言串不分是在哪一條長期分支上開的：留言串不綁分支（[27](../cross-cutting/27-review.md) §1）。在 dev 的內容上開的留言串，錨定的資源也在 main 的交接範圍內時，一樣算進 main 的交接〔推得：D32、D387〕。
    - 留言串錨定在 `pinned` 的資源上才算在範圍內：範圍內的節點、例子列（算它的 Scenario）、動機 Story 和列出的範例資料；只列參照的節點上的不算〔推得：D126、D387〕。
      - 2026-12-14（W-03h3）：整份帶進來的 Lifecycle 和展開的名詞也是 `pinned` 的資源，上面的留言串照算（開著的、阻擋性的、記錄的 Decision，不論有沒有種類）。展開的公式、Predicate、決策表不是留言串的錨點，持有它們的範圍外 Rule 只列參照，上面的留言串不算〔推得：D126、D362、D387〕。2026-12-14 由 D411 補上一個例外：那條 Rule 持有依賴鏈上的決策表時，記錄這張表的豁免的留言串算（§2.1）〔共識：D411〕。2026-12-16 由 D423 擴及依賴鏈上的公式：記錄它位置上的已知矛盾的豁免的留言串也算（§2.1）〔共識：D423〕。

### 2.1 Lifecycle、決策表和衍生路徑〔共識：D250〕

- ~~**pin 的單位**〔共識：D247〕：`pinned.resources` 除了檔案的 revision，另外記每個內嵌節點（Rule、Clause）的 digest；~~ 2026-12-07 由 D321 修訂：每個 Rule、Clause 是自己的資源，`pinned.resources` 每個節點一筆〔共識：D321〕。版本一致性以節點為單位判斷，是否過期以 digest 為準（§2「版本一致性」）〔共識：D281〕。
  - Rule 的 digest 不含 `notes`、`derivedFrom`、`rank` 和 `parent`，所以重排和搬到另一個 Feature 都不讓這條 Rule 過期；Rule 搬進或搬出範圍內的 Feature，要比對展開的節點清單才看得出來，交接的設計要處理這一點〔推得：D281、D254、D321〕。
    - 2026-12-09：`pinned` 另外記展開後的節點清單，讀取時節點清單不同也標成過期〔推得：D254、D281、D321〕。2026-12-18：給了 `materials` 時，只看選到的材料和一律回傳的節點增減（§2「材料種類」）〔共識：D461〕。
  - 例子列以列為單位：`pinned.resources` 每一列一筆 digest，只有改到的列讓交接過期；Scenario 本身的 digest 不含 `examples.rows`〔共識：D357〕。
- **展開**：展開規則第 1 步之後，從範圍內的節點沿第 1 階段新增的結構性引用（[21](../cross-cutting/21-relations.md) §2）再走一步，不遞迴；W-03 的定義例外，沿依賴遞移展開（2026-12-09，D362，見下面）：
  - 範圍內的 Rule~~、Clause~~ 有錨點，或決策表的條件引用 Lifecycle 時，加上那個 Lifecycle（整份，不切片）。~~Clause 和 Rule 一樣。~~
  - 範圍內的 Scenario 帶 `eventPath` 時，加上那個 Lifecycle。
    - 例子表的狀態欄（[11](11-semantic-spec.md) §2，D354）引用的 Lifecycle 照同樣的理由加進來：結構性引用指向 Lifecycle〔推得：D250、D354〕。
  - 2026-12-09 由 D362 修訂：W-03 的定義（名詞、公式、Predicate、決策表）沿依賴遞移展開，見下面「結構化內文的交接內容」；Lifecycle 和 statement 引用的展開照這一條〔共識：D362〕。
    - 範圍內 Scenario 步驟裡的名詞引用片段算範圍內的節點引用名詞，照 D362 展開那個名詞：D362 只把 statement 的引用留在「只列參照」，步驟不是 statement。名詞 `definition` 裡的文字引用不是值的依賴（不在 21 §5 的依賴圖裡），照 statement 的規則只列參照〔推得：D330、D362〕。
  - Rule~~、Clause~~ 文字裡 ~~`{{ref:…}}`~~ 引用片段（D324）的目標只列出參照（ref、title、uri），不展開它的內容，也不從它再往下展開；~~Developer Agent~~ Agent 需要時透過 `uri` 讀取（用詞 2026-12-18 依 D461 改）。
  - 範圍也可以直接是一個 Lifecycle，這時從錨定在它上面的 Rule~~、Clause~~ 開始，照第 1 步展開到它們的 Feature~~、Contract~~。
- **輸出**：`ImplementationContext` 新增一個欄位：

  ```text
  lifecycles[]: {
    ref, digest,                  # digest 是 model（merifold Config）的 canonical JSON 雜湊，列進 pinned；只改外殼的說明不會變（11 §7.2）；D323 之後改成行為投影的雜湊
    enabled,                      # 可用事件表：每個可達狀態可以發生哪些事件、會到哪裡
    anchors: { [event|state]: ruleRef[] },   # 每個轉換、狀態錨定的 Rule 和種類
    derivedPaths[],               # 模型衍生的測試路徑，覆蓋方式同 11 §7.5
    assertions,                   # verifyAssertions 的結果；每個 assertion 標明必要或探索性（D265；D323 之後標示在 assertion 元素上，必填）
    diagnostics[]                 # 11 §7.4 整合層檢查的結果，標明四種診斷的哪一種（D265）
  }                               # 每一項分析結果都附上固定的假設說明（D263）
  ```

  決策表是 Rule~~、Clause~~ 的內容，跟著 `items[]` 交付，附上檢查器的結果。
  - 2026-12-14（W-03h3）實作的形狀，欄位名稱之後可以調整〔推得：D78、D250、D263、D265、D354〕：`lifecycles[]: { ref, title, uri, digest, relations[], from[], status, anchors[{ on, id, name, rules[{ ref, kind }] }], assertions[{ id, key, necessary, kind, status }], diagnostics[], enabled { status, events, states }, derivedPaths { status, coverage, compact, cases, claim }, assumptions[] }`。
    - 可用事件表和衍生路徑本身可能很大，摘要只列大小；內容在 `detail: full` 或用 `uri` 讀的時候才帶（`lifecycleViews`，也附假設說明）。
    - `relations` 是帶到它的結構性引用（錨點、決策表條件、`eventPath`、例子表狀態欄，範圍本身是 `scope`），`from` 是持有那些引用的範圍內節點。
    - `anchors` 照 Lifecycle 自己的錨點表列，範圍外的 Rule 也在裡面；那些 Rule 另外列成參照，不算進 `pinned`。
      - 2026-12-21 補充〔推得：D463 (4)〕：由操作觸發的事件，觸發它的操作上的 condition、permission Rule 也列在那個事件上（D463 (4)：它們算這個事件的 condition Rule）；`effect`、`invariant` 錨點不算。現況〔實作：#298〕。
      - 2026-12-21 補充參照〔推得：D463 (4)〕：整份帶進來的 Lifecycle 的事件由操作觸發時，觸發它的操作（relation `operation.events`）和操作上的 condition、permission Rule（relation `operation.anchor`）不在範圍裡的也列成參照，不算進 `pinned`；兩種的 `from` 都是那份 Lifecycle。
        - 依據：§2 `references[]` 的 `from` 是「持有引用的範圍內節點」，觸發的操作只列參照、不在範圍裡，在範圍裡引用這些 Rule 的是那份 Lifecycle 的 `lifecycles[].anchors`；W-03h3 的 `lifecycle.anchor`（`from` 是 Lifecycle，指向反方向持有引用的 Rule）是同樣的寫法；D463 (4)（這些 Rule 算事件的 condition Rule）；上面「`anchors` 照 Lifecycle 自己的錨點表列，範圍外的 Rule 也在裡面；那些 Rule 另外列成參照，不算進 `pinned`」。
        - 操作本身展開成定義（在範圍裡）時，操作不列參照；它上面範圍外的 Rule 照既有的 `operation.anchor` 也列，`from` 同時有那個操作和那份 Lifecycle（兩個都是持有引用的範圍內節點）。
        - 沒有 Rule 的觸發操作也列：讀者從它知道這個事件由操作觸發，D463 (4) 之後這種事件不再寫 `guards[]`。
        - 現況〔實作：#298〕。
    - `assumptions` 在推出的 guard 實際套用時多一句〔推得：D405 (3)、D463 (4)〕：被操作觸發的事件只在觸發它的操作的 condition、permission Rule 選到觸發的結果（包括經過 `whenUnavailable` 換過來的結果）~~時發生~~，或那些 Rule 可能求不出值時發生（2026-12-27 由 D565 修訂），操作的參數不固定（[11](11-semantic-spec.md) §7.4）。現況〔實作：#298〕：產品的常數 `DERIVED_GUARD_ASSUMPTION`，接在決策表 guard 的那一句後面。
    - `assertions[].underGuards` 是 `pass`、`fail`，或 `incomplete`：結論要看不知道會不會發生的事件（[11](11-semantic-spec.md) §7.4「不確定的邊」）〔共識：D568〕。
    - `diagnostics` 是 validate 對那份 Lifecycle 的全部診斷，位置用 key 檢視的寫法；`readiness` 的項目維持 ID 的寫法（豁免的綁定用 ID，D337）。
- **Lifecycle 的 digest**〔共識：D323〕：上面 `lifecycles[].digest` 在 D323 之後以行為的投影計算（結構和 ID），不含說明和 `key`；只改說明照樣不會讓交接過期。
  - 投影包含元素上的旗標（發動者、條件事件、中斷、過渡步驟、必要標示）和 `fold`，所以改這些會讓交接過期〔共識：D339〕。`derivedPaths`、`enabled` 這些分析結果照 D337 用 ID 衍生的名稱算出，改 `key` 時以 ID 表示的路徑和表格不變（顯示的 key 跟著改），和 digest 一致〔推得：D337〕。
- **結構化內文的交接內容**〔共識：D320〕：名詞、公式、Predicate、決策表、例子表在交接裡怎麼展開和輸出，和 W-03 一起設計，P1-16、P1-25 的相關部分拉進 W-03 實作（2026-12-09 由 D363 解讀成 P1-16、P1-25 全部〔共識：D363〕）。~~展開規則、新欄位和證據層級的寫法由 W-03 的設計定案〔待討論〕；W-03 設計第二版 §4.3 是草案。~~ 2026-12-09 照 [W-03 設計第三版](../research/w03-design-v3.md) §4.4 定下：
  - **定義的展開**〔共識：D362〕：範圍內的節點引用的公式、Predicate、決策表和名詞，連同它們依賴的定義，遞移展開定義本身（不展開持有它的 Rule 的其他內容）；每個展開的定義和名詞的 digest 都列進 `pinned`，依賴鏈上任何一個定義改了，交接就過期。
  - **新欄位**〔推得：D306、D312、D357、D362〕：下面是草擬的形狀，欄位名稱實作時可以調整。

    ```text
    nouns[]: { ref, key, title, definition, type?, jsonSchema? }          # digest 列進 pinned
    definitions[]: { ref, kind, key, title?, holder, text, dependencies[], analysis? }
                                                                            # kind 是 formula、predicate、decisionTable；text 是由結構產生的文字（D306）；
                                                                            # analysis 是值域、證明結果、決策表的區域
    items[] 的 Scenario: + examples: { columns[], rows[{ ref, title, source, values, expect, results, position }] }
    items[] 的 Rule: + evidence[]: { kind, level, claim, assumptions }
    readiness.blocking[]、advisory[]: + finding { code, node, path }, waiver?
    ```

  - **證據層級**〔推得：D264、D265、D306、D312、D368〕：每一項證據帶 `kind`（D264 的種類）、`level`（`structure`、`examples`、`sampled`、`bounded`、`proved`，由弱到強；`bounded` 是限定大小，`claim` 寫出最多幾筆，D496 (2)）、`claim`、`assumptions`。決策表通過檢查器的層級是 `proved`（方塊代數在格點上精確）；invariant 錨點連到 Predicate 時是 `examples`，錨點寫了 `assume` 而且抽樣沒有反例時是 `sampled`（[11](11-semantic-spec.md) §6，D368）。公式本身沒有依據的種類，證明和抽樣的結果只是層級的顯示。
  - **假設說明**加上三條〔推得：D263、D265、D312、D355〕：決策表的欄各自獨立取值，不推論公式之間的關聯（可能多報缺口，不會漏報）；「抽樣通過」不是證明；例子的值在整條事件序列上視為不變（2026-12-18 由 D464 修訂：改成「`eventPath` 上的值不變；受測的操作照 `effect` 改值」）。
    - 現況〔實作：#296〕：交接的假設說明和 invariant 錨點的例子一致證據都改成這一句。
    - 2026-12-18 由 D463 補充：操作的結果由好幾條 Rule 合成（[11](11-semantic-spec.md) §7.4「操作的結果」），合成後的表照樣沿用「欄各自獨立取值」這一條；決策表的輸出當別的表的輸入時（D468），上游的輸出也照這一條〔共識：D463、D468〕。
  - 「結構化內容是權威」的說明擴大到公式、Predicate、決策表和例子表〔推得：D261、D312〕。
  - 2026-12-14（W-03h3）實作時的判讀〔推得：D147、D306、D330、D340、D362〕：
    - 展開的起點：範圍內 Rule 自己的公式、Predicate、決策表；它的公式、Predicate、性質、錨點的 `assume` 的引用，錨點連到的 Predicate，決策表欄的來源和輸出；範圍內 Scenario 例子表的欄和值，以及步驟文字引用到的名詞。欄位、enum 的值、決策表的輸出算到持有它的名詞、公式或決策表。依賴和 Impact 的依賴圖是同一份（[21](../cross-cutting/21-relations.md) §5，D330）。
      - 2026-12-21 補充〔推得：D362、D463、D464、D490〕：範圍內帶例子表的 Scenario 的受測的操作（`when` 的 ref）也當成定義展開，例子列的結果和 after 由錨在它上面的 Rule 算；那些 Rule 不在範圍內時照操作的規則列參照。現況〔實作：#296〕。
    - 實作的形狀：`nouns[]: { ref, key, title, uri, digest, from[], definition, type?, patterns?, jsonSchema? }`；`definitions[]: { ref, kind, key, title?, holder, uri, digest, from[], text, patterns?, dataVersions?, dependencies[] }`。`patterns` 是文字的樣式的結構和例子〔推得：D497〕，`dataVersions` 是用到的 Unicode 資料的版本〔共識：D500〕，決策表照它的欄的來源算；`items[]` 的 Rule 也帶 `dataVersions?`，涵蓋它的公式、Predicate、性質、效果和決策表〔推得：D500〕（[11](11-semantic-spec.md) §2）。`analysis`（值域、證明和抽樣的結果、決策表的區域和診斷）不在摘要裡，在內容裡（`detail: full` 或用 `uri` 讀）。整份交接另外有 `assumptions[]`，是上面那三條假設說明。
    - `pinned`：名詞列節點的 digest。公式、Predicate、決策表各列一筆，帶 `holder`（持有它的 Rule）、沒有 revision，digest 取整個元素，`key`、標題改了也算變，不改成只算值〔共識：D428〕。範圍內 Rule 自己的定義也各有一筆，過期時指得出是哪一個定義。
    - 展開的公式、Predicate、決策表所在的 Rule 不在範圍內時，那條 Rule 列參照，不展開它的其他內容；這樣走到的範圍外決策表引用的 Lifecycle 只列參照（Lifecycle 不遞迴）。展開的名詞不再列參照。
- **假設說明**〔共識：D263〕：每一項 Lifecycle 分析結果都附上固定的假設說明：條件事件是環境的自由選擇；不含資料；~~不算次數，也沒有時間~~。
  - 2026-12-27 修訂，**還沒實作**〔共識：D562〕：這幾句只附在不含資料的分析。[狀態模型](17-state-model.md)的結果改列這一次真的用到的保證、外面決定的值和限定（17 章 §8.4）。
  - 2026-12-15 由 D418 修訂〔共識：D418〕：第三句改成「不算次數，除非作者把次數寫成模型裡的狀態；沒有時間」。系統分不出哪一台 member 是計數器（[11](11-semantic-spec.md) §7.5），所以每一份 Lifecycle 都附同一句；產品的常數 `LIFECYCLE_ANALYSIS_ASSUMPTIONS` 的第三句是 "The model does not count how many times something happened, unless the author wrote the count as states of the model; it has no time."，條數不變〔推得：D418〕。
  - 決策表的條件引用兩份不同的 Lifecycle 時，假設說明另外寫明：兩份 Lifecycle 的可達狀態直接相乘，不推論兩者的關聯（可能多報，不會漏報）〔共識：D282〕。
    - 2026-12-14（W-03h3）：這一句等跨模型的檢查（P1-33）做了才輸出；在那之前沒有這項分析，交接不寫這一句〔推得：D263、D282〕。
    - 2026-12-15（P1-33）：開始輸出。決策表讀到兩份以上不同的 Lifecycle 時附這一句（產品的常數 `CROSS_LIFECYCLE_ASSUMPTION`）；決策表有 Lifecycle 欄時另外附一句「Lifecycle 欄只取可達的狀態組合」（`REACHABLE_LIFECYCLE_ASSUMPTION`；2026-12-29 補上「Lifecycle 已刪除時，缺口看宣告的全部狀態」，D579），原本「不推論公式或 Lifecycle member 之間的關聯」那一句改成「不推論公式之間、Lifecycle 和其他欄之間的關聯」〔推得：D263、D282〕。
- **證據的欄位**〔共識：D265〕：交接的每一項證據都帶種類（kind）、主張（claim）和假設（assumptions）；標示寫出實際檢查了什麼，不寫籠統的「經過檢查」（[11](11-semantic-spec.md) §6）。
- **結構化內容是權威**〔共識：D261〕：交接寫明這條規則：Rule~~、Clause~~ 有決策表或受 Lifecycle 約束時，結構化內容是權威，statement 是摘要；兩者不一致是 review finding（[11](11-semantic-spec.md) §2）。
- **衍生路徑和手寫 Scenario 的分工**：衍生路徑涵蓋順序和可達性；帶資料的例子仍然是手寫 Scenario，帶 `eventPath` 的會標明它對應的路徑。~~Developer Agent~~ Agent（用詞 2026-12-18 依 D461 改）用衍生路徑寫狀態轉換的測試，用手寫 Scenario 寫資料條件的測試。
- **`readiness` 的核心檢查項目增加**（01 §3 的 G2 表已經補上 D241、D242、D264、D265 的部分）：
  - 錨點、決策表條件、`eventPath` 的目標不存在或已軟刪除：照 D110 列為阻擋，和其他引用相同〔推得：D110、D241〕。
  - ~~範圍內的 Lifecycle 有 `define()` 的 warning、條件事件沒有 condition Rule（D232）、assertion FAIL、整合層 lint 的診斷、「檢查沒有完成」，或決策表有缺口、矛盾，或「狀態 × 操作」表有沒答案的格子：列進 `advisory`，不阻擋（D241）~~：2026-12-03 依 D265 改成下一條。
  - 範圍內 Lifecycle 和決策表的診斷分成 [11](11-semantic-spec.md) §7.4 的四種（各診斷的歸屬見 D276），每一項標明種類〔共識：D265〕：已知矛盾（例如 unique 下的矛盾、必要 assertion 的 FAIL）列進 `blocking`，人已經用 Decision 豁免、而且節點內容沒有改變的除外（Lifecycle 的矛盾看 `model` 的 digest，D278；牽涉多個節點的矛盾看每個牽涉節點的 digest，D329）；未完成和檢查沒有完成列進 `advisory`〔共識：D241、D265〕。
  - 決策表本身的 guard 永遠不產生或永遠產生條件事件：表沒有缺口也沒有矛盾時是已知矛盾，列進 `blocking`；還有缺口或矛盾時是未完成，列進 `advisory`〔共識：D388〕。
  - 2026-12-14（W-03h2）：有效的豁免涵蓋的已知矛盾改列 `advisory`、帶 `waiver`（記錄那份 Decision 的留言串）；好幾份都涵蓋時取留言串 ID 最小的。`decisions[]` 裡有種類的 Decision 另外列 `kind`、`binds`、`finding` 和 `inEffect`（現在還有沒有效）；~~範圍內 Rule 的錨點所在的 Lifecycle 上有種類的 Decision 也列~~（2026-12-14 W-03h3：整份帶進來的 Lifecycle 是 `pinned` 的資源，上面的留言串全部照 §2 算，不限有種類的 Decision）。記錄豁免、豁免失效只改 `readiness` 和 `decisions[]`，不改 `contextId`。「牽涉的節點」見 [11](11-semantic-spec.md) §7.4（D410）〔推得：D265、D278、D329、D391〕。
  - 2026-12-13（W-03h1）：Lifecycle 當範圍時，Lifecycle 自己的診斷（`define()` 的 warning、必要 assertion 的 FAIL 等）和 `lifecycles[]` 一起在 W-03h3 做；W-03h1 的 `readiness` 只列 Feature、Rule、Scenario 上的診斷〔推得：D363〕。
  - 2026-12-14（W-03h3）：整份帶進來的每一份 Lifecycle（不只當範圍的那一份）的診斷照四種列進 `readiness`〔推得：D265、D276、D363〕。
    - 探索性 assertion 的 FAIL 不算矛盾，診斷的種類是資訊（[11](11-semantic-spec.md) §7.4）；P1-25 的驗收要它列進 `advisory`，所以單獨這一種照列，項目的 `kind` 是 `information`。其他資訊診斷照舊不列。
    - ~~沿依賴展開的定義只帶內容：持有它們的範圍外 Rule 上的診斷不列。依賴鏈上範圍外的決策表有已知矛盾時擋不擋這份交接，還沒有經 owner 決定；現在不擋，那張表的診斷用 `uri` 讀得到。~~ 2026-12-14 由 D411 改成下一條。
  - 只因定義依賴才帶進來、由範圍外的 Rule 持有的決策表：表上的已知矛盾照範圍內的表列進 `blocking`，有效的豁免涵蓋時改列 `advisory`、帶 `waiver`〔共識：D411〕。
    - 只算那張表上的已知矛盾：unique、deny-overrides 下的矛盾，和表完整時 guard 永遠產生或永遠不產生條件事件（D388）。表的未完成~~和檢查沒有完成~~不列（2026-12-29 由 D579 修訂：帶進來的定義檢查沒有做完時列進 `advisory`，公式、Predicate、操作也一樣），持有它的 Rule 的其他診斷（公式、性質、錨點）也不列，這些用 `uri` 讀得到〔推得：D411〕。
    - 持有那張表的 Rule 上的留言串只算記錄這張表的豁免的：Decision 的種類是 `waive`，`finding` 的位置在表上；沒有寫 `finding` 的豁免（涵蓋只牽涉那條 Rule 自己的全部已知矛盾，[11](11-semantic-spec.md) §7.4）現在涵蓋表上的已知矛盾才算，失效之後（那條 Rule 改了、表改好了）認不出它和表有關，不再列；寫了 `finding` 的失效之後照列，標明沒有效力。算不算照 §2 的規則（開在哪裡、merge 了沒有），算進來的列進 `decisions[]`。那條 Rule 上還開著的留言串、阻擋性留言串、沒有種類的 Decision、「接受為驗證依據」和豁免別處矛盾的 Decision 都不算〔推得：D126、D411〕。
    - 沿依賴展開的公式和 Predicate 只帶內容：持有它們的範圍外 Rule 上的診斷不列（2026-12-29 由 D579 修訂：公式和 Predicate 自己位置上檢查沒有做完的列進 `advisory`，未完成的照舊不列）。~~公式有已知矛盾（例如結果超出值域）時擋不擋這份交接，D411 沒有涵蓋，還沒有經 owner 決定（[handoff.md](../../plan/handoff.md) §3）；現在不擋，診斷用 `uri` 讀得到。~~ 2026-12-16 由 D423 改成下一條。
    - 展開的公式在自己的位置上有已知矛盾（例如 `formula.result_out_of_range`）時，比照上面的決策表擋這份交接：只算那個定義自己位置上的已知矛盾，列進 `blocking`；持有它的 Rule 上記錄這個矛盾的 `waive` Decision 照上面決策表的規則算，有效時改列 `advisory`〔共識：D423〕。超出值域歸屬公式（[11](11-semantic-spec.md) §6，D314）：公式自己的值域主張沒有找到反例、而範圍外展開的 Predicate 抽樣時碰到依賴的公式超出值域時，那筆報在 Predicate 的位置上，也算，持有那個 Predicate 的 Rule 上的豁免照同樣的規則算；Predicate 位置上的其他診斷、性質和那條 Rule 上沒有展開的公式照上一條不列；同一條 Rule 同時持有展開的表和公式時各個位置都算〔推得：D314、D423〕。~~實作排在 P1-31 之後（[handoff.md](../../plan/handoff.md) §2），在那之前照舊不擋。~~ 2026-12-16 實作（[handoff.md](../../plan/handoff.md) §1.2.13）。
    - 展開的操作上兩個 `effect` 不一致、操作後的值不合型別〔推得：D411、D423、D486 (3)、D495、D519〕（建模擴充第 7 步）：沿依賴展開的操作（D463）是定義，`effect.conflict`（[11](11-semantic-spec.md) §7.4「結論衝突的比對」）和 `effect.result_out_of_range`、`effect.ref_target_missing`（同一節「操作後的值合不合型別」）是它自己位置（`/outcomes/<i>`）上的已知矛盾，比照上面的決策表和公式列進 `blocking`；那個操作上記錄這個矛盾的 `waive` Decision 照同樣的規則算。操作上合成的檢查照 [11](11-semantic-spec.md) §7.4，未完成的照舊不列，檢查沒有完成的列進 `advisory`〔共識：D579〕；錨在操作上的 invariant 違反（`anchor.effect_breaks_invariant`）在 invariant 的 Rule 上，那條 Rule 在範圍外時照上面「持有它們的範圍外 Rule 上的診斷不列」。現況〔實作：#299〕。
  - 交接展開進來的定義也擋 G2〔共識：D486〕：沿依賴展開的名詞、公式、Predicate 和決策表（D362）上有 B 級 error 時，readiness 列成 `blocking`（不屬於節點的項目帶 `file`，D483 (5)）；指到已軟刪除的定義照 D110 在交接範圍內擋 G2。既有的 `noun.set_of_*` 一起適用。
    - 展開的名詞只看定義相關的問題〔共識：D486 (4)〕：型別、`definedBy`、集合的 `of`、名稱這類影響值算不算得出來的診斷擋 G2；名詞說明文字（`definition`）裡的引用照 §2.1 只列參照，指到已軟刪除的資源不擋 G2（merge 時照 D110 警告）。
    - 現況〔實作：#290〕：展開的名詞看說明文字（`/definition`）以外的位置，範圍外的 Rule 持有的展開的公式、Predicate、決策表只看它們自己的位置（不看那條 Rule 的其他內容）。失效的關聯（例如 `noun.defined_by_deleted`、`noun.set_of_missing`、`expression.reference_deleted`、`decision_table.source_deleted`）列 `danglingLink`，也進 `unresolved.danglingLinks`；其他 error（例如 `noun.defined_by_type`、`semantic.dependency_cycle`）列 `validationError`，也進 `unresolved.validation`。B 級不能豁免，所以這些項目不看留言串。這些診斷都屬於節點（名詞，或持有定義的 Rule），帶 `node`。
  - 檢查標示寫出實際檢查了什麼，本身不影響測試依據覆蓋（[11](11-semantic-spec.md) §6）〔共識：D265〕。
  - ~~測試依據覆蓋承認衍生路徑：錨定在轉換上的 permission、invariant Rule 可以由衍生路徑示範，顯示成「衍生」（D242、D248）~~：2026-12-03 依 D264 改成下一條。
  - 測試依據覆蓋：每條 Rule~~、Clause~~ 至少有一個被接受的驗證依據，回報依據的種類（Scenario、測試案例、通過檢查器的決策表、invariant 錨點、人在 review 接受的其他依據，見 [11](11-semantic-spec.md) §6）；permission Rule 的事件可達只顯示「事件可達」，不算覆蓋；預設不阻擋〔共識：D264〕。

## 3. 問題紀錄

1. ~~**Widget 能力描述**：要不要由 Design System 提供 catalog sidecar~~：由 Design System 套件的 widget catalog 提供（D34，見 [13 Design System](13-design-system.md)）。
2. ~~**i18n 在交接裡的形式**~~：列出範圍內的 key 和各 Locale 的原始值；需要整包字典時另外透過 MCP 或 API 取得（D53、D55，見 [15 i18n](15-i18n.md)）。
3. ~~交接要不要保留 bundle 檔~~：不保留檔案形式；API 可以一次輸出完整的 Implementation Context，MCP 維持分頁加上 `uri`（D78）。
