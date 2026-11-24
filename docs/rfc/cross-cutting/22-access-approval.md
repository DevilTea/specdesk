# 22 職責、權限與核准

[← 索引](../README.md)

## 1. 已確認〔共識：見各條〕

- **Agent 是人的工具**〔共識：D18〕：specdesk 本身不執行任何 AI Agent。每個 Agent 都是某個人擁有、由那個人指揮的 MCP client。
- **平台和專案**〔共識：D117〕：帳號屬於平台，成員關係和職責屬於專案。平台層見 [29 平台、帳號與登入](29-platform-accounts.md)。本章講專案內的權限和核准。
- ~~**四個固定角色**〔#491 P2〕：`viewer`、`reviewer`、`editor`、`owner`~~：2026-11-20 改成可以自訂、可以同時擁有多個的職責（D122，見 §1.1）。
- **編輯權分工**〔共識：2026-11-18〕：第一版和 uiux 一樣，人只透過留言給回饋；規格的撰寫只由 Agent 透過 MCP 進行。widget 程式碼例外：原本由 Agent 直接修改 `.uiux/kit/` 的原始碼，2026-11-19 改成在 specdesk 之外產製 Design System 套件、以單檔上傳（D30，見 [13 Design System](../domains/13-design-system.md)）；上傳可以由人在 Workbench 進行，也可以由 Agent 透過 MCP 進行。
- **配置不受 D9 限制**〔共識：D56〕：Workspace 設定、模組、Partition 和指派屬於專案配置，不是規格內容。有「Workspace 配置：撰寫」權限的成員可以在 Workbench 完成，Agent 也可以透過 MCP 修改，都要經過核准和 merge（見 [20](20-storage-identity.md) §6）。
- ~~**第一個 owner**〔D29〕：由 CLI 建立~~：改成第一位平台管理員由 CLI 建立；專案的建立者預設得到「專案管理」和「專案設定」職責，專案的 G0 由有「專案管理」的成員執行（D117、D131，見 [29](29-platform-accounts.md) §2、§6）。
- **人核准 canonical 內容**〔共識：交接文件〕：Agent 可以分析、提案、協助修改，但不能擅自提升規格的權威性。
- **核准由 specdesk 處理**〔共識：D22〕：內容在 Workbench 審查，變更集由 specdesk merge 進目標分支（見 [23 Git](23-git-team-server.md)），不經過 GitHub／GitLab 的 PR／MR。2026-11-20 起核准和 merge 分成兩個動作（D124，見 §2.1）。
- **核准自己的變更**〔共識：D23〕：做成 Workspace 設定。預設允許，團隊可以改成「核准人必須不是作者」。2026-11-20 起套用在每一次核准上（D124）。
  - 〔共識：D85〕token 寫的內容算擁有者寫的，所以指揮 Agent 撰寫的人也算作者。

### 1.1 權限和職責〔共識：D122〕

- **權限是「分類 × 動作」**。每個內容分類都有固定的 ID〔共識：D130〕，會出現在 trailer、核准規則和權限 key 裡，屬於持久的識別名稱：

  | 分類 | ID |
  | --- | --- |
  | 主題 | `topic` |
  | 語意規格 | `semantic` |
  | 草圖 | `sketch` |
  | 正式 UI（View、Variant、Flow、證據） | `ui` |
  | Design System | `design-system` |
  | 字典 | `dictionary` |
  | API 契約 | `api` |
  | 測試案例 | `test` |
  | 範例資料 | `fixture` |
  | Workspace 配置（模組、Partition、Workspace 設定，包括分支政策） | `config` |

  Asset 不另外設分類：有任何一個內容分類撰寫權限就能上傳和替換（D154，見 [20](20-storage-identity.md) §8）。

  每個內容分類都有三個動作，權限 key 寫成 `<分類 ID>.<動作>`，例如 `api.write`、`api.approve`、`api.finalize`：

  | 動作 | 意思 | 能給 Agent token |
  | --- | --- | --- |
  | 撰寫（`write`） | 透過 MCP 寫入這一類資源；Design System 包括上傳套件 | 能 |
  | 核准（`approve`） | 核准改到這一類資源的變更集（§2.1） | 不能 |
  | 定案（`finalize`） | resolve、dismiss 錨定在這一類資源上的留言串，接受 `ready`，記錄 Decision | 不能 |

