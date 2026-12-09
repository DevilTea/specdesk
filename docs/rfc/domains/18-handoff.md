# 18 實作交接

[← 索引](../README.md)

## 1. 定位〔共識：交接文件 §7〕

- Developer Agent 能依 Feature、Scenario 或指定範圍，取得精確、完整、版本一致的規格上下文，不必自己搜尋整個 repo、猜測資源之間的關係。
- 基礎沿用 uiux 現有的 Handoff。

## 2. Implementation Context〔共識：D153、D156〕

**輸入**：

- 來源：一個長期分支或 tag，由呼叫端指定，沒有預設值（D84）。指定變更集時產生的是預覽，標明「未核准」。
- 範圍：Feature、Rule、Scenario；或 View、Flow、Partition、API operation。

**展開規則**：
0. **起點**〔共識：D156〕：範圍是語意節點時直接從它開始。範圍是 View、Flow、Partition 或 API operation 時，先反查一步，找到它連到的 Rule、~~Clause、~~Feature（View、Flow 用 `realizes`；API operation 用 `governedBy` 和 `invokes` 的另一端），再從這些節點照下面的規則展開。
1. Feature → 它的 Rule、示範它的 Scenario、~~約束它的 Contract 和 Clause~~ `constrains` 指向它或它的 Rule 的 Rule（D336）；另外用 `motivates` 反查，加上動機 Story 的摘要（actor、goal、value）〔共識：D156〕。
   - ~~用 `constrains` 加進來的 Rule 要不要照樣展開它自己的錨點和引用、它所屬的 Feature 是不是只列出參照，由交接的設計（W-03h、P1-16）定案〔待討論〕；F-00 設計提案的建議是展開那條 Rule，所屬的 Feature 只列參照、不展開它的其他 Rule。~~ 2026-12-09：用 `constrains` 加進來的 Rule 和範圍內的其他 Rule 一樣，沿錨點和結構性引用展開；它所屬的 Feature 不在第 1 步的範圍裡，只列參照，不展開那個 Feature 的其他 Rule〔推得：D336〕。
2. → 透過 `realizes`、`illustrates` 找到的**正式** View、Variant、Flow；View 包含 `purpose`、`behaviors` 和導覽，不包含 `notes`（D104）。
3. → 從 IR 計算出的 Widget 類型、i18n key、Asset。
4. → `invokes` 和 `governedBy` 的 API operation。

**範圍外的 UI**〔共識：D156〕：範圍是 View、Flow 或 Partition 時，UI 只展開範圍內的 View 和 Flow；範圍外、也實現同一條 Rule 的 View 只列出參照，不展開內容。只做前台時不會拉進後台的畫面，但仍然看得到這條規則在別處也有畫面。

**輸出**：

