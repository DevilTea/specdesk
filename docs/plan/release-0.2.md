# 0.2 升級說明

給維護長期實例的人。

> **比較的起點**：repo 沒有 0.1.0 的 tag 或 release，`package.json` 從第一個 commit 起就是 0.1.0，所以沒有明確的起點。這份以 2026-12-16 的 `main`（`53d3409b6`）當作 0.1.0，之後的變更都列進來。實例如果中途跟著 `main` 更新過，下面有些變更你已經有了；看[資料庫](#資料庫)的版本就知道升到哪裡。
>
> **內容的終點**：0.2.0 寫到 #344；之後的修正見 [0.2.1](#021)、[0.2.2](#022) 和 [0.2.3](#023)。

## 重點

- **操作是一種節點**：寫下呼叫的人給什麼、會有哪些結果、改到什麼、回傳什麼。權限、條件、效果和不變量都錨在操作上，validate 會算出每一組輸入得到哪個結果，並檢查操作後的值合不合型別、指不指得到、有沒有互相矛盾。系統自己挑的值（新的編號、一樣好的幾個選哪一個都對）列在結果的 `choices`，只寫要符合什麼；validate 會找挑不到的輸入。
- **寫得出來的資料變多**：時間長度和時間點、文字（樣式、不分大小寫）、集合、清單、`record`、可以沒有的值、一個清單指到另一個清單、由公式定義的名詞。
- **清單的寫法變多**：每一筆、有沒有一筆、照順序取第一筆或前幾筆、接起來、逐筆增減和修改。
- **證明在背景算**：寫入和讀取不再等證明。validate 預設也不等，回應的 `checks` 寫明算到哪裡。merge 時還沒算完可以按「算完後 merge」，由伺服器等；重新啟動之後會接著等。
- **merge 會擋新造成的已知矛盾**：原本就有的不擋，可以由人記錄豁免。
- **規格大綱有章，Feature 有關鍵情境**；變更集頁和閱讀畫面重新整理過。
- **skill 重寫**：先判斷一句需求屬於哪一種，再讀那一種的檔案，每一種都有測試會跑的例子。

## 升級步驟

1. **先處理開著的變更集**：能 merge 的先 merge。升級後 merge 多了已知矛盾的檢查，留著的變更集可能要先改才過得了。
2. **備份**：資料目錄；用 PostgreSQL 時另外備份資料庫（[deploy/README.md](../../deploy/README.md)「備份和還原」）。資料庫只能往前升，要退回舊版只能還原這份備份。
3. **檢查設定**：見[設定](#設定)。沒有一項是必填的。
4. **反向代理的逾時要大於 40 秒**：`validate_change_set` 帶 `wait`、交接和記錄豁免最多等 40 秒才回應。範例的 `Caddyfile` 沒有設回應的逾時，不用改；自己設過的要調高。
5. **換版**：停掉舊的再啟動新的，不要讓兩個版本同時用一個資料目錄（[deploy/README.md](../../deploy/README.md)「更新」）。啟動時自動完成 migration；`/api/health` 回 200 才算好。映像要自己建置和標版本：CI 只建來測試，沒有推到任何 registry。`deploy/.env.example` 的 `ghcr.io/deviltea/specdesk:0.2.3` 是範例，換成你自己標的名稱。
6. **重裝 skill**：見下一節。沒有做這一步，Agent 會照舊的寫法寫，也會呼叫已經改名的工具。
7. **重新連線 MCP**：讓用戶端重新讀工具清單。
8. **看一次既有的規格**：開一個變更集，呼叫 `validate_change_set` 並帶 `wait: true`，直到 `checks.complete` 是 true，再照[診斷的變化](#既有的規格可能多出或少掉的診斷)處理。變更集是空的，所以會有一個錯誤 `merge.empty`，`mergeBlocked` 是 true，不用理它；看完放棄這個變更集就好。接著呼叫 `get_coverage`（分頁回傳，一頁最多 500 條 Rule，用 `nextOffset` 讀到完）：沒有例子的門檻（`example.boundary_uncovered`）和沒有例子的不變量（`anchor.invariant_examples_empty`）只列在那裡，validate 不會報。證明的結果只放在記憶體，重新啟動後第一次會久一點。

### 一定要重裝 skill

這一版用手動複製，沒有安裝指令，映像和 npm 套件裡也沒有 skill：

1. 從 repo 取**和服務同一個 commit** 的 `skills/specdesk-semantic-spec/`。版本不同時，skill 教的寫法和工具收的格式會對不上。
2. **先刪掉** Agent 的 skills 目錄裡舊的 `specdesk-semantic-spec/`，再放新的整個資料夾。直接覆蓋會留下已經拿掉的檔案；只換 `SKILL.md` 會連到不存在的檔案。
3. 每個寫規格或審查的 Agent 都要換，包括審查用的。

### 工具和 API 的變化

| 以前 | 現在 |
| --- | --- |
| `get_implementation_context` | 改名成 `get_spec_materials`，可以用 `materials` 只取一部分。舊名回 `tool.renamed` |
| 讀內容的工具用頂層的 `changeSetId` | 改用 `at`：`{ "branch": … }` 或 `{ "changeSetId": … }`。舊寫法到 0.2.3 為止還能用，之後拿掉，見「[0.2.3 之後](#023-之後還沒發布)」 |
| `validate_change_set` 的 `mergeBlocked` 只有 `true`、`false`，`false` 時 merge 還是可能被內容擋下 | 多了 `null`：還不知道。只有 `false` 表示內容不會擋；會擋的診斷帶 `blocksMerge: true`。把 `null` 當成 `false`、或看 `summary.errors` 判斷的程式要改：`summary` 也算進還沒 commit 的檔案（`uncommitted: true`），那些不擋。剛開、還沒寫東西的變更集會有一筆 `merge.empty` |
| 型別、關聯的對象這類錯誤，寫入時就拒絕 | 多數寫得進去，回應的 `validation` 和 validate 報 error，擋 merge 和交接。例子的一筆寫兩次同一個欄位（不分大小寫）改成拒絕，以前默默留下後面那個 |
| 交接的 `readiness` 每一項的位置 | 是 `finding: { code, path, node?, file? }`；不屬於節點的項目只有 `file` |
| HTTP 上傳超過大小上限一律 413 | 不是成員回 404，沒有寫入權限回 `auth.scope_denied`，有權限才是 413 |
| 寫入的回應就有完整的檢查結果 | 只有已經算完的部分。要完整結果用 `validate_change_set` 帶 `wait: true` |
| Feature 的 `mainScenario` | 改成 `keyScenarios`。舊內容到 0.2.3 為止讀得到，寫入時拒絕；之後見「[0.2.3 之後](#023-之後還沒發布)」 |
| Workspace 設定的 `partitions` | 拿掉了。舊內容到 0.2.3 為止忽略並提醒，下一次改設定時自動清掉；之後見「[0.2.3 之後](#023-之後還沒發布)」 |

呼叫 merge 或交接 API 的程式要多處理 409：還沒算完時是 `merge.checks_pending`、`handoff.checks_pending`；新造成的矛盾是 `merge.restrictions`，診斷裡有 `merge.new_contradiction`。分支合併的代碼開頭是 `branch_merge.`。記錄豁免也會等，代碼是 `review.checks_pending`。

自己寫程式讀規格的，要認得這些：

- 新的節點種類 `operation`，名詞、運算式和 `effect` 的新寫法。名詞的 `type` 可能是 `{ noun, loosen }`，沒有 `type.type`；要看結構時讀 `jsonSchema`。
- 操作的結果多了 `choices`（系統自己挑的值），讀到的是 `[{ noun, fresh? }]`；錨點的 `kind` 多了 `choice`。
- 名詞的 JSON Schema 可能有 `if`／`then`／`else`，和 `x-bedrock-` 開頭的欄位。
- 證據的層級多了 `bounded`，種類多了 `shape`；`get_coverage` 多了 `operations`、`undecided` 和 `checksPending`。

升級前發出的交接可能顯示過期：交接現在會展開定義裡用到的名詞和公式，內容的識別碼跟著變。重新取一次就好。

## 設定

| 環境變數 | 變化 |
| --- | --- |
| `SPECDESK_CLAIM_LIMIT` | 新的，預設 5000，範圍 1 到 20000。一份內容最多檢查幾個主張；超過的那些標「檢查沒有完成」 |
| `SPECDESK_TRUST_PROXY` | 除了 `true`、`false`，也可以列出信任的 proxy（IP 或 CIDR）。前面有兩層以上的 proxy，或別的容器連得到 specdesk 的 port 時，應該改成清單。寫錯或範圍涵蓋所有人時不啟動 |
| `SPECDESK_PROOF_CASE_LIMIT` | 預設不變。同樣的上限現在證得出更大的清單；以前為了證得出來而調高的，可以試著調回預設 |

其他變數的名稱和預設照舊，完整說明在根目錄 [README](../../README.md) 的 "Platform configuration"。範例的 `compose.yaml` 沒有列 `SPECDESK_CLAIM_LIMIT`，要改時自己加進 `environment`。

證明用另外的執行緒算，平常一個，有人在等時最多兩個。它和伺服器在同一個行程裡，沒有另外設記憶體上限。在一台 Mac 上量過一次（49 個主張的規格，第一次檢查）：伺服器閒置時約 150 MB，檢查時最高約 640 MB，算完 20 秒後降到約 260 MB。規格更大時會不會更高沒有量過；容器有設記憶體上限的話，至少留 1 GB，升級後留意一下。

## 資料庫

啟動時自動執行，都不轉換既有的資料：

| 版本 | 內容 |
| --- | --- |
| 22 | 新的表 `rejection_counts`：寫入和 merge 被拒的次數，只記原因、日期和專案 |
| 23 | `change_sets` 多一欄 `merge_wait`：「算完後 merge」是誰按的、按的時候的版本 |

轉移過 specdesk 自己的規格的實例，可以把轉移期間被拒的次數補進 `rejection_counts`：先跑 `specdesk project rejections backfill <slug> spec-migration-2026-12-17 --dry-run`，看過結果再拿掉 `--dry-run`。不做也不影響升級。

規格 repo 不用轉換。但是**新版寫過的規格，舊版讀不了**，所以退版時規格 repo 也要回到升級前。用 `53d3409b6` 讀新版寫的規格試過：連只有一個 Feature、一條公式的規格都報錯（新版的 Feature 多了 `rank`），用到新格式的報更多。同樣跟著 `main` 的實例也要注意：#339 之前的版本讀不了結果的 `choices` 和錨點的 `choice`，會報 `semantic.unknown_field`、`semantic.invalid_value`。資料庫也一樣：舊版看到較新的資料庫就拒絕啟動（`database.schema_newer`），什麼都不改。

## 既有的規格可能多出或少掉的診斷

操作是這一版才有的，所以 `operation.*`、`effect.*` 只會出現在之後寫的內容。既有內容要注意的是：

**可能多出來**

| 會看到 | 原因和做法 |
| --- | --- |
| merge 被 `merge.new_contradiction` 擋下 | 這個變更集造成了新的矛盾，包括抽樣找到的反例。改正，或由人豁免 |
| 以前「已證明」，現在是反例或沒有查完 | 修了幾個證錯的情況，例如公式宣告的 `maxLength` 比它讀的文字短。照反例修 |
| 以前「沒有查完」，現在有反例 | 證明查得更深。規格本來就有這個問題 |
| 「檢查沒有完成」（`*_incomplete`） | 主張超過 `SPECDESK_CLAIM_LIMIT`，或少數以前證得出、現在用完預算的主張。只提醒，不擋 merge；照 skill 的 `authoring/checks.md` 改寫成查得完的寫法 |
| 以前「抽樣通過」，現在是「檢查沒有完成」（`*.sampling_incomplete` 等） | 符合前提的輸入只找到不到 10 種，又不知道還有沒有別種。以前只檢查過一個輸入也算通過。只提醒，不擋 merge；訊息寫了找到幾個、為什麼證不出來 |
| 以前「抽樣通過」，現在有反例 | 抽樣會從符合前提的輸入再找，找得到以前漏掉的。規格本來就有這個問題 |
| 覆蓋的數字變了，多出 `example.boundary_uncovered` | 現在只算例子這一列實際讀到的：公式裡沒走到的一邊（`if` 的另一邊、`any`、`all` 提早停下）以前也算有例子，現在不算，補一列走到那一邊的例子。只在 `get_coverage` 和 `get_semantic_node` 看得到，validate 不會報，也不影響擋不擋 merge |
| merge 被擋，但是目標分支上那個主張只是「檢查沒有完成」 | 目標分支上檢查過幾個輸入、沒有反例，只是不到 10 種時，照樣當成查過了；這次才有的反例算新造成的。改正，或由人豁免 |
| `workspace.ignored_field` | 設定裡還有 `partitions`。改一次設定就會消失。升到 0.2.3 之後的版本之前要先改掉 |

**可能變少**

- 以前「沒有查完」的主張，有些現在證得出來。
- 沒有用到的 Lifecycle 事件、例子表的值不合型別，以前是拒絕寫入，現在寫得進去，由 validate 回報；後者擋 merge。

**早期跟著 `main` 用過操作的實例**：操作的 `changes` 或 `events` 沒有照 ID 排時，相關的交接會顯示一次過期，綁在上面的豁免要重新記錄一次。另外會看到：

| 會看到 | 原因和做法 |
| --- | --- |
| 多出 `effect.result_out_of_range`、`effect.ref_target_missing` | 操作後的值合不合型別、ref 指不指得到，現在不用例子列也會檢查。通常是少了一個條件，或同一個結果要一起移除、改掉指過來的項目 |
| 多出 `effect.result_check_incomplete` | 上面那種檢查沒有查完。只提醒，不擋 merge |
| 多出 `operation.change_not_computed` | `changes` 列的名詞沒有 `effect`，也不是由定義算出的，所以操作後的值不知道，也沒有檢查。以前沒有提示。補上 `effect`；那個結果其實不會改它時，從 `changes` 拿掉。只提醒，不擋 merge |
| 多出 `anchor.invariant_not_checked` | 不變量在這個結果完全沒有查：沒有證明，也沒有抽樣。以前沒有提示，看起來像通過。訊息寫了是哪個結果、原因和怎麼改，細節看 skill 的 `authoring/operation-details.md` 第 4 節。只提醒，不擋 merge |
| 多出 `operation.outcome_never_selected` | 證明了沒有任何合法輸入會得到這個結果，所以它的 `effect` 和不變量都沒有輸入可以檢查。例如條件同時要「庫存 ≥ 5」和「庫存 ≤ 3」，或前面的失敗每次都先成立。以前多半沒有提示。訊息寫了是哪些條件；同一個原因讓好幾個結果都選不到時只有一筆，位置在第一個結果，訊息列出全部；先對需求，再改條件、改 `outcomes` 的順序，或拿掉那個結果。只提醒，不擋 merge |
| 多出 `operation.selection_check_incomplete` | 上面那種檢查沒有查完，或主張超過 `SPECDESK_CLAIM_LIMIT`，而且沒有例子列算出這個結果。加一列會走到它的例子就會消失（輸入要合法，狀態要走得到，也不能落在宣告不可能的組合裡）；擋在前面的條件只寫了文字時，先把它寫成 Predicate。只提醒，不擋 merge |
| 以前「已證明」或「檢查沒有完成」的不變量變成 `anchor.effect_breaks_invariant` | 只看這一次呼叫的值（參數、回傳的名詞，和由它們算出的）的不變量，不再先假設操作前成立。以前的「已證明」沒有意義。把不收的呼叫寫成有 Predicate 的條件、縮小參數的型別，或更正不變量。條件只有文字時不會排除任何呼叫 |
| 外部系統決定的結果（`source: "environment"`）上，有些矛盾消失 | 決策表宣告不可能的組合不再拿來當反例 |
| 決策表有宣告不可能的組合時，少數操作多出矛盾 | 宣告的欄求不出值時，以前整個排除、漏掉了真的矛盾 |
| merge 被擋，但是目標分支上那個不變量是「檢查沒有完成」 | 那裡算完了、有反例，只是分不出走不走得到（診斷的 `sampling.settled` 是 true）。這個變更集讓它變成確定的矛盾，所以算新造成的 |
| 操作的覆蓋數字變了 | `after` 的值經過 `effect` 算出來時，`effect` 讀到的公式和門檻也算例子測到；計算讀到決策表的輸出時，決定結果的分支也算。所以缺口多數變少。只寫 `after`、沒寫 `outcome` 的列，條件讀到的公式和門檻不算測到，同一列補上 `outcome` 就算 |
| 交接被不同的缺口擋下 | 只有設定的 `handoff.blockingCoverageGaps` 列了 `exampleTargets` 的專案會遇到：擋交接的就是上面說的那些缺口，升級後可能多出新的，也可能少掉。升級後先對要交接的範圍讀一次 `get_spec_materials` 的 `readiness.blocking`，缺的補例子列。沒有列的專案不受影響 |
| `effect.conflict` 的豁免失效 | 操作移除、整份換掉一份清單，或改了它的識別值時，豁免多綁了有 ref 指到那份清單的名詞。重新記錄一次；之後那些名詞改了也會失效 |

**開始用 `choices` 之後才會看到**（沒有寫 `choices` 的規格不受影響，不用改）：

| 會看到 | 原因和做法 |
| --- | --- |
| `operation.choice_impossible` | 有一組輸入會得到這個結果，卻沒有值符合限制。新造成的擋 merge，由人豁免或改正：放寬限制，或加條件讓那些輸入得到別的結果 |
| `operation.choice_check_incomplete` | 上面那種沒有查完，或檢查到的輸入太少。只提醒，不擋 merge |
| `operation.fresh_not_compared` | `fresh` 看不出要和哪份清單不同，所以沒有檢查。只提醒，不擋 merge |
| `operation.choice_unconstrained`、`operation.choice_computed`、`operation.changes_chosen_noun`、`operation.fresh_type`、`anchor.choice_reads_no_choice` | 寫法不對：挑的值沒有任何限制、挑的名詞由定義算出或別的操作會改它、型別不能用 `fresh`，或限制沒有讀到挑的名詞。擋 merge |
| `anchor.operation_reads_chosen_noun`、`effect.reads_unpicked_noun`、`anchor.operation_reads_unsourced_noun`、`effect.reads_unsourced_noun` | 讀的時候還沒有挑好的值：條件或權限讀了挑的名詞、讀到只有別的結果才挑的，或只有別的操作才挑的。擋 merge |

挑的名詞同時列在同一個操作的 `params`、`changes` 或 `returns` 時，寫入就拒絕（`semantic.operation_choice_conflict`）。

目標分支上本來就有的矛盾不擋 merge，也可以由人豁免。資料都不用遷移；檢查結果在升級後重算一次，操作多的規格會比以前久一些。

## 已知限制

這一版還沒查完、還查不到的先不擋，之後的版本會收緊。維護時最容易誤會的是：

- **沒有被擋，不代表檢查過。**「檢查沒有完成」和「沒有檢查」都只提醒；只有抽樣通過的主張和只有文字的邏輯 Rule，validate 完全不會提。要看 `get_coverage` 或追溯矩陣。
- **規格自己沒有矛盾、但和需求不同時，只有例子列抓得到。**例子的預期值要從需求來，不要從規格算出來。
- **只有「已證明」是對所有輸入成立。**「限定大小」只到清單的某個筆數，「抽樣通過」只是試過一些輸入沒找到反例，「例子」只有寫下來的那幾列。
- **看存著的資料的不變量只證明會一直保持**，沒有檢查一開始成不成立。只看這一次呼叫的值的不變量，才是對每一次呼叫都檢查。
- 回傳的值由存著的資料用 `effect` 算出時（例如「剩餘 = 上限 − 已用」），不變量的反例可能是實際上走不到的資料，會多報。把資料要滿足的條件寫成條件或型別，或由人豁免。
- 只有 `map` 的結果，參數的 ref 操作後指不到時，模型會報，例子列不報。
- **還寫不出來的**：資料改變之後走不走得到某個狀態、比較兩組值、沿著引用一直往上找、日曆和累加。先寫成文字，並註明沒有檢查。
- 回傳的 `record` 裡有清單時，清單的內容還算不出來。
- 系統挑的新編號（`fresh`）只和現有的比；刪掉的、之前挑過的編號重複使用，還查不到。
- 主張超過 `SPECDESK_CLAIM_LIMIT` 時，沒有檢查到的是最新的 Rule。

## 0.2.1

0.2.0 部署之後，改寫規格時找到的問題（#348–#351）。從 0.2.0 升級：換版、重裝 skill、重新連線 MCP。沒有資料庫的 migration，沒有新的環境變數，規格不用改；儲存的格式和資料庫版本都和 0.2.0 相同，退版不用還原備份，但是 skill 要換回 0.2.0 的、MCP 要重新連線（0.2.0 不收效果的 `operationId`）。從更早的版本升級時，照上面的[升級步驟](#升級步驟)。

**修正**

- **記憶體**：伺服器快取的規格索引原本照檔案大小算上限，實際佔用大約是 11 倍。現在照估計的佔用算，快取大約到 256 MB 為止；最近用過的兩份一定留著，所以很大的規格會超過。用改寫到一半的 `specdesk-spec` 量，JavaScript 的 heap 從約 750 MB 降到約 270 MB；整個程序檢查時仍會到 700–900 MB，容器照舊至少留 1 GB。
- **第一次檢查**：同一個問題只證一次。`specdesk-spec` 改寫到一半的版本，第一次檢查從約 84 秒降到約 36 秒（同一台 Mac）。證明和反例的結論不變。
- **讀取比較不會卡住**：沒有寫入在等時，新的讀取不再等前一批讀完。

**診斷會變的地方**（都是資訊，不影響擋不擋 merge）

| 會看到 | 原因 |
| --- | --- |
| `example.boundary_uncovered` 變少 | `isPresent` 短路的例子列，也算走到那條 Rule |
| `example.boundary_uncovered` 變多 | 值域端點只算這條 Rule 實際讀到的值。條件提早停下、沒有讀到的，以前也算有例子。補一列會讀到它的例子。操作後才檢查的不變量改看操作後的值，所以也可能變少 |
| `lifecycle.guard_value_changed_by_operation` 變少 | 建立主體的結果給的初值，不算「guard 讀的值被操作改掉」 |

**工具和 API**

- `get_changes` 和 HTTP `/changes` 多了選填的 `hintsChanged`，列出改了哪個顯示提示（關鍵情境、決策表的例子）。**`notesChanged` 不再包含這兩種**，靠它判斷的程式要改看新欄位。變更集頁也會寫出改的是哪一種，不再都寫「備註」。
- `expression.effects` 的每一項寫入時可以帶 `operationId`，說明 `outcome` 是哪個操作的結果；不存，讀回不變。
- 事件錨點的 `data` 留給沒有操作觸發的事件，可以一直用。錨在由操作觸發的事件上照舊擋 merge，訊息改成說明要換成哪一種。

## 0.2.2

0.2.1 之後，改寫規格和長期實例上找到的問題（#353–#356、#358–#361）。從 0.2.1 升級：換版、重裝 skill、重新連線 MCP。沒有資料庫的 migration，規格不用改。從更早的版本升級時，照上面的[升級步驟](#升級步驟)。

**換版時停的是舊版**，照舊版的方式關機：正在檢查時可能超過 30 秒，被強制結束。這時新版最多要再等 60 秒才啟動得了，期間會一直重新啟動。先等檢查算完再換，或暫時把停止的寬限時間調長。

**升級後重新看一次檢查結果。** 0.2.0 和 0.2.1 有些「已證明」是錯的：不變量或性質讀到的值，有輸入求不出來（例如除以 0）時，也標成已證明；性質用 `followUp` 又讀決策表的輸出時，可能把不成立的說成已證明。升級後會重新檢查。

**修正**

- **merge 和同步不再停住**：fetch 之後的步驟和 merge 可能互相等，之後同一個專案的 merge 和同步全部停住，要重新啟動才恢復。現在不會互等，等待也都有上限（一般是 5 分鐘），超過就回錯誤、寫進日誌，可以再試。
- **關機快很多**：忙的時候一般也在 24 秒內做完，中間沒有停頓的很長的計算仍可能超過。停止的寬限時間（`stop_grace_period`、`terminationGracePeriodSeconds`）至少要 30 秒。
- **讀長期分支快很多**：讀 `main` 的一條 Rule，在 1,745 個語意檔的規格上從 13–16 秒降到 2 秒以內（同一台 Mac，有別的負載）。
- **好幾個成功結果的操作查得完**：由一張決策表決定是哪一個成功結果時，不變量不再報沒有查完，不用為了檢查拆成好幾個操作。
- **性質讀決策表的輸出**：輸出照表算，不再報表不會給的組合。公式和 Predicate 自己的檢查照舊看每一種組合。
- **資料還原之後，照樣不能核准自己寫的**（設定成不能核准自己寫的才有關）：資料目錄遺失、或資料庫從比較舊的備份還原時，補回資料庫不知道的寫入者。0.2.1 以前的版本寫的（包括退版期間）、又沒有備份到的查不出來，只在操作紀錄標明。
- **merge 結果不明時，等結果確定才從備份重建**：這時資料目錄遺失的話，變更集會先不能用。目標分支一直沒有往前時不會自己確定，要放棄它。

**診斷會變的地方**

| 會看到 | 原因和做法 |
| --- | --- |
| 「已證明」變成「檢查沒有完成」或「抽樣通過」 | 有輸入求不出值，訊息寫了是哪一組。擋掉那組輸入，或讓公式在那裡有值。不擋 merge |
| 「已證明」變成有反例 | 性質用 `followUp` 又讀決策表的輸出，以前證錯了。照反例修 |
| 「檢查沒有完成」變成已證明，或有反例 | 有好幾個成功結果的操作、讀決策表輸出的性質，現在查得完。反例是規格本來就有的問題；這個變更集新造成的擋 merge |
| 讀決策表輸出的性質，反例變少 | 以前的反例可能是表不會給的組合。反例現在寫出表的輸入 |
| 讀決策表輸出的性質，「已證明」變成「檢查沒有完成」 | 有輸入沒有任何一列回答，或兩列答案不同。補上缺口，或寫 `infeasible`。表有操作欄，或欄的值求不出來時也會這樣，這兩種補缺口沒有用 |
| `example.boundary_uncovered` 變少 | 證明了沒有任何例子落得上去的門檻不再列，改算在 `boundaries.leftOut` |

**工具和 API**

- `get_change_set` 多了 `targetMoved`、`targetCommit`：目標分支有這個變更集還沒帶進來的內容。審查前先同步。
- `union` 的兩邊都直接寫成集合字面值時，不用有共同的值。
- merge 和同步等太久時，用的是原有的代碼：`persistence.busy`、`merge.fetch_failed`、`branch_merge.fetch_failed`、`change_set.git_failed`，可以再試。前三個的內容都不變；`change_set.git_failed` 可能已經改了一部分，再試之前先讀變更集現在的狀態（原本寫「內容都不變」，不對，0.2.3 更正）。`merge.result_unknown` 照舊要等結果確定。
- 關機時被中斷的動作：
  - 讀取回 503 和 `project.runtime_closed`，可以再試，以前不是 503。MCP 工具回的是帶同一個代碼的錯誤結果。
  - 寫入可能已經存好，重送之前先讀一次。
  - 還沒開始推的 merge 回 `merge.stopped`。推到一半的，連線可能直接斷掉；重新啟動後看變更集的狀態，還是結果不明時再按一次 merge。

**設定**：`NITRO_SHUTDOWN_TIMEOUT`（毫秒）的預設改成 12000，是等連線和收尾各自的上限。設定過的，兩段加起來要小於停止的寬限時間。

**退回 0.2.1**：不用還原備份，但是

- 用了上面 `union` 新寫法的規格，0.2.1 會報型別錯誤，**整個專案的變更集都不能 merge**，包括無關的。退版前先改寫成一個字面值，並 merge 到 `main`。
- skill 要換回 0.2.1 的，MCP 要重新連線。
- 上面的錯都會回來，包括錯的「已證明」。

## 0.2.3

0.2.2 之後的修正和收緊（#357、#364–#395）。大部分來自改寫規格時的回報（#347），和 104 題規格細節的決定（D545–D552）。從 0.2.2 升級：換版、重裝 skill、重新連線 MCP。沒有資料庫的 migration，沒有新的環境變數，規格 repo 不用轉換。從更早的版本升級時，照上面的[升級步驟](#升級步驟)。

**升級後重新看一次檢查結果。** 所有主張都會重新檢查，剛升級時比較慢。0.2.2 有些結論說得太肯定，見下面「診斷會變的地方」。

**修正**

- **求不出值的條件**：以前當成一定不成立，所以可能把走得到的狀態說成走不到。現在兩種可能都看；只靠不確定的路得到的結論，改成「檢查沒有完成」。
- **沿引用讀到的 `record` 比相等**：裡面的集合以前可能比成自己那一筆，現在比的是對方那一筆。
- **git 做到一半失敗時照實說**：同步、改目標和寫入失敗時，不再說「沒有改變」。之前那次 push 的結果還不明就停止服務或封存時，回結果不明，不回「已停止」。
- **資料遺失後重建變更集**：少漏標「內容丟失」；沒有人寫過的不再誤標。
- **衝突自己解除**：衝突的兩邊後來變成一樣時，下一次同步就解除，核准不變。
- **看不到專案的人**刪除專案或指派專案管理時，回「找不到專案」，和其他動作相同。

**變嚴的地方**

已經存著的內容照樣打得開，但是 `main` 上只要有一處不合，**整個專案的變更集都不能 merge**，包括無關的，要在同一個變更集全部修好。超過 16 層和代號只差大小寫的，要在同一次寫入就改掉：只改別的欄位會被拒絕，刪除節點也不能解除。升級後先開一個變更集跑一次檢查，看有沒有標 `preExisting` 的 error。用 `specdesk-spec` 的唯讀複本比過，都沒有不合的。

| 會看到 | 原因和做法 |
| --- | --- |
| `semantic.noun_type_invalid`、`noun.field_noun_limit` | 資料超過 16 層，最外面的清單現在也算一層。直接寫超過時拒絕寫入，已經存著的和沿用別的名詞才超過的擋 merge |
| `expression.composition_invalid` | 兩份不同清單的識別值放在一起算。擋 merge；訊息寫了真的要當文字比時怎麼寫 |
| `semantic.element_id_duplicate` | 操作結果的 ID 和別的元素重複。現在寫入時就看整個 Workspace，直接拒絕；以前到檢查才報 |
| `semantic.expression_invalid`（訊息有 `NAME_INVALID`） | 巢狀的逐筆運算裡，兩層替每一筆取的代號（`as`）只差大小寫。拒絕寫入，已經存著的擋 merge；改成不同的名字 |
| `operation.param_computed` | 由公式算出來的名詞不能當參數。擋 merge |
| `anchor.operation_reads_triggered_state`、`anchor.operation_reads_created_state` 出現在決策表的欄 | 決定結果的決策表，讀了這個操作自己會改到的狀態。擋 merge。條件反過來放寬了：讀不會被這個操作改到的狀態，現在可以 |

**診斷會變的地方**

| 會看到 | 原因和做法 |
| --- | --- |
| `effect.evaluation_failure`、`effect.value_check_incomplete`、`property.evaluation_failure`、`anchor.evaluation_failure` | 直接寫在 `effect`、`assume` 裡的除法可能除以 0。只提醒，不擋 merge |
| 走得到、回得去這類主張，或必要的不變量，變成「檢查沒有完成」 | 結論要靠求不出值的條件。讓條件在那裡有值，或寫成確定的。不擋 merge |
| 走得到這類主張從不成立變成成立，或必要的不變量多出反例 | 求不出值的條件以前當成不成立。新造成的反例擋 merge |
| 多出 `example.mismatch`、`example.not_evaluable`，或兩者互換 | 例子列現在會把當時的狀態代進條件；填了外部系統的結果時，也會比對操作後的值。照訊息修例子或規格 |
| 用到上面那種 `record` 比較的主張，結論改變 | 以前可能比錯。新造成的反例擋 merge |
| `anchor.assume_vacuous`，Rule 變成沒有依據 | 不變量的前提永遠不成立，等於什麼都沒檢查，不再算依據。改前提，或補別的依據。設定了缺依據會擋交接的專案，交接會被擋 |
| 決策表多報缺口 | 表讀的 Lifecycle 已經刪除時，改看它的全部狀態 |
| 覆蓋的層級改變 | 只針對某一個矛盾的豁免，以前算覆蓋時不看，現在會算：每一個不成立的必要主張都有豁免時才算依據，所以可能從沒有依據變成有。同時有固定算法、又由系統挑的名詞，靠它的「已證明」降成「例子一致」。豁免之後才加的決策表 guard 要重新豁免 |
| 證據多一句假設 | 系統挑的新編號，照型別算得出可能用完、當成用不完，或算不出來時，都會寫出來 |

**新的寫法**

- **例子列可以指定外部系統的結果**：填由環境決定的結果，後面的值照它比對。還沒比對的列標成新的狀態 `notCompared`。
- 名詞的 `initial`、`per`、`outside`，Lifecycle 的 `per`，操作結果的 `whenExists`：都是選填。這一版**只檢查寫法**，還不會用它們走狀態。寫錯會擋 merge；替既有的 Lifecycle 補 `per` 時，原本的建立操作也可能要跟著改。走狀態的檢查還沒做，所以主張的 `claims`、名詞的 `outside: "increasing"` 和錨點的 `mustRun` 都拒絕寫入（`semantic.not_supported_yet`）。
- 系統挑新編號的 `fresh`，現在也可以用在 enum、boolean 和 `ref`。

**工具和 API**

| 變化 | 要改什麼 |
| --- | --- |
| MCP 多了 `cancel_merge_wait` | 取消「算完後 merge」。HTTP 的取消也收 token；專案封存時不能取消 |
| 讀不到目標分支時，`mergeBlocked` 照舊是 `null`，個別診斷可能帶 `blocksMerge: true` | 帶這個標記的一定會擋，不用等讀得到 |
| 撤銷已經結束的 token 回 409 `token.not_active` | 把重複撤銷當成成功的腳本要改；CLI 的結束代碼是 1 |
| 個人 token 撤回核准要有核准權限 | 沒有時回 403 `auth.scope_denied` |
| 核准可以多帶 `headCommit` | 選填，建議帶。資料庫從備份還原之後，用舊畫面的核准會得到 `approval.stale` |
| 讀連線設定，不是專案管理的人看不到 `credential` | 回應裡沒有這個欄位；操作紀錄裡設定認證那一筆的種類和指紋是空的 |
| 看不到專案的人回 404 `project.not_found` | 以前刪除專案、指派專案管理是 403。成員但不是平台管理員的照舊是 403 |
| 已關閉的變更集按 merge 回 `change_set.closed`；結果不明是 `merge.result_unknown`、`branch_merge.result_unknown` | 以前可能回「已停止」 |
| 專案封存或認證失效時可以標記刪除 | 刪除訊息或 Decision 說明的 API 照樣可以用，一律是 `removal: "tombstone"`，不撤回；修改和新留言照舊拒絕。Workbench 還沒有這個按鈕 |
| 讀操作時 `params` 一定有值 | 沒有參數是 `[]` |
| 自己寫程式讀回應的，要認得新的值 | 例子列的 `notCompared`、覆蓋的 `assume_vacuous`、交接 `underGuards` 的 `incomplete`、名詞的 `initialUnknown`。`readiness.advisory` 也可能多出帶進來、還沒查完的定義 |

**核准規則裡有失效的職責時**（職責刪掉了，或拿掉了那一類的核准權限），規則修好之前，需要的核准人可能比原本少。升級後看一次核准規則。

**維護**

- 重建變更集時，資料目錄會多一個 `rebuilding/`，正常時很快清掉。資料庫還原過的變更集，重建時可能新出現「內容丟失」：那是以前漏標的。
- `salvage/` 不會自動清，裡面可能是唯一一份內容。怎麼判斷能不能刪、留著 `*.lock` 時怎麼處理，看 [README](../../README.md) 的 "A lost data directory"。

**退回 0.2.2**：資料庫不用還原備份，但是

- `main` 上有下面任何一種時，0.2.2 讀得到，但是會報錯，**整個專案的變更集都不能 merge**，包括無關的。退版前先拿掉，並 merge 到 `main`：
  - 名詞的 `initial`、`per`、`outside`，Lifecycle 的 `per`，結果的 `whenExists`（`semantic.unknown_field`）；
  - 條件讀了操作不會改到的狀態（`anchor.operation_reads_triggered_state`）；
  - `fresh` 用在 enum、boolean 或 `ref`（`operation.fresh_type`）。
- 例子列填了外部系統的結果不用拿掉，0.2.2 只提醒模型驗不了。已經退版才發現被擋的，升回 0.2.3 就能 merge。
- skill 要換回 0.2.2 的，MCP 要重新連線。
- 上面修好的錯都會回來。

## 0.2.3 之後（還沒發布）

**拿掉舊格式的暫時相容**（D477 (4)；清單在 [spec-migration-record.md](spec-migration-record.md) §4.8）。`specdesk-spec` 的 `main` 已經改完，不受影響。其他規格 repo、其他長期分支、還沒 merge 的變更集，**升級之前**在 0.2.3 上先查、先改：

| 還有這個的 | 升級後會看到 | 怎麼改 |
| --- | --- | --- |
| Feature 沒有 `rank` | `semantic.required`（`/rank`），擋 merge | 升級後用 `update` 整份改寫，不寫 `rank`，由工具配發，放在同一章最後；要指定位置用 `move` 帶 `place`。同一章要一起改寫 `rank` 的 Feature 還和目標分支衝突時會被拒（`semantic.rank_conflicted`），先解決那個衝突。升級前只有 `move` 會配發 |
| Feature 有 `mainScenario` | `semantic.unknown_field`，擋 merge | `update` 改寫成 `keyScenarios`。升級前後都能做；同時沒有 `rank` 的，升級後同一次 `update` 就一起修好（`move` 會先被 `mainScenario` 擋下） |
| `workspace.json` 有 `partitions` | `workspace.unknown_field`，整份設定不合法：核准規則改用最後一份有效設定，沒有的話不能核准和 merge | 最好在升級前處理：在每個長期分支改一次設定就會清掉。升級後用變更集的 `replace`（只有 MCP 和 HTTP 有，Workbench 沒有）；沒有可用的最後一份有效設定時，變更集不能核准（`approval.rules_unavailable`）也不能 merge（`merge.target_unreadable`），只能直接在那個分支上改檔案、push |
| 讀取工具帶頂層的 `changeSetId` | `malformed_payload`，訊息說改用 `at: { changeSetId }` | 改用 `at`，並重裝 skill。寫入、validate 這些以變更集為對象的工具照舊用 `changeSetId` |

**變快的地方**（#427；沒有 migration，判斷都不變；API 的格式只有收件匣的列表少一個欄位，見下面）

- 打開 Feature、追溯矩陣和 Rule 的例子：判斷留言串的 merge 在不在這個版本裡，不管有幾個變更集都只問 git 一次，同一個版本之後不再問。以前每個變更集各問兩次，伺服器記憶體用得越多越慢。
- 打開 Feature：同一個版本的公式和名詞只整理一次，不再每個情境各整理一次。
- 在大綱點節點：不再重畫整份詞彙表，畫面外的名詞不排版。
- 進 Spec 分頁：大綱一次讀完，不再分 7 次。切到別的分頁再回來，先顯示上次的大綱，同時重新讀。`GET /api/projects/:slug/semantic` 的 `limit` 上限從 500 改成 5000；變更集底下的 `…/change-sets/:id/semantic` 和 MCP 照舊是 500。
- 收件匣：「載入更多」只讀下一頁。列表的 `thread` 不再帶 `impact`（影響確認串的節點和確認，一串可能有幾百 KB），`GET …/inbox` 和 MCP 的 `list_inbox` 都一樣；要看時讀那一個留言串（`get_review_thread`）。
- 靜態檔和 `GET /api/projects/…` 的 JSON 會壓縮（D597）。新的環境變數 `SPECDESK_COMPRESS_RESPONSES` 預設 `true`，不用設定；前面的 proxy 會壓縮 API 的回應時可以設成 `false`，交給它做；沿用舊的 `compose.yaml` 時，要自己把這個變數加進 `environment`。

**修好的錯**

- 同一組裡同時有 `rank` 相同的、內容不合法的，和沒有 `rank` 又內容不合法的 Feature（或 Rule）時，在中間建立或搬移一個，其他沒有 `rank` 的不會再跑到最前面。
- 重建變更集到一半中斷，搬到 `salvage/` 的內容又在接著重建之前不見了（例如被人刪掉），現在會標「內容丟失」；以前當成什麼都沒少。升級的當下剛好有中斷的重建時，分不出搬了沒有，可能內容沒少也標。
