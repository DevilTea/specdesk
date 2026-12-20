# P1-02 spec-tool 回歸基準：逐案對照表

[← 第 1 階段計畫](../docs/plan/phase-1.md)

- 狀態：完成（2026-12-16）。73 個案例都有處理：「保留」和「改寫」的 46 個各有一個同代號的測試，在 `tests/spec-tool-regression.test.ts`；「不搬」的 27 個寫了理由。那個檔案最後一個測試檢查這張表和測試一致（73 列、代號不重複、搬的每一列都有測試、統計相符），所以改這張表的「處理」欄時測試要一起改。
- 來源：deviltea-labs `packages/spec-tool` c153b6b 的 `src/v1/*.unit.test.ts`，15 個檔案、73 個測試案例（取得方式見[第 1 階段計畫的起點](../docs/plan/phase-1.md#起點)）。spec-tool 的測試都在程式裡直接建資料，沒有另外的 fixture 檔。
- 依據：D113（spec-tool 的測試當回歸基準）、D153（不沿用的機制，11 §3）、D165（沿用的模型和結構驗證，11 §2）、D335（涵蓋使用情境，不要求行為一致，RFC 和 spec-tool 衝突時以 RFC 為準）。
- 這一版照基礎重構之後的格式寫（2026-12-16）：每條 Rule 一個檔案，帶 `parent` 和 `rank`（D321）；Rule 和 Clause 合併、Contract 拿掉，Rule 可以帶 `constrains`（D336）；Scenario 的步驟是三段（D331）；Lifecycle 存 specdesk 自己的格式（D323，spec-tool 沒有對應的東西）。2026-12-03 的第一版（內嵌的 Rule、Contract、Clause）在 Git 歷史裡。

## 怎麼讀這張表

- **處理**：
  - **保留**：這個情境在 specdesk 的結果和 spec-tool 相同（拒絕的照樣拒絕、成功的照樣成功），只是介面和錯誤碼換成 specdesk 的。
  - **改寫**：要測的情境還在，但 RFC 改了行為；測試照「specdesk 的行為」那一欄斷言，不照 spec-tool 的結果。
  - **不搬**：機制在 specdesk 不存在，或不屬於語意模型；「依據」欄寫理由。行為在 specdesk 仍然有、只是不屬於語意模型的（例如 W2），理由裡寫出已有的測試檔。理由多數是 D153 不沿用的機制；Contract、Clause 是 D336 拿掉的，Gherkin 來源檔是 D59，這些照 D335 以 RFC 為準。
  - 「保留」不代表以後不能改：RFC 改了，就把那一列改成「改寫」（D335）。
- **測試打的介面**：寫入是批次寫入 `applySemanticBatch`（MCP 的 `write_semantic_nodes` 呼叫的就是它；請求形狀另外用工具的輸入 schema `semanticBatchSchema` 檢查）；讀取是用 ID 讀、大綱、搜尋、反向索引、`validate` 和 Gherkin 匯出。變更集、權限、MCP 傳輸不在這個檔案裡測（`tests/platform-projects-semantic.test.ts`、`tests/platform-projects-mcp.test.ts`）。
- **落點**：每個搬過來的案例在 `tests/spec-tool-regression.test.ts` 有一個情境；「細節在」後面是更完整地測這個行為各種邊界的既有測試檔。

## 共同的差異

這些差異影響很多案例，表格裡只寫代號：

| 代號 | spec-tool | specdesk | 依據 |
| --- | --- | --- | --- |
| R | 整個 workspace 一個 revision；每次寫入都帶 `expectedRevision` | 每個資源各自的 revision（Rule 也有自己的）；一批寫入帶 `expectedRevisions`，在一個交易裡 | D134、D153、D321 |
| F | Markdown + YAML frontmatter、`.feature` 檔；Markdown 內文是備註 | pretty-printed JSON，一個節點一個檔案；備註是 `notes` 欄位；Gherkin 只是匯出格式 | D59、D69、20 §2 |
| D | 被引用的節點不能刪；`not_found` 的目標拒絕寫入 | 軟刪除，內容留著、可以復原；目標不存在或已軟刪除不擋寫入，`validate` 診斷：不存在擋 merge，已刪除只警告 | D58、D110、D257 |
| L | repo 根目錄的鎖檔、reader／writer token、staging 檔、不保證 crash-atomic 的跨檔寫入 | 儲存引擎的鎖和交易日誌（第 0 階段） | D153 |
| C | 自己的 CLI（resource-first、JSON stdin）和 TypeScript client | MCP 和 HTTP API 是唯一的對外介面；寫入只透過 MCP | D9、D54、D55、24 §1 |
| E | 讀取時把關係算成 edge（`graph.incoming`、`outgoing`、`changedEdges`） | 關係和結構性引用（Rule 的 `parent`）的反向索引，可以重建 | D72、D95、21 §2 |

## 逐案對照

### workspace.unit.test.ts

| # | 測試案例 | specdesk 的行為 | 處理 | 依據 | 落點 |
| --- | --- | --- | --- | --- | --- |
| W1 | initializes only the exact manifest and validates an empty semantic graph | Workspace 由變更集初始化（第 0 階段）；沒有語意內容時 `validate` 沒有診斷，大綱是空的 | 改寫 | 20 §6、F | `tests/spec-tool-regression.test.ts`；細節在 `tests/platform-projects-workspace-config.test.ts`（初始化本身） |
| W2 | refuses to replace an existing workspace even if empty | 已經有 Workspace 時拒絕初始化（`workspace.already_initialized`），是第 0 階段 Workspace 設定的行為，不屬於語意模型 | 不搬 | 20 §6（不是 spec-tool 模型層的行為；`tests/platform-projects-workspace-config.test.ts` 已有） | — |
| W3 | uses globally canonical UUIDv7 and excludes Markdown notes from semantic revision | ID 是工具配發的小寫 UUIDv7，呼叫端不能指定。revision 是單一資源檔案內容的雜湊：只改 `notes` 會改這個資源的 revision，別的資源不變 | 改寫 | D57、D69、D134、R | `tests/spec-tool-regression.test.ts`；細節在 `tests/semantic-batch.test.ts`（呼叫端指定 ID） |
| W4 | materializes Story motivates edges only to existing Features | `motivates` 指向不存在的 Feature 時寫入成功，`validate` 報 error、擋 merge；反向索引查不到不存在的目標 | 改寫 | D110、E | `tests/spec-tool-regression.test.ts`；細節在 `tests/derived-index.test.ts` |
| W5 | rejects unknown layout entries, invalid frontmatter, bad IDs and symbolic links | 語意資料夾裡不是資源的檔案（`validation.off_layout_file`）和讀不懂的檔案（`validation.unreadable_resource`）由 `validate` 標出；讀取略過它並列在 `diagnostics`，其他資源照常讀。沒有 frontmatter；符號連結由儲存引擎處理（第 0 階段） | 改寫 | F、20 §2、D110 | `tests/spec-tool-regression.test.ts`；細節在 `tests/derived-index.test.ts` |
| W6 | rejects non-string frontmatter keys rather than silently ignoring unknown fields | 不認得的欄位寫入時拒絕（`semantic.unknown_field`），什麼都沒寫；JSON 沒有非字串的 key | 改寫 | F、D250 | `tests/spec-tool-regression.test.ts`；細節在 `tests/semantic-nodes.test.ts` |
| W7 | rejects duplicate semantic IDs across kinds | ID 由工具配發，服務寫不出重複的；繞過服務造成的同一個 ID 兩個檔案，`validate` 在每個檔案各報一筆 `validation.duplicate_id` | 保留 | 20 §7、D134 | `tests/spec-tool-regression.test.ts`；細節在 `tests/derived-index.test.ts` |

### client.unit.test.ts

| # | 測試案例 | specdesk 的行為 | 處理 | 依據 | 落點 |
| --- | --- | --- | --- | --- | --- |
| C1 | creates, reads, updates, no-ops and deletes Features with optimistic concurrency | 建立、用 ID 讀、修改、軟刪除 Feature；舊的 revision 回 `semantic.revision_conflict`；內容沒變的修改不寫入、revision 不變；刪除後預設讀不到，要求時才列出 | 改寫 | R、D58、D134 | `tests/spec-tool-regression.test.ts`；細節在 `tests/semantic-batch.test.ts` |
| C2 | preserves the entire unrelated Markdown body on semantic updates | 沒有 Markdown 內文；`notes` 是欄位，修改是整份取代，帶著原本的 `notes` 就逐字保留 | 改寫 | F、D69 | `tests/spec-tool-regression.test.ts`；細節在 `tests/semantic-nodes.test.ts` |
| C3 | enforces Story relations and exposes graph queries, edge deltas and outgoing cleanup | `motivates` 至少一個 Feature；「誰 motivates 這個 Feature」由反向索引回答，改關係之後跟著變；Story 軟刪除之後索引裡標成已刪除，不產生診斷。沒有 edge 差異的回傳值 | 改寫 | D250、E | `tests/spec-tool-regression.test.ts`；細節在 `tests/derived-index.test.ts` |
| C4 | rejects duplicate or empty relations, wrong target kind and invalid request keys | 重複、空的關係、種類不對、不認得的欄位在寫入時拒絕；操作本身多了欄位由 MCP 工具的輸入 schema 拒絕 | 保留 | 11 §2、D250 | `tests/spec-tool-regression.test.ts`；細節在 `tests/semantic-nodes.test.ts`、`tests/platform-projects-mcp.test.ts` |
| C5 | serializes simultaneous local mutations with the same expected revision | 兩個寫入帶同一個 revision 改同一個資源：一個成功、一個 `semantic.revision_conflict` | 保留 | D134、R | `tests/spec-tool-regression.test.ts`；細節在 `tests/semantic-nodes.test.ts` |
| C6 | blocks semantic reads and writes for invalid persistence while allowing validation | 方向相反：一個檔案壞掉不擋其他資源的讀寫；直接讀壞掉的那個回 `semantic.unreadable_resource`，搜尋和大綱把它列在 `diagnostics`，`validate` 標出 | 改寫 | D110、R | `tests/spec-tool-regression.test.ts`；細節在 `tests/semantic-batch.test.ts`、`tests/semantic-gherkin.test.ts`（匯出略過讀不懂的檔案） |

### client-gate.unit.test.ts

G1、G2 的子案例逐一對照在[下一節](#g1g2-的子案例)。

| # | 測試案例 | specdesk 的行為 | 處理 | 依據 | 落點 |
| --- | --- | --- | --- | --- | --- |
| G1 | rejects malformed request shapes, semantic text, UUIDs and revisions before mutation（28 個子案例） | 請求形狀由 MCP 工具的輸入 schema 拒絕；空白文字、不是 UUIDv7 的 ID、有換行字元的 title 和步驟由寫入檢查拒絕，什麼都沒寫。步驟順序的 4 個子案例結構上不可能（D331）；`graph.*` 的 4 個子案例沒有對應的操作 | 保留 | 11 §2、D250、D253、D331、C | `tests/spec-tool-regression.test.ts`；細節在 `tests/semantic-nodes.test.ts`、`tests/platform-projects-mcp.test.ts` |
| G2 | rejects wrong semantic relation kinds, duplicate targets, missing nodes and invalid ownership（47 個子案例） | 種類不對、重複、空的關係：寫入時拒絕。關係的目標不存在：寫入成功，`validate` 報 error。操作的對象不存在：`semantic.node_not_found`。`referenced_unit`：被引用的節點照樣能軟刪除，引用方只有警告。列出子節點的刪除沒有對應的操作 | 改寫 | D58、D110、D250、D336 | `tests/spec-tool-regression.test.ts`；細節在 `tests/semantic-nodes.test.ts`、`tests/semantic-batch.test.ts`、`tests/derived-index.test.ts` |
| G3 | returns empty change sets for idempotent updates, relations, reorder and same-owner reparent | 內容沒變的寫入不寫檔（`resources` 是空的）：同樣的內容、目標換個順序、加了又拿掉的關係、搬到原本的位置。真的重新排序只寫被搬的那條 Rule 的 `rank` | 改寫 | R、20 §2、D321 | `tests/spec-tool-regression.test.ts`；細節在 `tests/semantic-batch.test.ts` |

### rule.unit.test.ts

| # | 測試案例 | specdesk 的行為 | 處理 | 依據 | 落點 |
| --- | --- | --- | --- | --- | --- |
| U1 | creates, reads, updates and deletes globally addressable Rule nodes | 每條 Rule 一個檔案、自己的 ID 和 revision；用 ID 讀得到，讀 Feature 時依序列出；刪除是軟刪除，用同一個 ID 復原；整個過程不動 Feature 的檔案 | 改寫 | D58、D134、D321 | `tests/spec-tool-regression.test.ts`；細節在 `tests/semantic-nodes.test.ts`、`tests/semantic-batch.test.ts` |
| U2 | reorders with complete sets without semantic revision changes | 重新排序用位置（最前、最後、某條之前或之後），不列出全部的 Rule；只寫被搬的那條 Rule 的 `rank`，Feature、其他 Rule、引用方的 revision 都不變；呼叫端不能寫 `rank` | 改寫 | 11 §2〔推得：D321、D57〕、R | `tests/spec-tool-regression.test.ts`；細節在 `tests/semantic-batch.test.ts` |
| U3 | reparents a stable Rule to another Feature tail and preserves both bodies | 把 Rule 搬到另一個 Feature：ID 不變、放在最後，只寫這條 Rule 的檔案；示範它的 Scenario 不用改 | 保留 | 11 §2、D321 | `tests/spec-tool-regression.test.ts`；細節在 `tests/semantic-batch.test.ts` |
| U4 | rejects duplicate Rule IDs across Features and invalid embedded schemas | Rule 不再內嵌：Feature 帶 `rules` 是不認得的欄位；Rule 的必填欄位和格式錯誤寫入時拒絕；繞過服務造成的重複 ID 由 `validate` 標出 | 改寫 | 20 §7、D250、D321 | `tests/spec-tool-regression.test.ts`；細節在 `tests/semantic-nodes.test.ts`、`tests/derived-index.test.ts` |
| U5 | rolls back both original files when post-publish verification fails | 一批裡後面的操作被拒絕時，前面的搬移和修改都沒有寫入。這裡測的是整批全有或全無（被拒絕的一批什麼都不寫）；寫到一半中斷的復原靠交易日誌，不在這個測試 | 改寫 | L、D67 | `tests/spec-tool-regression.test.ts`；細節在 `tests/semantic-batch.test.ts`（崩潰後復原） |
| U6 | exposes Rule operations through JSON-stdin CLI | 沒有 CLI；同樣的操作在 MCP 的批次寫入工具 | 不搬 | C（D9、D54：對外介面只有 MCP 和 HTTP API） | — |

### contract.unit.test.ts

D336 之後沒有 Contract 和 Clause：原本的 Contract 是一個放共用政策的 Feature，Clause 是帶 `constrains` 的 Rule。

| # | 測試案例 | specdesk 的行為 | 處理 | 依據 | 落點 |
| --- | --- | --- | --- | --- | --- |
| K1 | persists standalone Contract with canonical fields and validates Feature-only 1..N scope | 範圍寫在 Rule 的 `constrains`：一個以上的 Feature 或 Rule，存檔時排序；空的清單、Story 或 Scenario 當目標在寫入時拒絕 | 改寫 | 11 §2、D336 | `tests/spec-tool-regression.test.ts`；細節在 `tests/semantic-nodes.test.ts` |
| K2 | materializes Clause inherited effective edges, and changes them with Contract scope | 沒有沿用的範圍：Feature 沒有 `constrains`，Rule 沒寫就是不限制任何東西，也就沒有「有效範圍」要算 | 不搬 | D336（Contract 的範圍和沿用一起拿掉） | — |
| K3 | treats optional Clause override as a full nonempty replacement and null as inheritance | `constrains` 選填：有寫就不能是空的，修改時整份取代；`null` 是格式錯誤；不寫就是拿掉，不是沿用 | 改寫 | 11 §2、D336 | `tests/spec-tool-regression.test.ts`；細節在 `tests/semantic-nodes.test.ts` |
| K4 | reorders without semantic revision change, reparents with preserved ID and recomputed inherited scope | 同 U2、U3：重新排序或搬到另一個 Feature 時 ID 和自己的 `constrains` 都不變（沒有要重算的沿用範圍）；搬進它 `constrains` 的 Feature 會被拒絕 | 改寫 | D321、D336 | `tests/spec-tool-regression.test.ts`；細節在 `tests/semantic-batch.test.ts` |
| K5 | blocks ordinary delete for inbound references and attached Clause children | 還有 Rule 的 Feature、被 `constrains` 或 `demonstrates` 的 Rule 都能軟刪除；Feature 刪除後它的 Rule 算已刪除（檔案不動），引用方只有警告 | 改寫 | D58、D110、D321 | `tests/spec-tool-regression.test.ts`；細節在 `tests/semantic-batch.test.ts`、`tests/derived-index.test.ts` |
| K6 | rejects invalid persisted Clause schema, optional null and duplicate UUIDs across kinds | 繞過服務寫進檔案的 `constrains: null`、空的 `constrains`、種類不對的目標，`validate` 都報 error、擋 merge（重複的 ID 見 W7） | 改寫 | 22 §3、D250、D336 | `tests/spec-tool-regression.test.ts`；細節在 `tests/derived-index.test.ts` |
| K7 | exposes compiled-contract CRUD and Clause operations through JSON-stdin resource CLI | 沒有 CLI，也沒有 Contract | 不搬 | C、D336 | — |

### scenario.unit.test.ts

| # | 測試案例 | specdesk 的行為 | 處理 | 依據 | 落點 |
| --- | --- | --- | --- | --- | --- |
| S1 | creates a one-Scenario container and derives normalized Scenario node and demonstrates edges | Scenario 是自己的 JSON 檔：title、三段步驟、`demonstrates`；反向索引在每個目標底下列出它 | 改寫 | F、D331、E | `tests/spec-tool-regression.test.ts`；細節在 `tests/semantic-nodes.test.ts`、`tests/derived-index.test.ts` |
| S2 | updates Scenario semantic fields while preserving Feature label, comments and normalized And/But | 修改 title 和步驟，ID 和 `notes` 留著；沒有 `.feature` 容器和註解；And 只是匯出時同一段第二步的呈現 | 改寫 | F、D66、D331 | `tests/spec-tool-regression.test.ts`；細節在 `tests/semantic-gherkin.test.ts` |
| S3 | enforces demonstrates legality/cardinality and protects referenced Rules and Features | `demonstrates` 至少一個 Rule 或 Feature、種類不對拒絕；被示範的 Rule、Feature 照樣能軟刪除，Scenario 只有警告 | 改寫 | D250、D58、D110 | `tests/spec-tool-regression.test.ts`；細節在 `tests/semantic-nodes.test.ts`、`tests/derived-index.test.ts` |
| S4 | supports multiple Scenarios per manually authored container and preserves an unaffected sibling | 一個 Scenario 一個檔案，沒有手寫的容器 | 不搬 | F（D59：Gherkin 只是匯出格式，沒有 `.feature` 來源檔） | — |
| S5 | rejects unsupported Gherkin grammar, incorrect metadata and illegal step phases | 不解析 Gherkin。步驟順序**結構上不可能**出錯（D331：步驟放在 `given`、`when`、`then` 三段，沒有關鍵字欄位）；`when`、`then` 至少各一步；Gherkin 其他語法不是欄位，寫了就是不認得的欄位 | 改寫 | D59、D331、D250 | `tests/spec-tool-regression.test.ts`；細節在 `tests/semantic-nodes.test.ts`、`tests/semantic-gherkin.test.ts`（匯出能被 `@cucumber/gherkin` 解析） |
| S6 | rejects multiline Gherkin title and step injection without changing persistence | title 或步驟帶換行（後面接 tag 或關鍵字）時寫入拒絕，什麼都沒寫 | 保留 | 11 §2、D253 | `tests/spec-tool-regression.test.ts`；細節在 `tests/semantic-nodes.test.ts` |
| S7 | rejects Unicode line separators and diagnoses malformed demonstrates without persisting a file | U+2028、U+2029 和其他換行字元都算換行；格式錯誤的 `demonstrates` 寫入拒絕，沒有留下檔案 | 保留 | 11 §2〔推得：D165〕、D253 | `tests/spec-tool-regression.test.ts`；細節在 `tests/semantic-nodes.test.ts` |
| S8 | makes Scenario resource commands available through JSON-stdin CLI | 沒有 CLI | 不搬 | C | — |

### lifecycle.unit.test.ts

spec-tool 的「lifecycle」指 Rule、Clause 互轉和連同子節點刪除，和 specdesk 的 Lifecycle 資源（11 §7）無關。D336 之後沒有兩種節點可以互轉：「轉成 Clause」就是 Rule 加上 `constrains`（要的話再搬到放共用政策的 Feature），「轉回 Rule」就是拿掉 `constrains`。

| # | 測試案例 | specdesk 的行為 | 處理 | 依據 | 落點 |
| --- | --- | --- | --- | --- | --- |
| Y1 | promotes Rule to inherited Clause with stable identity and keeps Scenario demonstrations | Rule 加上 `constrains`、同一批裡搬到新建的政策 Feature：ID 不變，示範它的 Scenario 不用改 | 改寫 | D336、D321 | `tests/spec-tool-regression.test.ts`；細節在 `tests/semantic-batch.test.ts` |
| Y2 | requires explicit final constrains on promotion and rejects illegal self-target or wrong owners | 加上的 `constrains` 在寫入時檢查種類、不能是自己、不能是自己的 Feature；目標不存在時寫入成功，`validate` 報 error | 改寫 | D250、D110、D336 | `tests/spec-tool-regression.test.ts`；細節在 `tests/semantic-batch.test.ts` |
| Y3 | blocks promotion of a Rule constrained by another Clause without modifying persistence | 衝突不存在了：Rule 指向 Rule 的 `constrains` 是合法的（D336），被別的 Rule `constrains` 的 Rule 自己也能加上 `constrains`，不拒絕也沒有診斷 | 改寫 | D336（2026-12-03 對這一案的決定跟著失效，見[已決定的問題](#已決定的問題)） | `tests/spec-tool-regression.test.ts` |
| Y4 | demotes Clause to Rule with explicit empty relations and removes Clause-only edges | 拿掉 `constrains` 的最後一個目標時整個欄位拿掉，Rule 回到一般的 Rule；ID 和被示範的關係不變，反向索引不再列它的 `constrains` | 改寫 | D336、E | `tests/spec-tool-regression.test.ts`；細節在 `tests/semantic-batch.test.ts` |
| Y5 | requires exact child sets and guards each inbound reference on Feature compound delete | 軟刪除 Feature 不用列出它的 Rule，也不因為被引用而被擋；Rule 的檔案不動、算已刪除；復原 Feature 時，沒有自己帶刪除標記的 Rule 跟著回來 | 改寫 | D58、D110、D321 | `tests/spec-tool-regression.test.ts`；細節在 `tests/semantic-batch.test.ts`、`tests/derived-index.test.ts` |
| Y6 | atomically compound-deletes a Contract and all Clauses, removing outgoing effective edges | 一批裡軟刪除政策 Feature 和它的 Rule；讀取預設不再列出，它們的 `constrains` 不再產生 error；內容留著，可以復原 | 改寫 | D58、D257、D67 | `tests/spec-tool-regression.test.ts`；細節在 `tests/derived-index.test.ts` |
| Y7 | rejects stale revision for conversion and compound deletion without touching source files | 一批裡任一個資源的 revision 過期或沒帶，整批拒絕、檔案不變 | 改寫 | R、D67、D134 | `tests/spec-tool-regression.test.ts`；細節在 `tests/semantic-batch.test.ts` |
| Y8 | exposes conversion and compound-delete resource commands through JSON-stdin CLI | 沒有 CLI | 不搬 | C | — |

### persistence-gate.unit.test.ts

| # | 測試案例 | specdesk 的行為 | 處理 | 依據 | 落點 |
| --- | --- | --- | --- | --- | --- |
| P1 | reports malformed envelopes and every required Feature field/Rule schema boundary | Feature、Rule 的必填欄位和型別在寫入時檢查；繞過服務改壞的檔案，讀取時附診斷，`validate` 報 error。沒有 YAML 的外層格式 | 改寫 | F、D250、22 §3 | `tests/spec-tool-regression.test.ts`；細節在 `tests/semantic-nodes.test.ts`、`tests/derived-index.test.ts` |
| P2 | reports Story motivates cardinality, UUID, uniqueness, order and human text problems | 文字欄位必填、`motivates` 至少一個、要是 UUIDv7、不能重複：寫入時拒絕。順序不是錯誤：寫入時排序，兩種寫法存成同樣的內容 | 改寫 | D250、20 §2 | `tests/spec-tool-regression.test.ts`；細節在 `tests/semantic-nodes.test.ts` |
| P3 | reports Contract/Clause canonical field order, optional override and validity boundaries | 欄位順序不是錯誤：不管呼叫端怎麼排，存成同一種正規化的 JSON；`constrains` 的邊界（不能空、不能重複、要是 ID 的陣列）保留 | 改寫 | 20 §2、D336 | `tests/spec-tool-regression.test.ts`；細節在 `tests/semantic-nodes.test.ts` |
| P4 | diagnoses invalid Gherkin metadata, step phases, separators and unsupported language | 不解析 Gherkin，沒有要診斷的 `.feature` 檔；步驟順序結構上不可能出錯（D331）。匯出時語言是參數，不支援的語言代碼得到 `gherkin.unsupported_language`（`tests/semantic-gherkin-http.test.ts`、`tests/derived-paths.test.ts` 已有） | 不搬 | D59（沒有 Gherkin 來源檔可以診斷）、D331 | — |
| P5 | rejects invalid workspace manifest, root layout, nested entries and cross-kind relationships | 三種關係各自只接受自己的目標種類，五種節點逐一試過；manifest 和目錄結構由第 0 階段和 W5 處理 | 改寫 | D250、D336、D153 | `tests/spec-tool-regression.test.ts`；細節在 `tests/semantic-nodes.test.ts` |

### encoding.unit.test.ts

| # | 測試案例 | specdesk 的行為 | 處理 | 依據 | 落點 |
| --- | --- | --- | --- | --- | --- |
| N1 | rejects noncanonical manifest bytes even if YAML parses to the same meaning | 沒有 YAML 的 manifest；儲存引擎自己寫出正規化的 JSON（第 0 階段） | 不搬 | F、D153（manifest 的格式和檢查不沿用） | — |
| N2 | rejects invalid UTF-8 in every semantic source root before any mutation can corrupt its bytes | 不是合法 UTF-8 的檔案：`validate` 報 `validation.unreadable_resource`，直接讀它被拒絕；寫別的資源不會動到它的位元組 | 改寫 | D110、20 §2 | `tests/spec-tool-regression.test.ts`；細節在 `tests/derived-index.test.ts` |
| N3 | preserves valid UTF-8 body bytes on an unrelated semantic rewrite | title、statement、`notes` 的非 ASCII 文字（含組合字元、emoji）讀回來完全一樣；檔案是 UTF-8，不轉成跳脫序列 | 改寫 | F、D69、20 §2 | `tests/spec-tool-regression.test.ts` |

### journal、locking、locking-gate、staging-fault

| # | 測試案例 | specdesk 的行為 | 處理 | 依據 | 落點 |
| --- | --- | --- | --- | --- | --- |
| J1 | reverts modified and newly created files when post-write validation fails | 一批裡後面的內容檢查失敗時，前面要修改和新建的檔案都沒有變（新建的不留）。測的是整批全有或全無，不是寫到一半的復原 | 改寫 | L、D67 | `tests/spec-tool-regression.test.ts`；細節在 `tests/semantic-batch.test.ts`（崩潰後依交易日誌復原） |
| J2 | reverts a semantic deletion when a subsequent mutation step throws | 一批裡刪除之後的操作被拒絕，刪除也不算（整批全有或全無，不是寫到一半的復原） | 改寫 | L、D67 | `tests/spec-tool-regression.test.ts`；細節在 `tests/semantic-batch.test.ts` |
| O1 | blocks semantic readers during a partially published multi-file write | 鎖和跨檔寫入由儲存引擎負責（第 0 階段的鎖和交易日誌，`tests/persistence-*.test.ts`）；沒有 repo 根目錄的鎖檔和 reader／writer token | 不搬 | L（D153：根目錄鎖檔、staging、不保證 crash-atomic 的寫入不沿用） | — |
| O2 | does not let writers publish until previously admitted readers finish | 鎖和跨檔寫入由儲存引擎負責（第 0 階段的鎖和交易日誌，`tests/persistence-*.test.ts`）；沒有 repo 根目錄的鎖檔和 reader／writer token | 不搬 | L（D153：根目錄鎖檔、staging、不保證 crash-atomic 的寫入不沿用） | — |
| O3 | allows concurrent readers and removes their temporary token directory | 鎖和跨檔寫入由儲存引擎負責（第 0 階段的鎖和交易日誌，`tests/persistence-*.test.ts`）；沒有 repo 根目錄的鎖檔和 reader／writer token | 不搬 | L（D153：根目錄鎖檔、staging、不保證 crash-atomic 的寫入不沿用） | — |
| O4 | allows a diagnostic read against a missing repository root without creating an unexpected directory | spec-tool 的讀取會先建鎖用的目錄，這個案例確認根目錄不存在時不會建；specdesk 的讀取不建 repo 根目錄的鎖檔，專案由平台登記，沒有「對一個不存在的根目錄讀」這個情境 | 不搬 | L（D153：根目錄鎖檔、staging、不保證 crash-atomic 的寫入不沿用） | — |
| O5 | rejects a stale writer token for both readers and writers without deleting it | 鎖和跨檔寫入由儲存引擎負責（第 0 階段的鎖和交易日誌，`tests/persistence-*.test.ts`）；沒有 repo 根目錄的鎖檔和 reader／writer token | 不搬 | L（D153：根目錄鎖檔、staging、不保證 crash-atomic 的寫入不沿用） | — |
| O6 | refuses to write while an abandoned reader token remains and releases its own writer lock | 鎖和跨檔寫入由儲存引擎負責（第 0 階段的鎖和交易日誌，`tests/persistence-*.test.ts`）；沒有 repo 根目錄的鎖檔和 reader／writer token | 不搬 | L（D153：根目錄鎖檔、staging、不保證 crash-atomic 的寫入不沿用） | — |
| O7 | always releases reader and writer tokens after exceptions | 鎖和跨檔寫入由儲存引擎負責（第 0 階段的鎖和交易日誌，`tests/persistence-*.test.ts`）；沒有 repo 根目錄的鎖檔和 reader／writer token | 不搬 | L（D153：根目錄鎖檔、staging、不保證 crash-atomic 的寫入不沿用） | — |
| O8 | a departing reader never deletes the active second reader token directory | 鎖和跨檔寫入由儲存引擎負責（第 0 階段的鎖和交易日誌，`tests/persistence-*.test.ts`）；沒有 repo 根目錄的鎖檔和 reader／writer token | 不搬 | L（D153：根目錄鎖檔、staging、不保證 crash-atomic 的寫入不沿用） | — |
| O9 | removes a partial temporary staging file when writing its content throws before rename | 沒有 staging 檔和 token 檔 | 不搬 | L（D153：根目錄鎖檔、staging、不保證 crash-atomic 的寫入不沿用） | — |
| O10 | releases a partial reader registration token after token-file writing fails | 沒有 staging 檔和 token 檔 | 不搬 | L（D153：根目錄鎖檔、staging、不保證 crash-atomic 的寫入不沿用） | — |
| O11 | cleans the empty reader directory when token creation fails before a file exists | 沒有 staging 檔和 token 檔 | 不搬 | L（D153：根目錄鎖檔、staging、不保證 crash-atomic 的寫入不沿用） | — |

### cli.unit.test.ts、cli-gate.unit.test.ts

| # | 測試案例 | specdesk 的行為 | 處理 | 依據 | 落點 |
| --- | --- | --- | --- | --- | --- |
| L1 | supports exact JSON init and Feature/Story lifecycle using the same SpecClient semantics | 沒有 spec-tool 的 CLI；同樣的語意由 C1、C3 測 | 不搬 | C（D9、D54：對外介面只有 MCP 和 HTTP API） | — |
| L2 | returns structured JSON error on stderr with binary failure status | 錯誤是 MCP 工具和 HTTP API 的回應（錯誤碼加診斷） | 不搬 | C（D9、D54：對外介面只有 MCP 和 HTTP API） | — |
| L3 | rejects invalid state through normal graph reads, but exposes validation diagnostics | 同 C6（方向相反） | 不搬 | C（D9、D54：對外介面只有 MCP 和 HTTP API） | — |
| L4 | resolves --root ahead of Git toplevel and requires either a root or Git repository | 沒有本機 root：專案在伺服器上 | 不搬 | C（D9、D54：對外介面只有 MCP 和 HTTP API） | — |
| L5 | offers human output only via --format human and rejects superseded CLI namespaces | 沒有 CLI | 不搬 | C（D9、D54：對外介面只有 MCP 和 HTTP API） | — |
| L6 | handles help, option validation, malformed JSON, unknown commands and human output | 沒有 CLI | 不搬 | C（D9、D54：對外介面只有 MCP 和 HTTP API） | — |
| L7 | dispatches all remaining CRUD/reorder/reparent and graph variants | 同樣的操作由這張表其他列測 | 不搬 | C（D9、D54：對外介面只有 MCP 和 HTTP API） | — |

## G1、G2 的子案例

spec-tool 的 G1、G2 各是一個測試裡跑一串子案例。下面照 spec-tool 的名稱逐一對照；括號裡是 specdesk 的結果。

**G1（28 個）**

- 請求形狀，由 MCP 工具的輸入 schema 拒絕（`malformed_payload`）：`request not object`、`request array`、`unexpected change field`、`invalid changes object`、`unsupported relation type`、`invalid relation target type`。
- 內容，寫入時拒絕（`semantic.invalid_node`）：`extra feature field`（`semantic.unknown_field`）、`blank feature title`（`semantic.required`）、`non-string summary`（`semantic.invalid_value`）、`invalid story motives`、`invalid Clause override UUID`、`malformed demonstrates array`、`null for Scenario demonstrates`（`semantic.invalid_value` 或 `semantic.invalid_id`）、`invalid Gherkin title line separator`（`semantic.invalid_value`）、`invalid Gherkin empty steps`、`invalid Gherkin missing Then`（`when`、`then` 至少各一步，`semantic.required`）、`invalid Gherkin step object`（`semantic.unknown_field` 或 `semantic.invalid_value`）。
- ID：`invalid update ID`（`semantic.invalid_batch`，診斷是 `semantic.invalid_id`）。
- revision：`missing required revision`（`semantic.revision_conflict`，診斷是 `semantic.expected_revision_required`）；`uppercase revision`、`short revision`（specdesk 不檢查 revision 的寫法，不相符的值就是 `semantic.revision_conflict`）。
- 結構上不可能（D331）：`invalid Gherkin phase`、`invalid Gherkin phase order`、`invalid Gherkin after Then`。步驟沒有關鍵字欄位，寫成舊的 `steps` 會是不認得的欄位。
- 沒有對應的操作（E：反向索引不是 client 的查詢參數）：`invalid graph ID`、`invalid graph kind`、`invalid graph edge type`、`invalid graph outgoing ID`。

**G2（47 個）**

- 種類不對、重複、空的關係，寫入時拒絕：`empty motives`、`duplicate motives`、`wrong motives kind`、`empty demonstrates`、`duplicate demonstrates`、`wrong demonstrates kind`、`wrong relation source kind`（`semantic.invalid_relation`）；Contract、Clause 的版本對應 Rule 的 `constrains`：`empty Contract constraints`、`duplicate Contract constraints`、`wrong Contract kind`、`null Contract constrains`、`wrong Clause scope kind`、`duplicate Clause override`、`empty Clause constraints`、`wrong Clause constrains kind`、`duplicate Clause scope`。
- 關係的目標不存在，寫入成功、`validate` 報 error（D110）：`missing motives target`、`missing Contract target`、`missing demonstrates target`、`missing Clause scope target`、`missing Clause scope`。
- Rule 的歸屬：`wrong Rule owner kind`、`wrong Clause owner kind`、`invalid reparent Rule`、`invalid reparent Clause`。`parent` 是結構性引用：搬移的目標要是存在的 Feature；直接寫進內容的 `parent` 不存在或不是 Feature 時寫入成功、`validate` 報 error（11 §2〔推得：D110、D321〕）。
- 操作的對象不存在（`semantic.node_not_found`）：`missing relation source`、`missing feature update`、`missing feature delete`、`missing Contract delete`、`missing Clause delete`、`missing Story delete`、`missing rule update`、`missing scenario update`、`missing Contract update`、`missing Clause update`、`missing Rule reorder owner`、`missing Clause reorder owner`。
- `referenced_unit`，改成刪除成功、引用方警告（D58、D110）：`referenced Feature`、`referenced Rule`、`Contract with Clause children`。
- 沒有對應的操作：列出子節點的刪除（`invalid Feature compound child IDs`、`invalid Contract compound child IDs`、`incomplete Feature child set`、`incomplete Contract child set`；軟刪除 Feature 不用列 Rule，見 Y5）；`graph.*` 的查詢（`missing graph get`、`missing graph incoming`、`wrong Graph relation source`；用 ID 讀不存在的節點得到「沒有」，不是錯誤）。

## spec-tool 錯誤碼的對應

| spec-tool | specdesk | 測試 |
| --- | --- | --- |
| `invalid_request` | 請求形狀：MCP 工具的輸入 schema（`malformed_payload`）。內容：`semantic.invalid_node`，診斷是 `semantic.required`、`semantic.unknown_field`、`semantic.invalid_value`、`semantic.invalid_id`。批次本身：`semantic.invalid_batch` | G1、C4、P1、P2 |
| `relation_invalid` | 寫入時拒絕（D250）：`semantic.duplicate_relation`、`semantic.required`（空的關係）。目標種類不對、`constrains` 指向自己或自己的上層是 B 級（D472）：照樣寫入，`validate` 報 `validation.target_kind`、`semantic.constrains_self`、`semantic.constrains_own_parent`，error、擋 merge | G2、C4、P5、Y2 |
| `not_found`（關係的目標） | 不擋寫入（D110）；`validate` 的 `validation.target_missing`，來源沒刪時是 error、擋 merge | W4、G2、Y2 |
| `not_found`（操作的對象） | `semantic.node_not_found`；已軟刪除的是 `semantic.resource_deleted` | G2（`node_not_found`）；`resource_deleted` 在 `tests/semantic-batch.test.ts` |
| `referenced_unit` | 沒有對應：刪除不因為被引用而被擋；引用方得到 `validation.target_deleted` 的警告 | G2、S3、K5、Y5 |
| `revision_conflict` | `semantic.revision_conflict`，以資源為單位；沒帶的是 `semantic.expected_revision_required` | C1、C5、Y7 |
| `validation_failed` | 不擋其他資源的讀寫：讀到壞掉的資源附診斷或回 `semantic.unreadable_resource`；`validate` 列出 `validation.unreadable_resource`、`validation.off_layout_file`、`validation.duplicate_id`、`validation.target_kind` 和內容的 `semantic.*` | C6、W5、W7、K6、P1、N2 |

## 功能清單

結束條件 1 的第二點（[第 1 階段計畫](../docs/plan/phase-1.md#結束條件)）要求功能清單逐項有測試：

| 功能 | 測試 |
| --- | --- |
| 節點種類：Story、Feature、Rule、Scenario | C1、C3、U1、S1（`tests/spec-tool-regression.test.ts`）；`tests/semantic-nodes.test.ts` |
| 名詞 | P5 建立一個名詞當錯的目標；名詞本身在 `tests/semantic-nouns.test.ts`（spec-tool 沒有名詞） |
| Lifecycle | `tests/lifecycles.test.ts`、`tests/lifecycle-elements.test.ts`（spec-tool 沒有 Lifecycle；它的 `lifecycle.unit.test.ts` 是另一回事，見 Y 系列） |
| 三種關係和允許的目標種類 | P5（三種關係 × 五種節點）、G2、K1；`tests/semantic-nodes.test.ts` |
| 工具配發的 UUIDv7 | W3；`tests/semantic-batch.test.ts`（代號換成配發的 ID） |
| 步驟順序由三段的結構保證（D331） | S5、G1；`tests/semantic-nodes.test.ts` |
| 結構驗證 | W1、W4、W5、W7、K6、P1、N2；`tests/derived-index.test.ts` |
| spec-tool 錯誤碼的對應診斷 | 上一節 |
| Gherkin 匯出的 tag（`@spec:id:`、`@spec:demonstrates:`） | S2；`tests/semantic-gherkin.test.ts`（寫法和 spec-tool 相同、能被 `@cucumber/gherkin` 解析） |
| 例子表的 `@spec:examples:` | `tests/examples.test.ts`（spec-tool 沒有例子表） |

## 統計

| 處理 | 案例數 |
| --- | --- |
| 保留 | 7 |
| 改寫 | 39 |
| 不搬 | 27 |

第一版（2026-12-03）是保留 15、改寫 32、不搬 26。差別來自 D336（Contract、Clause 和互轉的案例從「保留」變成「改寫」，K2 變成「不搬」）、D321（Rule 的案例）和 D331（步驟順序）；另外第一版一個案例標好幾種處理時照第一個算，這一版每個案例只標一種。

## 已決定的問題

寫第一版時找到的 3 個 RFC 沒寫清楚的地方，2026-12-03 都已經定下來，寫進 11 §2 和 `decisions.md`：

1. **只改 `notes` 或只改順序**（W3、U2、K4）：不讓引用方受影響，不進 Impact；檔案改了，變更集照分類需要核准（D254）。D321 之後只改順序只會動到被搬的那條 Rule 的 `rank`。
2. **Unicode 行分隔字元**（G1、S7）：「一行」不含任何換行字元，包括 U+2028、U+2029，和 spec-tool 相同（11 §2〔推得：D165〕）；Feature 的 title 也只能一行（D253）。
3. **Rule 轉成 Clause 後，指向它的 Clause `constrains`**（Y3）：D336 之後這個問題不存在了，Rule 指向 Rule 的 `constrains` 是合法的，沒有東西會變成種類不對。

這一版改寫時沒有找到新的、要 owner 決定的 RFC 缺口。
