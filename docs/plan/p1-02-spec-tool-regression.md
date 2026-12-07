# P1-02 spec-tool 回歸基準：逐案對照表

[← 第 1 階段計畫](phase-1.md)

- 狀態：對照表（P1-02 可以先寫的部分）；寫表時找到的問題已經決定（見最後一節）。測試還沒搬：寫入和讀取要經過 P1-03 的批次寫入工具和讀取工具，等 P1-03 合併之後再照這張表改寫。
- 來源：deviltea-labs `packages/spec-tool` c153b6b 的 `src/v1/*.unit.test.ts`，15 個檔案、73 個測試案例（取得方式見[第 1 階段計畫的起點](phase-1.md#起點)）。
- 依據：D113（spec-tool 的測試當回歸基準）、D153（不沿用的機制，11 §3）、D165（沿用的模型和結構驗證，11 §2）。
- 2026-12-07 的修訂：結束條件 1 改成「涵蓋 spec-tool 的使用情境」，不要求和 spec-tool 的行為一致，RFC 和 spec-tool 衝突時以 RFC 為準（D335）；「保留」的案例不是必須維持的行為。Rule、Clause 改成各自一個檔案（D321）、Lifecycle 改存 specdesk 自己的格式（D323）等基礎重構完成後，這張表照新格式改寫（例如 U2、U3、K4、G3、Y1–Y7），排在第 1 階段恢復之後的 P1-02（[第 1 階段計畫](phase-1.md#第-1-階段剩下的項目)）。
- 2026-12-08 的修訂：Rule 和 Clause 合併成一種節點，Contract 拿掉（D336）；Scenario 的步驟改成三段（11 §2〔推得：D331〕）。下面提到 Contract、Clause、互轉和步驟順序的案例在改寫時改成「改寫」或「不搬」，表格本身等 P1-02 恢復時一起改。

## 怎麼讀這張表

- **處理**：
  - **保留**：行為和 spec-tool 相同，改成打 specdesk 的介面（主要是 P1-03 的 MCP 批次寫入和讀取工具），斷言的錯誤碼換成 specdesk 的。
  - **改寫**：要測的事情還在，但 RFC 改了行為；照「specdesk 的行為」那一欄寫新的斷言，不照 spec-tool 的結果。
  - **不搬**：機制在 specdesk 不存在，這個案例沒有對應的行為。
- **落點**：改寫後的測試放在哪個工作項目。P1-01 已經有的行為標「P1-01（已有）」，搬的時候確認 `tests/semantic-nodes.test.ts` 已經涵蓋，缺的才補。
- spec-tool 的錯誤碼對照：`invalid_request`、`relation_invalid` → 寫入時拒絕（11 §2、D250，`semantic.*` 的診斷）；`not_found` 指關係目標時 → 只產生診斷（D110）；`not_found` 指操作的對象時 → 資源不存在；`referenced_unit` → 沒有對應（D110：刪除不因為有人引用而被擋）；`revision_conflict` → 單一資源的 revision CAS（D134）；`validation_failed` → 讀取附診斷、`validate`（D110、P1-04）。

## 共同的差異

這些差異影響很多案例，表格裡只寫代號：

| 代號 | spec-tool | specdesk | 依據 |
| --- | --- | --- | --- |
| R | 整個 workspace 一個 revision；每次寫入都帶 `expectedRevision` | 每個資源各自的 revision CAS；同一批寫入在一個交易裡 | D134、D153 |
| F | Markdown + YAML frontmatter、`.feature` 檔；Markdown 內文是備註 | pretty-printed JSON，一個節點一個檔案；備註是 `notes` 欄位；Gherkin 只是匯出格式 | D59、D69、20 §2 |
| D | 被引用的節點不能刪；`not_found` 的目標拒絕寫入 | 軟刪除（資源 D58、內嵌節點 D252）；目標不存在或已軟刪除只產生診斷，merge 時擋不存在的目標 | D58、D110、D252、P1-04 |
| L | repo 根目錄的鎖檔、reader／writer token、staging 檔、不保證 crash-atomic 的跨檔寫入 | 儲存引擎的鎖和交易日誌（第 0 階段） | D153 |
| C | 自己的 CLI（resource-first、JSON stdin）和 TypeScript client | MCP 和 HTTP API 是唯一的對外介面；寫入只透過 MCP | D9、D54、D55、24 §1 |
| E | 讀取時把關係算成 edge（`graph.incoming`、`outgoing`、`changedEdges`） | 關係和結構性引用的反向索引（可重建） | D72、D95、P1-04 |

## 逐案對照

### workspace.unit.test.ts

| # | 測試案例 | specdesk 的行為 | 處理 | 依據 | 落點 |
| --- | --- | --- | --- | --- | --- |
| W1 | initializes only the exact manifest and validates an empty semantic graph | Workspace 由變更集初始化（第 0 階段）；空的語意內容 `validate` 沒有診斷 | 改寫：只留「空的語意內容通過 validate」 | 20 §6、F | P1-04 |
| W2 | refuses to replace an existing workspace even if empty | 已經有 Workspace 時拒絕初始化（`workspace.already_initialized`，第 0 階段已有測試） | 不搬 | 20 §6 | — |
| W3 | uses globally canonical UUIDv7 and excludes Markdown notes from semantic revision | ID 是小寫 UUIDv7（P1-01 已有）。revision 是檔案位元組的雜湊，改 `notes` 會改 revision；只改 `notes` 不讓引用方受影響，但檔案改了，變更集照分類需要核准 | 改寫 | D57、D69、D134、D254、R | P1-01（已有）、P1-14 |
| W4 | materializes Story motivates edges only to existing Features | `motivates` 指向不存在的 Feature 時寫入成功、產生診斷；反向索引只列存在的目標 | 改寫 | D110、E | P1-04 |
| W5 | rejects unknown layout entries, invalid frontmatter, bad IDs and symbolic links | 檔名不是 UUIDv7 的檔案不算資源；符號連結和讀不懂的檔案由儲存引擎處理；frontmatter 不存在 | 改寫：只留「讀不懂的語意檔案讓讀取附診斷、validate 標出」 | F、20 §2、D110 | P1-04 |
| W6 | rejects non-string frontmatter keys rather than silently ignoring unknown fields | 不認得的欄位寫入時拒絕（`semantic.unknown_field`）；JSON 沒有非字串的 key | 改寫 | F、D250 | P1-01（已有） |
| W7 | rejects duplicate semantic IDs across kinds | 內嵌節點的 ID 和其他資源重複時寫入拒絕（P1-01 已有）；兩個檔案同一個 ID 由 validate 標出 | 保留 | 20 §7、D134 | P1-01（已有）、P1-04 |

### client.unit.test.ts

| # | 測試案例 | specdesk 的行為 | 處理 | 依據 | 落點 |
| --- | --- | --- | --- | --- | --- |
| C1 | creates, reads, updates, no-ops and deletes Features with optimistic concurrency | 建立、讀取、修改、軟刪除 Feature；舊的 revision 回 `revision_conflict`；內容沒變的修改不產生 commit、revision 不變 | 改寫：revision 換成單一資源，刪除換成軟刪除 | R、D | P1-03 |
| C2 | preserves the entire unrelated Markdown body on semantic updates | 沒有 Markdown 內文；修改語意欄位不動 `notes` | 改寫：只測 `notes` 保留 | F、D69 | P1-03 |
| C3 | enforces Story relations and exposes graph queries, edge deltas and outgoing cleanup | `motivates` 的種類和數量檢查保留；edge 的查詢和差異換成反向索引 | 改寫 | D250、E | P1-03、P1-04 |
| C4 | rejects duplicate or empty relations, wrong target kind and invalid request keys | 重複、空的關係、種類不對、不認得的欄位都在寫入時拒絕 | 保留 | 11 §2、D250 | P1-01（已有）、P1-03 |
| C5 | serializes simultaneous local mutations with the same expected revision | 兩個寫入帶同一個 revision 改同一個資源：一個成功、一個 `revision_conflict` | 保留 | D134、R | P1-03 |
| C6 | blocks semantic reads and writes for invalid persistence while allowing validation | 一個檔案壞掉不擋其他資源的讀寫；讀到壞掉的資源附診斷，validate 標出；Gherkin 匯出略過讀不懂的檔案、列在回應的 `diagnostics`（P1-06 已有） | 改寫：方向相反（spec-tool 整個 workspace 停擺） | D110、R | P1-04、P1-06（已有） |

### client-gate.unit.test.ts

| # | 測試案例 | specdesk 的行為 | 處理 | 依據 | 落點 |
| --- | --- | --- | --- | --- | --- |
| G1 | rejects malformed request shapes, semantic text, UUIDs and revisions before mutation（28 個子案例） | 請求形狀、空白文字、不是 UUIDv7 的 ID、步驟順序、Scenario 的 title 和步驟只能一行：寫入時拒絕，什麼都沒寫。revision 格式和 `graph.*` 參數的子案例改成 MCP 工具的參數驗證。「一行」不含任何換行字元，包括 U+2028、U+2029（P1-06 補上，Feature、Contract 的 title 也只能一行，D253） | 保留（子案例逐一對照） | 11 §2、D250、D253、C | P1-01（已有）、P1-03 |
| G2 | rejects wrong semantic relation kinds, duplicate targets, missing nodes and invalid ownership（47 個子案例） | 種類不對、重複、空的關係：寫入時拒絕（保留）。目標不存在（`missing … target`）：寫入成功、產生診斷（改寫）。操作的對象不存在（`missing feature update` 等）：資源不存在（保留）。`referenced_unit`（刪除被引用的 Feature、Rule，有 Clause 的 Contract）：刪除成功、引用方產生「已軟刪除」的警告（改寫）。`deleteWithChildren` 的子節點清單：沒有對應的操作（不搬） | 保留＋改寫＋不搬 | D110、D250、D | P1-01（已有）、P1-03、P1-04 |
| G3 | returns empty change sets for idempotent updates, relations, reorder and same-owner reparent | 內容沒變的寫入不產生 commit、revision 不變（`written: false`）；同一個 Feature 裡搬移 Rule 不算修改 | 改寫：「沒有修改」以檔案位元組判斷，重新排序 Rule 會改變位元組 | R、20 §2 | P1-03 |

### rule.unit.test.ts

| # | 測試案例 | specdesk 的行為 | 處理 | 依據 | 落點 |
| --- | --- | --- | --- | --- | --- |
| U1 | creates, reads, updates and deletes globally addressable Rule nodes | Rule 的 ID 由工具配發、可以用 ID 讀到；刪除是軟刪除，可以用同一個 ID 復原 | 改寫：刪除換成軟刪除 | D134、D252 | P1-01（已有）、P1-03 |
| U2 | reorders with complete sets without semantic revision changes | 重新排序要列出全部的 Rule（保留）；Feature 檔案的 revision 會改變（改寫）；只改順序不讓引用方受影響，變更集照分類需要核准 | 改寫 | R、D134、D254 | P1-03、P1-14 |
| U3 | reparents a stable Rule to another Feature tail and preserves both bodies | 把 Rule 搬到另一個 Feature，ID 不變，放在最後；兩個檔案在同一個交易裡改 | 保留 | 11 §2、D67 | P1-03 |
| U4 | rejects duplicate Rule IDs across Features and invalid embedded schemas | 另一個 Feature 已經有同一個 Rule ID 時寫入拒絕；內嵌節點的格式錯誤拒絕 | 保留 | 20 §7、D250 | P1-01（已有） |
| U5 | rolls back both original files when post-publish verification fails | 批次寫入任一步失敗，整批都沒有寫入；崩潰後依交易日誌復原 | 改寫：機制換成交易日誌，只測結果 | L、D67 | P1-03 |
| U6 | exposes Rule operations through JSON-stdin CLI | 沒有 CLI；同樣的操作在 MCP 批次寫入工具 | 不搬 | C | — |

### contract.unit.test.ts

| # | 測試案例 | specdesk 的行為 | 處理 | 依據 | 落點 |
| --- | --- | --- | --- | --- | --- |
| K1 | persists standalone Contract with canonical fields and validates Feature-only 1..N scope | Contract 的欄位、`constrains` 只能指向 Feature、至少一個 | 保留（檔案格式換成 JSON） | 11 §2、F | P1-01（已有） |
| K2 | materializes Clause inherited effective edges, and changes them with Contract scope | 沒寫 `constrains` 的 Clause 沿用 Contract 的範圍；改 Contract 的範圍時，反向索引裡 Clause 的有效範圍跟著改 | 改寫：edge 換成反向索引 | 11 §2、E | P1-04 |
| K3 | treats optional Clause override as a full nonempty replacement and null as inheritance | Clause 的 `constrains` 有寫就完整取代 Contract 的範圍、不能是空的；不寫就是沿用（JSON 裡省略欄位，不用 `null`） | 改寫：`null` 換成省略 | 11 §2 | P1-01（已有）、P1-04 |
| K4 | reorders without semantic revision change, reparents with preserved ID and recomputed inherited scope | 同 U2、U3：重新排序會改 revision；搬到另一個 Contract 時 ID 不變，沿用的範圍換成新 Contract 的 | 改寫＋保留 | R、11 §2 | P1-03、P1-04 |
| K5 | blocks ordinary delete for inbound references and attached Clause children | 刪除 Contract 是軟刪除，Clause 留在檔案裡；被引用時刪除照樣成功，引用方產生警告 | 改寫 | D、D58 | P1-03、P1-04 |
| K6 | rejects invalid persisted Clause schema, optional null and duplicate UUIDs across kinds | Clause 格式錯誤、ID 和其他資源重複時寫入拒絕；`constrains: null` 是格式錯誤 | 保留 | 20 §7、D250 | P1-01（已有） |
| K7 | exposes compiled-contract CRUD and Clause operations through JSON-stdin resource CLI | 沒有 CLI | 不搬 | C | — |

### scenario.unit.test.ts

| # | 測試案例 | specdesk 的行為 | 處理 | 依據 | 落點 |
| --- | --- | --- | --- | --- | --- |
| S1 | creates a one-Scenario container and derives normalized Scenario node and demonstrates edges | Scenario 是自己的 JSON 檔；`demonstrates` 進反向索引 | 改寫 | F、E | P1-03、P1-04 |
| S2 | updates Scenario semantic fields while preserving Feature label, comments and normalized And/But | 沒有 `.feature` 容器和註解；步驟只存 `given`、`when`、`then`，And 是匯出時的呈現（P1-06 已有） | 改寫：只留「修改 title、步驟」和匯出的 And | F、D66 | P1-03、P1-06（已有） |
| S3 | enforces demonstrates legality/cardinality and protects referenced Rules and Features | 目標種類和至少一個目標：寫入時拒絕（保留）；被 Scenario 引用的 Rule、Feature 照樣能刪，產生警告（改寫） | 保留＋改寫 | D250、D | P1-01（已有）、P1-04 |
| S4 | supports multiple Scenarios per manually authored container and preserves an unaffected sibling | 一個 Scenario 一個檔案，沒有容器 | 不搬 | F | — |
| S5 | rejects unsupported Gherkin grammar, incorrect metadata and illegal step phases | 不解析 Gherkin（沒有反向匯入）；步驟順序寫入時拒絕（保留）；匯出只產生 spec-tool 的子集，`@cucumber/gherkin` 解析得了（P1-06 已有） | 改寫 | D59、D250 | P1-01（已有）、P1-06（已有） |
| S6 | rejects multiline Gherkin title and step injection without changing persistence | Scenario 的 title 和步驟有換行時寫入拒絕，什麼都沒寫 | 保留 | 11 §2 | P1-01（已有） |
| S7 | rejects Unicode line separators and diagnoses malformed demonstrates without persisting a file | 格式錯誤的 `demonstrates` 寫入拒絕（保留）；U+2028、U+2029 和其他換行字元寫入時拒絕（P1-06 補上） | 保留 | 11 §2〔推得：D165〕 | P1-01（已有） |
| S8 | makes Scenario resource commands available through JSON-stdin CLI | 沒有 CLI | 不搬 | C | — |

### lifecycle.unit.test.ts

spec-tool 的「lifecycle」指 Rule、Clause 互轉和連同子節點刪除，和 specdesk 的 Lifecycle 資源（11 §7）無關。

| # | 測試案例 | specdesk 的行為 | 處理 | 依據 | 落點 |
| --- | --- | --- | --- | --- | --- |
| Y1 | promotes Rule to inherited Clause with stable identity and keeps Scenario demonstrations | Rule 轉成 Clause，ID 不變，Scenario 的 `demonstrates` 不用改 | 保留 | 11 §2、D165 | P1-03 |
| Y2 | requires explicit final constrains on promotion and rejects illegal self-target or wrong owners | 轉換時的 `constrains` 種類和目標檢查：寫入時拒絕；目標不存在只產生診斷 | 保留＋改寫 | D250、D110 | P1-03 |
| Y3 | blocks promotion of a Rule constrained by another Clause without modifying persistence | 有其他 Clause `constrains` 這條 Rule 時轉成 Clause，原本的引用變成種類不對（Clause → Clause）。轉換照常寫入，原本的 `constrains` 照 D110 只產生診斷，不擋這次寫入 | 改寫：方向相反（spec-tool 拒絕轉換） | 11 §2〔推得：D110、D250〕 | P1-03、P1-04 |
| Y4 | demotes Clause to Rule with explicit empty relations and removes Clause-only edges | Clause 轉成 Rule，ID 不變，拿掉 `constrains` | 保留 | 11 §2 | P1-03、P1-04 |
| Y5 | requires exact child sets and guards each inbound reference on Feature compound delete | 軟刪除 Feature 時 Rule 留在檔案裡，不需要列出子節點；被引用照樣刪除，產生警告 | 改寫 | D、D58 | P1-03、P1-04 |
| Y6 | atomically compound-deletes a Contract and all Clauses, removing outgoing effective edges | 軟刪除 Contract；反向索引不再列它的有效範圍 | 改寫 | D58、E | P1-03、P1-04 |
| Y7 | rejects stale revision for conversion and compound deletion without touching source files | 轉換時任一個資源的 revision 不對，整批拒絕、沒有寫入 | 改寫：revision 換成單一資源 | R、D67 | P1-03 |
| Y8 | exposes conversion and compound-delete resource commands through JSON-stdin CLI | 沒有 CLI | 不搬 | C | — |

### persistence-gate.unit.test.ts

| # | 測試案例 | specdesk 的行為 | 處理 | 依據 | 落點 |
| --- | --- | --- | --- | --- | --- |
| P1 | reports malformed envelopes and every required Feature field/Rule schema boundary | Feature、Rule 的必填欄位和格式邊界照 JSON schema 檢查；讀到繞過服務修改的檔案時附診斷 | 改寫：YAML 的案例換成 JSON | F、D250 | P1-01（已有）、P1-04 |
| P2 | reports Story motivates cardinality, UUID, uniqueness, order and human text problems | 數量、UUID、重複、文字：寫入時拒絕；順序沒有意義（寫入時排序） | 改寫 | D250、F | P1-01（已有） |
| P3 | reports Contract/Clause canonical field order, optional override and validity boundaries | 欄位順序由正規化的 JSON 決定，不是錯誤；`constrains` 的邊界保留 | 改寫 | 20 §2 | P1-01（已有） |
| P4 | diagnoses invalid Gherkin metadata, step phases, separators and unsupported language | 不解析 Gherkin；匯出時語言是參數，只接受官方的語言代碼（P1-06 已有） | 不搬（匯出的部分已在 P1-06） | D59、D66、D250 | P1-06（已有） |
| P5 | rejects invalid workspace manifest, root layout, nested entries and cross-kind relationships | manifest 和目錄由第 0 階段處理；跨種類的關係：種類不對寫入時拒絕 | 改寫：只留跨種類的關係 | D153、D250 | P1-01（已有） |

### encoding.unit.test.ts

| # | 測試案例 | specdesk 的行為 | 處理 | 依據 | 落點 |
| --- | --- | --- | --- | --- | --- |
| N1 | rejects noncanonical manifest bytes even if YAML parses to the same meaning | 儲存引擎寫出正規化的 JSON；讀取時是否拒絕非正規化的位元組由第 0 階段決定 | 不搬 | 20 §2、D153 | — |
| N2 | rejects invalid UTF-8 in every semantic source root before any mutation can corrupt its bytes | 讀不懂的檔案（包括不是合法 UTF-8 的 JSON）讓那個資源附診斷、validate 標出 | 改寫 | D110、20 §2 | P1-04 |
| N3 | preserves valid UTF-8 body bytes on an unrelated semantic rewrite | 沒有內文；`notes` 的非 ASCII 文字寫入讀回不變 | 改寫 | F、D69 | P1-03 |

### journal、locking、locking-gate、staging-fault

| # | 測試案例 | specdesk 的行為 | 處理 | 依據 | 落點 |
| --- | --- | --- | --- | --- | --- |
| J1 | reverts modified and newly created files when post-write validation fails | 批次寫入裡內容檢查失敗，整批沒有寫入（新建的檔案也不留） | 改寫：只測結果 | L、D67 | P1-03 |
| J2 | reverts a semantic deletion when a subsequent mutation step throws | 同一批裡刪除之後的操作失敗，刪除也不算 | 改寫：只測結果 | L、D67 | P1-03 |
| O1 | blocks semantic readers during a partially published multi-file write | 儲存引擎的鎖和交易日誌（第 0 階段） | 不搬 | L | — |
| O2 | does not let writers publish until previously admitted readers finish | 同上 | 不搬 | L | — |
| O3 | allows concurrent readers and removes their temporary token directory | 同上 | 不搬 | L | — |
| O4 | allows a diagnostic read against a missing repository root without creating an unexpected directory | 沒有 repo 根目錄的鎖檔 | 不搬 | L | — |
| O5 | rejects a stale writer token for both readers and writers without deleting it | 同上 | 不搬 | L | — |
| O6 | refuses to write while an abandoned reader token remains and releases its own writer lock | 同上 | 不搬 | L | — |
| O7 | always releases reader and writer tokens after exceptions | 同上 | 不搬 | L | — |
| O8 | a departing reader never deletes the active second reader token directory | 同上 | 不搬 | L | — |
| O9 | removes a partial temporary staging file when writing its content throws before rename | 沒有 staging 檔 | 不搬 | L | — |
| O10 | releases a partial reader registration token after token-file writing fails | 同上 | 不搬 | L | — |
| O11 | cleans the empty reader directory when token creation fails before a file exists | 同上 | 不搬 | L | — |

### cli.unit.test.ts、cli-gate.unit.test.ts

| # | 測試案例 | specdesk 的行為 | 處理 | 依據 | 落點 |
| --- | --- | --- | --- | --- | --- |
| L1 | supports exact JSON init and Feature/Story lifecycle using the same SpecClient semantics | 沒有 spec-tool 的 CLI；同樣的語意由 MCP 工具測 | 不搬 | C | — |
| L2 | returns structured JSON error on stderr with binary failure status | MCP 工具的錯誤回應 | 不搬 | C | — |
| L3 | rejects invalid state through normal graph reads, but exposes validation diagnostics | 同 C6 | 不搬（由 C6 涵蓋） | C、D110 | — |
| L4 | resolves --root ahead of Git toplevel and requires either a root or Git repository | 沒有本機 root | 不搬 | C | — |
| L5 | offers human output only via --format human and rejects superseded CLI namespaces | 沒有 CLI | 不搬 | C | — |
| L6 | handles help, option validation, malformed JSON, unknown commands and human output | 沒有 CLI | 不搬 | C | — |
| L7 | dispatches all remaining CRUD/reorder/reparent and graph variants | 同樣的操作由 P1-03 的工具測 | 不搬 | C | — |

## 統計

一個案例標了好幾種處理時（例如「保留＋改寫」），照第一個計算。

| 處理 | 案例數 |
| --- | --- |
| 保留 | 15 |
| 改寫 | 32 |
| 不搬 | 26 |

## 已決定的問題

寫對照表時找到的 3 個 RFC 沒寫清楚的地方，2026-12-03 都已經定下來，寫進 11 §2 和 `decisions.md`：

1. **只改 `notes` 或只改順序**（W3、U2、K4）：不讓引用方受影響，不進 Impact；檔案改了，變更集照分類需要核准（D254）。
2. **Unicode 行分隔字元**（G1、S7）：「一行」不含任何換行字元，包括 U+2028、U+2029，和 spec-tool 相同（11 §2〔推得：D165〕）；Feature、Contract 的 title 也只能一行（D253）。P1-06 已經在寫入檢查裡補上。
3. **Rule 轉成 Clause 後，指向它的 Clause `constrains`**（Y3）：牽涉其他資源，照 D110 只產生診斷，不擋這次寫入（11 §2〔推得：D110、D250〕）。