- **流程類權限**：merge 變更集、分支合併、建立 release tag，都不能給 Agent token；正式交付（`prepare_work_items`）可以。
- **流程類和專案管理的權限 key**〔共識：D169〕：屬於持久的識別名稱，和內容分類的 key 一起使用：

  | 權限 | key |
  | --- | --- |
  | merge 變更集 | `changeset.merge` |
  | 分支合併 | `branch.merge` |
  | 建立 release tag | `release.tag` |
  | 正式交付 | `handoff.deliver` |
  | 專案管理 | `project.admin` |
- **專案管理**：管理成員和職責、repo 連線和認證（專案的 G0）、專案設定、封存專案。不能給 Agent token，而且**不包含任何內容權限**，需要的話另外點亮其他職責。
- **所有成員的基本能力**：讀取專案的全部內容；留言（開留言串、回覆）；resolve 自己開的留言串（D125，見 [27](27-review.md) §2）。
- **職責是一組權限**：每個專案自訂，成員可以同時擁有多個職責，實際權限是聯集。職責可以附上一段撰寫指引，透過 MCP 交給這個人的 Agent，讓 Agent 撰寫前就知道自己的邊界；指引只是軟約束，硬限制是權限本身。
- **平台提供的範本**，只是起點，各專案可以修改：

  | 範本 | 點亮的權限 |
  | --- | --- |
  | PM | 主題、語意規格：撰寫、核准、定案；正式交付 |
  | UX | 草圖、正式 UI、字典：撰寫、核准、定案；Design System：撰寫、核准、定案；語意規格：撰寫 |
  | 前端 | 正式 UI、字典：核准、定案；API 契約：撰寫、核准、定案；範例資料：撰寫 |
  | 後端 | API 契約、範例資料：撰寫、核准、定案；語意規格：撰寫 |
  | QA | 測試案例、範例資料：撰寫、核准、定案；語意規格：撰寫 |
  | Release 負責人 | merge 變更集、分支合併、建立 release tag、正式交付 |
  | 專案設定 | Workspace 配置：撰寫、核准、定案；merge 變更集（建立專案時預設給建立者，D131） |
  | 專案管理 | 專案管理 |

  前端和後端都有 API 契約的撰寫權限：誰先提案 API 都很常見，由另一方核准或留言裁決。

  正式交付、`config.finalize`、`design-system.finalize` 都至少在一個範本裡（D168），預設設定下一定有人能正式交付，D149 也不會因為沒有人有定案權限而擋住 merge。

  UX、後端和 QA 有語意規格的撰寫權限（D139、D146）：關聯存在來源資源上（D95），UX 要寫跨 View 的 UI 層級 Rule（D103），後端要在 Rule、Clause 上寫 `governedBy`，QA 要補 Scenario（D140）；語意規格的核准仍然只在 PM 範本。
- **每個專案至少要有一位成員擁有「專案管理」**；最後一位不能被移除或拿掉這個職責。
- **存放位置**：職責的定義和成員的指派都存在平台資料庫，不進 Git。職責是存取控制，寫入當下就要判斷；放在 Workspace 設定的話，每個分支可能各有一份，判斷時用哪一份說不清楚。修改只限「專案管理」，記進 audit log。
- **範圍限制第一版不做**：職責不能再限定目標分支或 Partition，列入 [backlog](../backlog.md)。目標分支的保護由 §2.1 的核准規則和 merge 方向（D83）處理；不同團隊各自開專案就能分開。
- 這等於回到 uiux 原本「權限 key 加 preset」的方向（`src/application/access/keys.ts`），再加上分類和多職責。

### 1.2 token〔共識：D85、D123〕