```text
ImplementationContext
├── contextId, scope
├── pinned: { gitCommit, resources[{ref, revision, digest}], designSystems[] }   # 範圍可能跨多個 Partition（D51、D52）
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
- 可以用 Partition 當作範圍，例如只產生前台的 Implementation Context（D51）；widget 資訊來自那個 Partition 的 Design System。
- **版本一致性**：讀取時比對 `pinned` 的 revision，不一致就標為過期。
  - 〔共識：D281〕2026-12-04 起，「過期」以 `pinned` 鎖定的 digest 判斷，不看檔案 revision：只改 `derivedFrom`、`notes` 或順序都不會讓交接過期（D254、D271、D275）。revision 只用來快速判斷「有沒有可能變了」，再用 digest 確認。uiux 的 Handoff schema 已經有 `gitCommit` 欄位，但從來沒有填過；新工具一律填上。
- **G2**（D84）：檢查項目見 [01 生命週期](../01-lifecycle.md) §3。Implementation Context 一律可以產生，結果放在 `readiness`；有阻擋項目時，拒絕執行正式交付的動作（例如 `prepare_work_items`）。

### 2.1 Lifecycle、決策表和衍生路徑〔共識：D250〕

- ~~**pin 的單位**〔共識：D247〕：`pinned.resources` 除了檔案的 revision，另外記每個內嵌節點（Rule、Clause）的 digest；~~ 2026-12-07 由 D321 修訂：每個 Rule、Clause 是自己的資源，`pinned.resources` 每個節點一筆〔共識：D321〕。版本一致性以節點為單位判斷，是否過期以 digest 為準（§2「版本一致性」）〔共識：D281〕。
  - Rule 的 digest 不含 `notes`、`derivedFrom`、`rank` 和 `parent`，所以重排和搬到另一個 Feature 都不讓這條 Rule 過期；Rule 搬進或搬出範圍內的 Feature，要比對展開的節點清單才看得出來，交接的設計要處理這一點〔推得：D281、D254、D321〕。
    - 2026-12-09：`pinned` 另外記展開後的節點清單，讀取時節點清單不同也標成過期〔推得：D254、D281、D321〕。
  - 例子列以列為單位：`pinned.resources` 每一列一筆 digest，只有改到的列讓交接過期；Scenario 本身的 digest 不含 `examples.rows`〔共識：D357〕。
- **展開**：展開規則第 1 步之後，從範圍內的節點沿第 1 階段新增的結構性引用（[21](../cross-cutting/21-relations.md) §2）再走一步，不遞迴；W-03 的定義例外，沿依賴遞移展開（2026-12-09，D362，見下面）：
  - 範圍內的 Rule~~、Clause~~ 有錨點，或決策表的條件引用 Lifecycle 時，加上那個 Lifecycle（整份，不切片）。~~Clause 和 Rule 一樣。~~
  - 範圍內的 Scenario 帶 `eventPath` 時，加上那個 Lifecycle。
    - 例子表的狀態欄（[11](11-semantic-spec.md) §2，D354）引用的 Lifecycle 照同樣的理由加進來：結構性引用指向 Lifecycle〔推得：D250、D354〕。
  - 2026-12-09 由 D362 修訂：W-03 的定義（名詞、公式、Predicate、決策表）沿依賴遞移展開，見下面「結構化內文的交接內容」；Lifecycle 和 statement 引用的展開照這一條〔共識：D362〕。
    - 範圍內 Scenario 步驟裡的名詞引用片段算範圍內的節點引用名詞，照 D362 展開那個名詞：D362 只把 statement 的引用留在「只列參照」，步驟不是 statement。名詞 `definition` 裡的文字引用不是值的依賴（不在 21 §5 的依賴圖裡），照 statement 的規則只列參照〔推得：D330、D362〕。
  - Rule~~、Clause~~ 文字裡 ~~`{{ref:…}}`~~ 引用片段（D324）的目標只列出參照（ref、title、uri），不展開它的內容，也不從它再往下展開；Developer Agent 需要時透過 `uri` 讀取。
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

  - **證據層級**〔推得：D264、D265、D306、D312、D368〕：每一項證據帶 `kind`（D264 的種類）、`level`（`structure`、`examples`、`sampled`、`proved`）、`claim`、`assumptions`。決策表通過檢查器的層級是 `proved`（方塊代數在格點上精確）；invariant 錨點連到 Predicate 時是 `examples`，錨點寫了 `assume` 而且抽樣沒有反例時是 `sampled`（[11](11-semantic-spec.md) §6，D368）。公式本身沒有依據的種類，證明和抽樣的結果只是層級的顯示。
  - **假設說明**加上三條〔推得：D263、D265、D312、D355〕：決策表的欄各自獨立取值，不推論公式之間的關聯（可能多報缺口，不會漏報）；「抽樣通過」不是證明；例子的值在整條事件序列上視為不變。
  - 「結構化內容是權威」的說明擴大到公式、Predicate、決策表和例子表〔推得：D261、D312〕。
- **假設說明**〔共識：D263〕：每一項 Lifecycle 分析結果都附上固定的假設說明：條件事件是環境的自由選擇；不含資料；不算次數，也沒有時間。
  - 決策表的條件引用兩份不同的 Lifecycle 時，假設說明另外寫明：兩份 Lifecycle 的可達狀態直接相乘，不推論兩者的關聯（可能多報，不會漏報）〔共識：D282〕。
- **證據的欄位**〔共識：D265〕：交接的每一項證據都帶種類（kind）、主張（claim）和假設（assumptions）；標示寫出實際檢查了什麼，不寫籠統的「經過檢查」（[11](11-semantic-spec.md) §6）。
- **結構化內容是權威**〔共識：D261〕：交接寫明這條規則：Rule~~、Clause~~ 有決策表或受 Lifecycle 約束時，結構化內容是權威，statement 是摘要；兩者不一致是 review finding（[11](11-semantic-spec.md) §2）。
- **衍生路徑和手寫 Scenario 的分工**：衍生路徑涵蓋順序和可達性；帶資料的例子仍然是手寫 Scenario，帶 `eventPath` 的會標明它對應的路徑。Developer Agent 用衍生路徑寫狀態轉換的測試，用手寫 Scenario 寫資料條件的測試。
- **`readiness` 的核心檢查項目增加**（01 §3 的 G2 表已經補上 D241、D242、D264、D265 的部分）：
  - 錨點、決策表條件、`eventPath` 的目標不存在或已軟刪除：照 D110 列為阻擋，和其他引用相同〔推得：D110、D241〕。
  - ~~範圍內的 Lifecycle 有 `define()` 的 warning、條件事件沒有 condition Rule（D232）、assertion FAIL、整合層 lint 的診斷、「檢查沒有完成」，或決策表有缺口、矛盾，或「狀態 × 操作」表有沒答案的格子：列進 `advisory`，不阻擋（D241）~~：2026-12-03 依 D265 改成下一條。
  - 範圍內 Lifecycle 和決策表的診斷分成 [11](11-semantic-spec.md) §7.4 的四種（各診斷的歸屬見 D276），每一項標明種類〔共識：D265〕：已知矛盾（例如 unique 下的矛盾、必要 assertion 的 FAIL）列進 `blocking`，人已經用 Decision 豁免、而且節點內容沒有改變的除外（Lifecycle 的矛盾看 `model` 的 digest，D278；牽涉多個節點的矛盾看每個牽涉節點的 digest，D329）；未完成和檢查沒有完成列進 `advisory`〔共識：D241、D265〕。
  - 檢查標示寫出實際檢查了什麼，本身不影響測試依據覆蓋（[11](11-semantic-spec.md) §6）〔共識：D265〕。
  - ~~測試依據覆蓋承認衍生路徑：錨定在轉換上的 permission、invariant Rule 可以由衍生路徑示範，顯示成「衍生」（D242、D248）~~：2026-12-03 依 D264 改成下一條。
  - 測試依據覆蓋：每條 Rule~~、Clause~~ 至少有一個被接受的驗證依據，回報依據的種類（Scenario、測試案例、通過檢查器的決策表、invariant 錨點、人在 review 接受的其他依據，見 [11](11-semantic-spec.md) §6）；permission Rule 的事件可達只顯示「事件可達」，不算覆蓋；預設不阻擋〔共識：D264〕。

## 3. 問題紀錄

1. ~~**Widget 能力描述**：要不要由 Design System 提供 catalog sidecar~~：由 Design System 套件的 widget catalog 提供（D34，見 [13 Design System](13-design-system.md)）。
2. ~~**i18n 在交接裡的形式**~~：列出範圍內的 key 和各 Locale 的原始值；需要整包字典時另外透過 MCP 或 API 取得（D53、D55，見 [15 i18n](15-i18n.md)）。
3. ~~交接要不要保留 bundle 檔~~：不保留檔案形式；API 可以一次輸出完整的 Implementation Context，MCP 維持分頁加上 `uri`（D78）。
