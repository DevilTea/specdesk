# 2026-12-08 Rule 和 Clause 要不要合併：小型對照（F-B6）

- 狀態：**研究紀錄**。owner 在 2026-12-08 依這份對照決定合併（D336），以 decisions.md 和 RFC 為準。D322 要求基礎重構期間用小型對照提早取得證據，由 owner 決定 Rule 和 Clause 要不要合併成一種節點。這份紀錄不改任何既有決定；設計的建議和問題寫在 [F-00 設計文件](../../rfc/research/f00-foundation.md) §7、§11。
- 比較的兩個模型：
  - **S（分開）**：D321 照現狀。Feature 裡是 Rule，Contract 裡是 Clause；兩者都存在 `semantic/rules/<id>.json`，種類由 `parent` 決定；只有 Clause 能帶 `constrains`，Clause 沒寫時沿用 Contract 的範圍。
  - **M（合併）**：只有 Feature 和 Rule。Rule 可以帶 `constrains`（Feature 或 Rule），意思是「除了所屬的 Feature，這條 Rule 也約束這些地方」。原本的 Contract 換成介面或共用政策的 Feature，沒有預設範圍。
- 方法照 D268 的精神，但規模小、只有一個作者，不是盲測。證據分成兩部分：既有的大量資料（uiux 的 dogfood 規格和它的 Git 歷史），和這次手寫的一小批條目。

## 重跑

在 repo 根目錄：

```bash
# 1. uiux dogfood 的統計和歷史（讀 Git 物件 1e82b6db，需要 yaml 套件；pnpm install 之後就有）
node docs/research/2026-12-08-rule-clause-comparison/uiux-dogfood.mjs > docs/research/2026-12-08-rule-clause-comparison/out/uiux-dogfood.json
# 2. 兩個模型的比較（不需要安裝套件）
node docs/research/2026-12-08-rule-clause-comparison/compare.mjs > docs/research/2026-12-08-rule-clause-comparison/out/compare.txt
```

`uiux-dogfood.mjs` 預設從 `node_modules/.pnpm/yaml@2.9.1/` 載入 yaml（和 2026-12-02 spike-rules 的 `extract-uiux.mjs` 相同），可以用環境變數 `SPECDESK_YAML` 指定別的路徑。兩支程式的輸出都是決定性的，這次的結果在 `out/`。

## 檔案

| 檔案 | 內容 |
| --- | --- |
| [uiux-dogfood.mjs](uiux-dogfood.mjs) | uiux 1e82b6db 的 `.spec/`（spec-tool 格式，S 模型）：每個 Contract 的 Clause 數、Clause 實際約束幾個 Feature、Clause 自己寫範圍的比例、Scenario 示範的對象；first-parent 歷史上 Rule 和 Clause 的互轉、換 ID 重建、搬移 |
| [models/separate.json](models/separate.json) | 同一批條目用 S 寫一次（F-00 的檔案格式）：訂單付款 spike 的 7 條 Rule，和 specdesk 自己 RFC 裡的 13 條義務 |
| [models/merged.json](models/merged.json) | 同一批條目用 M 寫一次，ID 和 statement 逐字相同 |
| [units.json](units.json) | 13 條 specdesk 義務的出處（D 編號）、範圍隨決定演變的時間軸、分類爭議的判斷和理由 |
| [compare.mjs](compare.mjs) | 比較兩個模型：節點和欄位、實際約束的範圍、交接展開、照時間軸重放的寫入操作和互轉、分類爭議 |
| [out/uiux-dogfood.json](out/uiux-dogfood.json)、[out/compare.txt](out/compare.txt) | 這次的輸出 |

## 結果

### uiux 的 dogfood 規格（S 模型的實際使用，`out/uiux-dogfood.json`）

- 規模：54 個 Feature、882 條 Rule；11 個 Contract、430 條 Clause；253 個 Scenario。
- **Clause 幾乎都自己寫範圍**：430 條裡 386 條（90%）有自己的 `constrains`。Contract 的預設範圍實際上很少用，Contract 主要是分組的容器。
- **很多 Clause 只約束一個 Feature**：199 條（46%）。其中 39 條在兩個「共用政策」的 Contract（Access control 27 條、Mutation and revision semantics 12 條），照 D260 的第 (b) 種用法（同時適用於多個 Feature 的義務）應該寫成 Rule；其餘 160 條在外部介面的 Contract（Workspace persisted format、Preview cross-iframe protocol、Adapter interface、Handoff bundle 等），照 D260 的第 (a) 種用法說得通。
- **互轉從來沒有發生**：first-parent 上 182 個改到 `.spec` 的 commit，新增 1,031 條 Rule、477 條 Clause，刪掉 149 條 Rule、47 條 Clause；保留 ID 的互轉 0 次，同一個 commit 刪掉一種、新增文字相近（詞集合 Jaccard ≥ 0.6）的另一種也是 0 次；換 Feature 或換 Contract 的搬移也是 0 次。
- 兩種節點互相引用：18 條 Rule 的文字提到某個 Contract，34 條 Rule 寫了 Clause 的 UUID，13 條 Clause 寫了 Rule 的 UUID。Scenario 的 `demonstrates` 裡 334 個指向 Rule、190 個指向 Clause：Clause 和 Rule 一樣需要驗證依據。