- 名冊上只有人。uiux 把 Agent 當成獨立成員（`kind: agent`）的做法不沿用。第一版不做服務帳號。
- **一個 token 只屬於一個專案**（D123）：在專案的設定頁建立，只能用在那個專案的 MCP 和 API。外洩時只影響那個專案；同時處理多個專案的 script 要拿多個 token。
- 每位成員可以在每個專案建立多個 token，例如「筆電上的 Claude Code」「CI」，各自命名、可以個別撤銷，不必經過專案管理者。
- **權限上限是本人在這個專案目前的職責**，建立時可以再縮小。權限在每次請求時重新計算：職責被拿掉時 token 跟著失去；被移出專案或帳號被停用時 token 一併失效，移除前 Workbench 列出受影響的 token。
- **兩種類型**，建立時決定，之後不能改。這樣 Agent token 不會因為一次誤操作就被提升權限；需要的話，另外建立個人 token：

  | | Agent token | 個人 token |
  | --- | --- | --- |
  | 用途 | 交給自己的 Agent（MCP client） | 自己的 script、CI、自動化，或使用者自行決定的用途 |
  | 權限上限 | 從本人的職責裡選，**強制扣掉**不能授予 Agent token 的權限 | 本人的全部權限，可以包含不能授予 Agent token 的權限 |
  | 建立時 | 不出現那些權限的選項 | 勾選那些權限時，Workbench 明確警告風險（比照 D27 匯入私鑰的警告） |
  | 歸屬 | 「某人的 Agent（token 名稱）」 | 「某人本人，透過 token 名稱」 |
  | D23 判斷作者 | 算擁有者寫的 | 算擁有者寫的 |

- **不能授予 Agent token 的權限**：各分類的核准和定案、merge 變更集、分支合併、建立 release tag、專案管理。能使用這些權限的是人類登入 session，以及帶有這些權限的個人 token。
- **責任**：使用者把個人 token 交給 Agent 使用，specdesk 擋不住，也不嘗試擋，由使用者自行承擔。
- **政策**：平台設定（[29](29-platform-accounts.md) §4）和 Workspace 設定都可以禁止個人 token 帶不能授予 Agent token 的權限，任何一邊禁止就生效，預設允許；Workspace 設定以專案預設分支上的版本為準（D166，見 [23](23-git-team-server.md) §2）。關掉之後，既有 token 上的這些權限立即失效。
- **代價**：CI 這類自動化也掛在某個人底下，那個人離開時要重新建立。第一版不做 token 移交。

## 2. 核准的位置〔共識：D135〕

- 不另外新增「規格狀態」欄位：spec-tool 刻意排除了 lifecycle，在新工具裡另外加狀態也會造成重複。
- **規格的「已核准」就是已經 merge 進長期分支**。長期分支不只一個時（例如 `main` 和 `2.0`），「已核准」以分支為單位（D83）。
- **分支合併**〔共識：D83〕：長期分支 → 長期分支的 merge（例如 release 時把 `2.0` merge 進 `main`）由有「分支合併」權限的人執行。分支合併沒有作者，所以 D23 不適用；也不套用 §2.1 的核准規則。
- 不能授予 Agent token 的動作（§1.2）由人在 Workbench 執行，或用帶有對應權限的個人 token 透過 API 執行。**MCP 不提供這些工具**：MCP 是給 Agent 的介面，Agent 的工具清單裡不出現核准和 merge。這只能減少誤用，持有個人 token 的 Agent 仍然可以直接呼叫 API。
- 用個人 token 執行核准或 merge 時，trailer 標明 `via personal-token`（§4.1），查紀錄時分得出是本人在 Workbench 按的，還是 script 執行的。
- **唯一的例外**〔共識：D74〕：服務產生、只新增 Review 歸檔檔案的變更集，由服務定期自動 merge，不套用核准規則（見 [27 審查](27-review.md) §4）。

### 2.1 核准規則〔共識：D124〕

