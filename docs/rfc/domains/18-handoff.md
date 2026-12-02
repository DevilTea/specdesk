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
0. **起點**〔共識：D156〕：範圍是語意節點時直接從它開始。範圍是 View、Flow、Partition 或 API operation 時，先反查一步，找到它連到的 Rule、Clause、Feature（View、Flow 用 `realizes`；API operation 用 `governedBy` 和 `invokes` 的另一端），再從這些節點照下面的規則展開。
1. Feature → 它的 Rule、示範它的 Scenario、約束它的 Contract 和 Clause；另外用 `motivates` 反查，加上動機 Story 的摘要（actor、goal、value）〔共識：D156〕。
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
- **版本一致性**：讀取時比對 `pinned` 的 revision，不一致就標為過期。uiux 的 Handoff schema 已經有 `gitCommit` 欄位，但從來沒有填過；新工具一律填上。
- **G2**（D84）：檢查項目見 [01 生命週期](../01-lifecycle.md) §3。Implementation Context 一律可以產生，結果放在 `readiness`；有阻擋項目時，拒絕執行正式交付的動作（例如 `prepare_work_items`）。

### 2.1 Lifecycle、決策表和衍生路徑〔共識：D250〕

- **pin 的單位**〔共識：D247〕：`pinned.resources` 除了檔案的 revision，另外記每個內嵌節點（Rule、Clause）的 digest；版本一致性以節點為單位判斷。
- **展開**：展開規則第 1 步之後，從範圍內的節點沿第 1 階段新增的結構性引用（[21](../cross-cutting/21-relations.md) §2）再走一步，不遞迴：
  - 範圍內的 Rule、Clause 有錨點，或決策表的條件引用 Lifecycle 時，加上那個 Lifecycle（整份，不切片）。Clause 和 Rule 一樣。
  - 範圍內的 Scenario 帶 `eventPath` 時，加上那個 Lifecycle。
  - Rule、Clause 文字裡 `{{ref:…}}` 的目標只列出參照（ref、title、uri），不展開它的內容，也不從它再往下展開；Developer Agent 需要時透過 `uri` 讀取。
  - 範圍也可以直接是一個 Lifecycle，這時從錨定在它上面的 Rule、Clause 開始，照第 1 步展開到它們的 Feature、Contract。
- **輸出**：`ImplementationContext` 新增一個欄位：

  ```text
  lifecycles[]: {
    ref, digest,                  # digest 是 model（merifold Config）的 canonical JSON 雜湊，列進 pinned；只改外殼的說明不會變（11 §7.2）
    enabled,                      # 可用事件表：每個可達狀態可以發生哪些事件、會到哪裡
    anchors: { [event|state]: ruleRef[] },   # 每個轉換、狀態錨定的 Rule 和種類
    derivedPaths[],               # 模型衍生的測試路徑，覆蓋方式同 11 §7.5
    assertions,                   # verifyAssertions 的結果
    diagnostics[]                 # 11 §7.4 整合層檢查的結果
  }
  ```

  決策表是 Rule、Clause 的內容，跟著 `items[]` 交付，附上檢查器的結果。
- **衍生路徑和手寫 Scenario 的分工**：衍生路徑涵蓋順序和可達性；帶資料的例子仍然是手寫 Scenario，帶 `eventPath` 的會標明它對應的路徑。Developer Agent 用衍生路徑寫狀態轉換的測試，用手寫 Scenario 寫資料條件的測試。
- **`readiness` 的核心檢查項目增加**（01 §3 的 G2 表已經補上 D241、D242 的部分）：
  - 錨點、決策表條件、`eventPath` 的目標不存在或已軟刪除：照 D110 列為阻擋，和其他引用相同〔推得：D110、D241〕。
  - 範圍內的 Lifecycle 有 `define()` 的 warning、條件事件沒有 condition Rule（D232）、assertion FAIL、整合層 lint 的診斷、「檢查沒有完成」，或決策表有缺口、矛盾，或「狀態 × 操作」表有沒答案的格子：列進 `advisory`，不阻擋〔共識：D241〕。
  - 「經過檢查」是另外的標示，不影響測試依據覆蓋（[11](11-semantic-spec.md) §6）。
  - 測試依據覆蓋承認衍生路徑：錨定在轉換上的 permission、invariant Rule 可以由衍生路徑示範，顯示成「衍生」；錨定在狀態上的 invariant Rule，在那個狀態出現在衍生路徑上時也算（D248）；condition、data Rule 仍然要有 Scenario 或測試案例；預設不阻擋〔共識：D242〕。

## 3. 問題紀錄

1. ~~**Widget 能力描述**：要不要由 Design System 提供 catalog sidecar~~：由 Design System 套件的 widget catalog 提供（D34，見 [13 Design System](13-design-system.md)）。
2. ~~**i18n 在交接裡的形式**~~：列出範圍內的 key 和各 Locale 的原始值；需要整包字典時另外透過 MCP 或 API 取得（D53、D55，見 [15 i18n](15-i18n.md)）。
3. ~~交接要不要保留 bundle 檔~~：不保留檔案形式；API 可以一次輸出完整的 Implementation Context，MCP 維持分頁加上 `uri`（D78）。