### 手寫的對照（`out/compare.txt`）

- 訂單付款 spike 在兩個模型裡逐字相同：一個 Feature、7 條 Rule，沒有跨 Feature 的義務。合併不增加這種規格的成本。
- specdesk 的 13 條義務：
  - **S 表達不了 2 條的範圍**：專案狀態的權限表（D236、D294）和 Agent token 的限制（D85、D123）都是某個 Feature 自己的規則，同時約束其他 Feature。寫成 Rule 時約束不到別的 Feature，所以「核准和 merge」的交接展開少了這兩條；寫成 Clause 又要另開 Contract，離開它自然所屬的 Feature。M 用 Rule 的 `constrains` 直接表達。
  - **範圍隨決定擴大時，S 要互轉**：引用驗證（D110 → D250 擴到 Lifecycle 的引用）和衝突時的 revision（D230 → D251 擴到 Asset 的 HTTP 寫入），一開始只屬於一個 Feature，之後才變成跨 Feature；S 要把 Rule 互轉成 Clause（照 21 §5 算修改，示範它的 Scenario 收到影響），M 只加 `constrains`。照時間軸重放：S 29 個寫入操作、互轉 2 次；M 26 個、互轉 0 次。
  - **S 的繼承範圍會讓範圍的改變不被看到**：Clause 靠 Contract 的預設範圍時，擴大範圍改的是 Contract，Clause 的檔案沒變，示範 Clause 的 Scenario 照節點粒度的 Impact（D247、D321）不會收到影響（1 次）。M 的範圍寫在 Rule 上，改範圍就是改這條 Rule。
  - **分類爭議**：S 有 4 條的種類（Rule 或 Clause）照 D260 兩種讀法都說得通（MCP 的變更集 ID、Gherkin 的 tag 這種外部介面，和上面兩條「自己的規則又約束別人」）。M 沒有種類的選擇，但「放在哪個 Feature」的爭議一樣是 4 條；差別是 M 選錯時只改 `parent`（同種類的搬移，F-00 建議不算修改），S 選錯要互轉（算修改）。
  - 欄位：S 的 `uiNotNeeded` 只在 Rule、`constrains` 只在 Clause；M 沒有只屬於一種節點的欄位。
  - 覆蓋（D264）的單位、Gherkin 匯出的內容兩者相同；M 的匯出範圍都是 Feature。

## 判讀和限制

- 兩份證據一致的地方：S 的兩種節點在使用上差別很小（Clause 幾乎都自己寫範圍、和 Rule 一樣要驗證依據），差別集中在「能不能帶 `constrains`」和「放在哪種容器」；這兩點造成 S 表達不了的範圍、互轉和繼承範圍的盲點。
- **互轉的成本在 uiux 裡沒有出現**：uiux 的作者從來沒有互轉。這可能是因為 spec-tool 的互轉不方便（作者寧可刪掉重寫，但重寫也沒有發生），也可能是因為範圍很少改變；所以「S 要互轉」的成本只在手寫的時間軸裡看得到，是推論，不是量到的頻率。
- 分類爭議只有一個作者判斷，標準寫在 `units.json`，沒有第二個人的盲測；條目也是從 decisions.md 挑出跨 Feature 或外部介面的例子，比例不代表整份規格。
- M 失去的東西：Contract 這個型別本身（「這是外部契約」的標示）和預設範圍。uiux 的資料顯示預設範圍很少用；型別的標示 D260 之後沒有任何機制依賴它（「獨立治理」已經拿掉），在 M 裡由 Feature 的 title 和撰寫方法表達。
- 會推翻「合併」的證據：dogfood 時常常需要一組義務共用預設範圍；或審查、交接、權限需要依「外部契約」這個型別做不同的處理；或 D334 的 Partition 分配無法表達「介面的 Rule 不需要 UI」（S 裡 Clause 沒有 `uiNotNeeded`，等於隱含不需要 UI）。