- **核准和 merge 分成兩個動作**（修訂 D22 的「核准並 merge」）：多位成員各自核准自己負責的部分；核准規則都滿足後，由有「merge 變更集」權限的人執行 merge。
- **規則寫在 Workspace 設定**，屬於團隊政策，修改也要經過核准和 merge，以目標分支上的版本為準（和 D23、D28 相同）。
- **每個分類可以列出多個條件**，全部滿足才算通過：
  - 「N 位有這個分類核准權限的人」；
  - 「有某個職責的 N 位」，例如 API 契約設成「後端 1 位，加上前端 1 位」。
- **預設**：變更集改到的每個分類，各需要 1 位有該分類核准權限的人；N 設成 0 就是不需要核准。
- **主題和草圖預設是 0**〔共識：D143〕：兩者都不是權威內容，想先保留一個想法時不必找人核准；團隊可以調高。merge 仍然需要「merge 變更集」權限，§3 的其他限制照常適用。草圖轉正會改到正式 UI，照正式 UI 的規則核准。
- 規則用職責的內部 ID 引用職責。解析不到職責時（職責被刪除，或資料庫遺失、刪除專案後在同一個 repo 重建），那個條件自動改成「N 位有這個分類核准權限的人」，Workbench 標示規則需要修改；這樣修正規則的變更集也一定能核准，不會卡死〔共識：D173〕。
- D23 套用在每一次核准上：設定成「核准人必須不是作者」時，作者的核准不算數。
- **核准之後變更集又被寫入**，已經給出的核准全部作廢，要重新核准。
- **紀錄**：進行中的核准存在資料庫；merge 時，所有核准人寫進 commit 的 trailer（§4）。

## 3. 合併前的限制〔共識：D127〕

| 檢查 | 變更集 → 長期分支 | 分支合併 | 合併變更集（分支合併的解衝突） | 系統歸檔（D74） |
| --- | --- | --- | --- | --- |
| 執行的人有權限 | merge 變更集 | 分支合併 | merge 變更集 | 服務自己執行 |
| 核准規則（§2.1） | 要 | 不適用，內容在來源分支已經核准 | 只看解衝突時重新撰寫的資源 | 不適用 |
| 核准之後沒有新的寫入 | 要 | — | 要 | — |
| merge 的方向在允許清單內（D28、D83） | 要 | 要 | 要 | 只能是歸檔分支 |
| 已同步到目標分支最新狀態，沒有未解決的衝突 | 要 | 有衝突時改開合併變更集 | 要 | 要 |
| **merge 之後的結果**通過全部驗證：schema、圖完整性、G1（D81）、沒有目標不存在的引用（D110） | 要 | 要 | 要 | 只驗證歸檔檔案的 schema |
| 指向已軟刪除資源的引用（D58、D110） | 只警告 | 只警告 | 只警告 | — |
| 沒有開著的阻擋性留言串（D126，見 [27](27-review.md) §3） | 要 | 不適用 | 要 | 不適用 |
| 每個受影響資源，要嘛這個變更集也改到它，要嘛列在已 resolve 的影響確認串裡；受影響的分類都有成員擁有定案權限（D149、D151，見 [27](27-review.md) §3.1） | 要 | 不適用 | 只看重新撰寫的資源 | 不適用 |
| 只改到 Workspace 資料夾（D70） | 要 | 要 | 要 | 只新增歸檔路徑下的檔案 |
| 變更集不是空的 | 要 | — | — | 沒有內容就跳過 |
| 變更集不是草稿，已標成「可以審查」（D132、D145） | 要 | — | 要 | — |
| 專案狀態正常：G0 已完成、認證沒有失效（D117、D119） | 要 | 要 | 要 | 要 |
| 目標分支的 Workspace 是目前的 schema 版本（D62） | 要，否則先升級 | 兩邊都要 | 要 | 要 |

- 同一個目標分支上的 merge 一律排隊執行。
- 每一項沒通過的檢查都回傳診斷碼；Workbench 用清單顯示還沒達成的項目。

## 4. audit log〔共識：D128〕

分兩層：

- **核准紀錄放在 Git 裡**：merge 產生的 commit 用 trailer 記錄寫入的人、核准的人、執行 merge 的人和變更集 ID，格式見 §4.1。變更集 squash 成一個 commit，trailer 和內容在同一個 commit（D86）。Git 歷史不容易竄改，而且會跟著 repo 走，適合當核准紀錄。
- **操作紀錄放在服務端**：同步、衝突、退回、放棄變更集、核准和核准作廢、成員和職責的變更等不產生 commit 的事件，記在平台資料庫（D72、D120）。

### 4.1 trailer 格式〔共識：D128、D129〕

trailer 是 commit message 最後一段的 `Key: value` 行，會永久留在 Git 歷史裡，所以帶格式版本，key 統一加上 `Specdesk-` 前綴。

變更集 merge 後的 squash commit：

```text
新增訂單退款流程

（變更集的說明，可以省略）

Specdesk-Format: 1
Specdesk-Kind: change-set
Specdesk-Change-Set: 0193a1b2-…
Specdesk-Target: main
Specdesk-Author: 王小明 <account:0192…> via agent-token:0193…
Specdesk-Author: 陳大華 <account:0192…> via agent-token:0193…
Specdesk-Approved-By: 林小美 <account:0192…> for api,ui
Specdesk-Approved-By: 張志強 <account:0192…> for semantic
Specdesk-Merged-By: 林小美 <account:0192…>
```

分支合併：

```text
Merge branch '2.0' into main

Specdesk-Format: 1
Specdesk-Kind: branch-merge
Specdesk-Source: 2.0
Specdesk-Target: main
Specdesk-Merged-By: 林小美 <account:0192…>
```

- **`Specdesk-Kind`**：
  - `change-set`、`branch-merge`；
  - `merge-change-set`：另外帶 `Change-Set` 和 `Approved-By`；
  - `archive`：系統歸檔（D74），沒有人的欄位；
  - `change-set-backup`：變更集的遠端備份（D87），帶 `Change-Set`、`Target`、`Created-By`。
- **身分**（D129）：寫成「顯示名稱 `<account:內部 ID>`」。透過 token 時加上 `via agent-token:ID` 或 `via personal-token:ID`；在 Workbench 登入操作時不加（D85）。
  - 寫顯示名稱，查 Git 歷史時看得懂，離開平台也看得懂。代價是名稱會永久留在歷史裡，和 D75 一樣無法抹除。
  - 不寫 email；不寫 token 名稱，因為名稱可以改，也可能透露用途。
- **`Approved-By … for`**：這次核准算進哪些分類（分類 ID 見 §1.1），查核准規則時對得起來。
- **`Author`**：所有寫入過這個變更集的人；同一個人透過同一種管道只列一次。D23 判斷作者時，token 寫的內容算擁有者寫的。
- 留言的人不寫進 trailer，已經記在 Review 的歸檔裡。
- **commit 標題**是變更集的標題：開變更集時必填，merge 前可以修改；說明可以省略。
- **Git 的 author 和 committer** 維持各專案在 G0 設定的 bot 身分（D27）。trailer 只由 specdesk 寫入；名稱裡的換行和 `<`、`>` 會被清掉。

## 5. 不使用 Proposal〔共識：D63〕

原本的草案用 Proposal 承載「想法 → 語意規格」和「草圖 → 正式 UI」的轉換，由人在 Workbench 套用。現在拿掉，理由：

- 核准已經由 merge 表達（D22），套用 Proposal 會是第二道核准；
- 依 D18，套用 Proposal 的通常就是指揮那個 Agent 的同一個人，等於自己核准自己；
- 跨資源的原子寫入，儲存引擎的交易日誌本來就做得到。

轉換改由 Agent 在變更集裡進行，草圖轉正是一個原子操作（見 [12 線框草圖](../domains/12-wireframes.md) §3）。

## 6. 問題紀錄

1. ~~**Agent credential 綁定擁有者**~~：名冊上只有人，token 權限最多等於擁有者（D85，見 §1）。
2. ~~合併前限制的完整清單和 trailer 的格式~~：見 §3、§4.1（D127、D128、D129）。
