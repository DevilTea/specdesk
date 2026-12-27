# 22 職責、權限與核准

[← 索引](../README.md)

## 1. 已確認〔共識：見各條〕

- **Agent 是人的工具**〔共識：D18〕：specdesk 本身不執行任何 AI Agent。每個 Agent 都是某個人擁有、由那個人指揮的 MCP client。
- **平台和專案**〔共識：D117〕：帳號屬於平台，成員關係和職責屬於專案。平台層見 [29 平台、帳號與登入](29-platform-accounts.md)。本章講專案內的權限和核准。
- ~~**四個固定角色**〔#491 P2〕：`viewer`、`reviewer`、`editor`、`owner`~~：2026-11-20 改成可以自訂、可以同時擁有多個的職責（D122，見 §1.1）。
- **編輯權分工**〔共識：2026-11-18〕：第一版和 uiux 一樣，人只透過留言給回饋；規格的撰寫只由 Agent 透過 MCP 進行。widget 程式碼例外：原本由 Agent 直接修改 `.uiux/kit/` 的原始碼，2026-11-19 改成在 specdesk 之外產製 Design System 套件、以單檔上傳（D30，見 [13 Design System](../domains/13-design-system.md)）；上傳可以由人在 Workbench 進行，也可以由 Agent 透過 MCP 進行。Asset 也是例外：人可以在 Workbench 上傳、替換、軟刪除 Asset〔共識：D251〕。
- **D9 的兩個層次**〔共識：D269〕：第一版維持 D9，但分開記錄兩件事：
  1. 所有寫入都經過服務。這是產品的必要條件：ID 配發、交易、寫入時的檢查、暫時代號、衍生索引和變更集都依賴它。
  2. 規格撰寫只用 MCP 是第一版的範圍選擇，不是必要條件。為了匯入和遷移，透過 HTTP（個人 token）開放批次寫入，在 dogfood 之後評估（[24](24-mcp-skills.md) §3）。
  - 降級路徑：平台停擺時，Workspace 的 JSON 仍然在 Git 裡讀得到；在服務以外做的修改，由 merge 的驗證抓出來（[21](21-relations.md) §4）。
- **配置不受 D9 限制**〔共識：D56〕：Workspace 設定、模組~~、Partition 和指派~~（2026-12-19 由 D475 拿掉 Partition）屬於專案配置，不是規格內容。有「Workspace 配置：撰寫」權限的成員可以在 Workbench 完成，Agent 也可以透過 MCP 修改，都要經過核准和 merge（見 [20](20-storage-identity.md) §6）。
- ~~**第一個 owner**〔D29〕：由 CLI 建立~~：改成第一位平台管理員由 CLI 建立，之後再改成平時用伺服器印出的一次性連結在網頁上建立（D433）；專案的建立者預設得到「專案管理」和「專案設定」職責，專案的 G0 由有「專案管理」的成員執行（D117、D131，見 [29](29-platform-accounts.md) §2、§6）。
- **人核准 canonical 內容**〔共識：交接文件〕：Agent 可以分析、提案、協助修改，但不能擅自提升規格的權威性。
- **核准由 specdesk 處理**〔共識：D22〕：內容在 Workbench 審查，變更集由 specdesk merge 進目標分支（見 [23 Git](23-git-team-server.md)），不經過 GitHub／GitLab 的 PR／MR。2026-11-20 起核准和 merge 分成兩個動作（D124，見 §2.1）。
- **核准自己的變更**〔共識：D23〕：做成 Workspace 設定。預設允許，團隊可以改成「核准人必須不是作者」。2026-11-20 起套用在每一次核准上（D124）。
  - 〔共識：D178〕**作者依分類判斷**：在某個分類裡寫過資源的人，才算那個分類的作者。例如兩個人合寫一個變更集，一人寫 Rule、一人寫 View，設定成嚴格時仍然可以互相核准對方寫的分類。
    - 〔共識：D541〕從備份重建變更集時，備份裡有資料庫不知道的寫入，備份列出的寫入者都算作改到的每個分類的作者（[23](23-git-team-server.md) §3 第 7 點）。
    - 〔共識：D543〕資料庫比本機的 Git 舊時，寫入者和分類照內部 commit 寫的補進來，照樣只算寫過的那些分類的作者（§4.1、[23](23-git-team-server.md) §6）。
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
  | Workspace 配置（模組、~~Partition、~~Workspace 設定，包括分支政策；2026-12-19 由 D475 拿掉 Partition，應用屬於哪個分類第 2 階段設計時定〔待討論〕） | `config` |

  Asset 不另外設分類：有任何一個內容分類撰寫權限就能上傳和替換（D154，見 [20](20-storage-identity.md) §8）。

  Lifecycle 屬於語意規格（`semantic`），不新增分類 ID〔共識：D243〕。

  每個內容分類都有三個動作，權限 key 寫成 `<分類 ID>.<動作>`，例如 `api.write`、`api.approve`、`api.finalize`：

  | 動作 | 意思 | 能給 Agent token |
  | --- | --- | --- |
  | 撰寫（`write`） | 透過 MCP 寫入這一類資源；Design System 包括上傳套件 | 能 |
  | 核准（`approve`） | 核准改到這一類資源的變更集（§2.1） | 不能 |
  | 定案（`finalize`） | resolve、dismiss 錨定在這一類資源上的留言串，接受 `ready`，記錄 Decision | 不能 |

- **流程類權限**：merge 變更集、分支合併、建立長期分支、建立 release tag，都不能給 Agent token；正式交付（`prepare_work_items`）可以。
- **流程類和專案管理的權限 key**〔共識：D169〕：屬於持久的識別名稱，和內容分類的 key 一起使用：

  | 權限 | key |
  | --- | --- |
  | merge 變更集 | `changeset.merge` |
  | 分支合併 | `branch.merge` |
  | 建立長期分支 | `branch.create`（D180） |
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
  | Release 負責人 | merge 變更集、分支合併、建立長期分支、建立 release tag、正式交付 |
  | 專案設定 | Workspace 配置：撰寫、核准、定案；merge 變更集（建立專案時預設給建立者，D131） |
  | 專案管理 | 專案管理 |

  前端和後端都有 API 契約的撰寫權限：誰先提案 API 都很常見，由另一方核准或留言裁決。

  正式交付、`config.finalize`、`design-system.finalize` 都至少在一個範本裡（D168），預設設定下一定有人能正式交付，D149 也不會因為沒有人有定案權限而擋住 merge。

  UX、後端和 QA 有語意規格的撰寫權限（D139、D146）：關聯存在來源資源上（D95），UX 要寫跨 View 的 UI 層級 Rule（D103），後端要在 Rule~~、Clause~~ 上寫 `governedBy`（2026-12-18 由 D463 修訂：`governedBy` 拿掉，後端要寫錨在語意操作上的 Rule），QA 要補 Scenario（D140）；語意規格的核准仍然只在 PM 範本。
- **每個專案至少要有一位成員擁有「專案管理」**；最後一位不能被移除或拿掉這個職責。
- **存放位置**：職責的定義和成員的指派都存在平台資料庫，不進 Git。職責是存取控制，寫入當下就要判斷；放在 Workspace 設定的話，每個分支可能各有一份，判斷時用哪一份說不清楚。修改只限「專案管理」，記進 audit log。
- **範圍限制第一版不做**：職責不能再限定目標分支或 ~~Partition~~ 應用、服務（2026-12-19 由 D475 修訂），列入 [backlog](../backlog.md)。目標分支的保護由 §2.1 的核准規則和 merge 方向（D83）處理；不同團隊各自開專案就能分開。
- 這等於回到 uiux 原本「權限 key 加 preset」的方向（`src/application/access/keys.ts`），再加上分類和多職責。

### 1.2 token〔共識：D85、D123〕〔已轉移：specdesk-spec 81a7114〕

- 名冊上只有人。uiux 把 Agent 當成獨立成員（`kind: agent`）的做法不沿用。第一版不做服務帳號。
- **一個 token 只屬於一個專案**（D123）：在專案的設定頁建立，只能用在那個專案的 MCP 和 API。外洩時只影響那個專案；同時處理多個專案的 script 要拿多個 token。
- 每位成員可以在每個專案建立多個 token，例如「筆電上的 Claude Code」「CI」，各自命名、可以個別撤銷，不必經過專案管理者。
  - 專案管理者可以撤銷成員的 token，用在 token 外洩而本人聯絡不上的時候；只能撤銷，不能建立或調整別人的 token。撤銷記進操作紀錄；這是縮減存取，封存中也可以做（D197）〔共識：D200〕。
  - 每次撤銷都記進操作紀錄並帶原因，不只上一條的管理者撤銷和下面「到期日」的調低最長效期。原因有六種：本人撤銷（`owner`）、專案管理者撤銷（`project_admin`，D200）、主機上的 CLI 撤銷（`cli`，D193）、平台調低最長效期（`max_lifetime`，D199）、移出專案（`member_removed`）、停用帳號（`account_deactivated`，[29](29-platform-accounts.md) §2）〔共識：D454〕。
- **權限上限是本人在這個專案目前的職責**，建立時可以再縮小。權限在每次請求時重新計算：職責被拿掉時 token 跟著失去；被移出專案或帳號被停用時 token 一併失效，移除前 Workbench 列出受影響的 token。
  - 停用帳號前，Workbench 同樣列出這個帳號在各專案受影響的 token〔推得：D85、D123〕。
  - **權限在建立時選定，之後可以調整**〔共識：D198〕：每個 token 帶一組明確選定的權限，本人之後拿到新職責，token 不會跟著變大。本人可以在 Workbench 隨時調整自己 token 的權限、限定的職責和名稱，範圍一樣受上限限制，類型照樣不能改；個人 token 加上不能授予 Agent token 的權限時，Workbench 同樣警告。實際的權限是「選定的權限」和「本人目前的上限」的交集，每次請求重新計算，所以職責被拿掉時照樣立刻失去。限定職責的 token 也一樣：之後在那些職責加上的權限，不會自動進到 token。
  - **沒有對應權限 key 的動作**〔推得：D198〕：變更集的建立者和寫入者可以做的改標題、標成可以審查~~、放棄~~（2026-12-17 由 D454 修訂，見下一條）（[23](23-git-team-server.md) §3 第 1 點），以及重新備份（D209）和解除自稱已 merge 的標記（D218），沒有自己的權限 key。透過 token 做這些動作時，token 至少要有一個分類的撰寫權限，或者這個動作本來就接受的「merge 變更集」權限，而且是選定、目前也有效的權限（D198 的交集）；選定權限是空的 token 只能讀，不能放棄變更集（放棄會刪掉遠端備份）。
    - 放棄照 D132 只限建立者和有「merge 變更集」權限的人，只寫入過的人不能放棄；Workbench 也只對這兩種人顯示放棄。放棄同樣沒有自己的權限 key，透過 token 放棄時照上一條的規則〔共識：D132、D454〕。
  - token 像是本人底下的具名身分：名稱就是它在留言和操作紀錄裡的顯示名稱，和擁有者一起顯示，例如「王小明的 Agent（UX Agent）」，看得出隸屬關係（見下表的「歸屬」）。
  - 被移出專案的 token 和停用帳號的 token 一樣不會回來：重新加入專案之後要另外建立〔推得：D123，比照 29 §2 的停用帳號〕。
  - token 只能在 Workbench 登入後建立，不能用 token 建立 token，CLI 也不發 token：token 寫的內容算擁有者寫的（D85），替別人發 token 等於冒用作者。CLI 可以列出和撤銷 token〔推得：D85、D123、D193〕。
  - 專案的 API（成員、職責等）和其他 API 一樣接受這個專案的 Bearer token（[29](29-platform-accounts.md) §3 的憑證表），權限照 token 當下的權限判斷；所以專案管理這類不能授予 Agent token 的動作，可以用帶有那些權限的個人 token 透過 API 執行（§2）〔推得：D123〕。
- **兩種類型**，建立時決定，之後不能改。這樣 Agent token 不會因為一次誤操作就被提升權限；需要的話，另外建立個人 token：

  | | Agent token | 個人 token |
  | --- | --- | --- |
  | 用途 | 交給自己的 Agent（MCP client） | 自己的 script、CI、自動化，或使用者自行決定的用途 |
  | 權限上限 | 從本人的職責裡選，**強制扣掉**不能授予 Agent token 的權限 | 本人的全部權限，可以包含不能授予 Agent token 的權限 |
  | 建立時 | 不出現那些權限的選項 | 勾選那些權限時，Workbench 明確警告風險（比照 D27 匯入私鑰的警告） |
  | 歸屬 | 「某人的 Agent（token 名稱）」 | 「某人本人，透過 token 名稱」 |
  | D23 判斷作者 | 算擁有者寫的 | 算擁有者寫的 |

- **不能授予 Agent token 的權限**：各分類的核准和定案、merge 變更集、分支合併、建立長期分支、建立 release tag、專案管理。（「建立長期分支」依 §1.1 的流程類權限補上〔推得：D180〕）能使用這些權限的是人類登入 session，以及帶有這些權限的個人 token。
- **責任**：使用者把個人 token 交給 Agent 使用，specdesk 擋不住，也不嘗試擋，由使用者自行承擔。
- **政策**：平台設定（[29](29-platform-accounts.md) §4）和 Workspace 設定都可以禁止個人 token 帶不能授予 Agent token 的權限，任何一邊禁止就生效，預設允許；Workspace 設定以專案預設分支上的版本為準（D166，見 [23](23-git-team-server.md) §2）。關掉之後，既有 token 上的這些權限立即失效；政策是每次請求時的限制，不改動 token 選定的權限，改回允許後原本選定的權限照常生效〔共識：D239〕。
- **代價**：CI 這類自動化也掛在某個人底下，那個人離開時要重新建立。第一版不做 token 移交。
- **限定職責**〔共識：D179〕：建立 Agent token 時可以選它代表哪些職責。權限上限是這些職責的聯集，再扣掉不能授予 Agent token 的權限；MCP 只回傳這些職責的撰寫指引。例如「UX Agent」只拿到 UX 的權限和指引，不會順手去寫 API。權限照樣在每次請求時重新計算；寫的內容仍然算擁有者寫的。聯集只算擁有者仍然擁有的限定職責：擁有者失去其中一個職責時，只失去其他還擁有的限定職責都沒有給的權限，另一個限定職責也給的權限照樣算；擁有者沒有選進來的職責給的權限不算進上限〔共識：D450〕。例如 token 限定 QA 和後端，擁有者失去 QA 之後，token 失去只有 QA 給的 `test.write`，兩個都給的 `fixture.write` 照樣有效。
  - MCP 回傳的撰寫指引照同一套規則：限定職責的 token 只回傳限定的職責中擁有者仍然擁有的那些的指引；沒有限定職責的 token（包括個人 token）回傳擁有者目前全部職責的指引〔共識：D454〕。例如上面那張 token 在擁有者失去 QA 之後，只拿到後端的指引。
- **到期日**〔共識：D186〕：token 建立時帶到期日，不能超過平台設定的最長效期（[29](29-platform-accounts.md) §4）。最長效期在每次請求時檢查，平台調低之後，超過的既有 token 立即撤銷並記進操作紀錄，之後調回來也不會恢復，比照停用帳號〔共識：D199〕。「超過」指總效期，也就是到期日減建立時間超過新的上限，和建立時的檢查用同一個量，不看從現在到到期日還剩多久〔共識：D450〕。例如最長效期調成 30 天時，一張建立時效期 40 天、只剩 20 天的 token 也會撤銷。
  - 單一 token 的效期沒有下限：到期時間只要在未來、不超過最長效期就可以，不到 1 天也可以；最長效期的範圍和預設值見 [29](29-platform-accounts.md) §4〔共識：D454〕。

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
- 規則用職責的內部 ID 引用職責。解析不到職責時（職責被刪除，或資料庫遺失、刪除專案後在同一個 repo 重建），那個條件自動改成「N 位有這個分類核准權限的人」，Workbench 標示規則需要修改；這樣修正規則的變更集也一定能核准，不會卡死〔共識：D173〕。職責存在、但沒有那個分類的核准權限時也一樣處理，否則條件永遠滿足不了〔推得：D173〕。
- D23 套用在每一次核准上：設定成「核准人必須不是作者」時，那個分類的作者對那個分類的核准不算數（D178）。
- **以職責身分核准**〔共識：D177〕：
  - 核准時勾選這次代表哪些職責；Workbench 預設勾好這個人擁有、而且和變更集改到的分類有關的職責。一次核准可以勾多個職責。
  - 一次核准算進勾選的職責所涵蓋、而且這個變更集有改到的所有分類。
  - **計數**：一個人可以用不同的職責滿足同一分類裡的不同條件，例如同時是後端和前端的人，勾兩個職責就滿足「後端 1 位，加上前端 1 位」；「N 位有這個分類核准權限的人」同一個人只算一次。
    - 一個職責在同一分類只填一個條件：只勾後端的人，滿足不了「後端 1 位，加上 1 位有核准權限的人」，要另一個人，或同一個人再勾另一個職責〔共識：D211〕。
    - 「同一個人只算一次」涵蓋同一分類所有的權限條件：寫成兩個「1 位有核准權限的人」和寫成「2 位」一樣，都要兩個人〔推得：D177〕。
  - Workspace 設定可以打開「同一分類的多個條件要由不同的人滿足」，預設關閉，給要求四眼原則的團隊使用。
  - **merge 時重新計算**：用當下的職責和權限計算；核准之後被拿掉勾選的職責，那份核准就不算進那個職責的條件。
    - 透過個人 token 給的核准，merge 時看那個 token 當下的權限；token 撤銷、到期，或政策禁止個人 token 帶核准權限時，那份核准不算〔推得：D85、D177〕。
    - 核准人被移出專案或帳號被停用時，他的核准一併刪除並記進操作紀錄；重新加入或恢復也不會回來，和 token 一樣（§1.2）〔推得：D123、D177〕。
  - 例子：一個人身兼多職，每個職責各開一個 Agent（Agent token 可以限定職責，§1.2）；人逐一用各職責的角度看過之後，一次勾選多個職責核准。
- **核准之後變更集又被寫入**，已經給出的核准全部作廢，要重新核准。
- **撤回**：merge 之前，核准人可以撤回自己的核准，記進操作紀錄；不能撤回別人的核准〔共識：D212〕。
- **Asset 的檔案**〔共識：D249〕：需要 0 位核准；只改 Asset 的變更集仍然要「merge 變更集」權限（見 [20](20-storage-identity.md) §8）。
- **對不到分類的檔案**：變更集改到的 Workspace 檔案對不到任何分類時，沒有人能核准它，merge 時的核准計算不通過〔推得：D70、D124〕。
- **紀錄**：進行中的核准存在資料庫；merge 時，所有核准人寫進 commit 的 trailer（§4）。「所有核准人」是 merge 當下還有效（寫入序號和目標世代相符）的核准；`for` 列出那份核准有資格算進的分類，一個都沒有時寫 `for -`；`for` 一律寫出，職責名稱裡有 ` for ` 也解析得回來〔推得：D129〕。

## 3. 合併前的限制〔共識：D127〕〔已轉移、待同步：specdesk-spec 96839f9〕

| 檢查 | 變更集 → 長期分支 | 分支合併 | 合併變更集（分支合併的解衝突） | 系統歸檔（D74） |
| --- | --- | --- | --- | --- |
| 執行的人有權限 | merge 變更集 | 分支合併 | merge 變更集 | 服務自己執行 |
| 核准規則（§2.1） | 要 | 不適用，內容在來源分支已經核准 | 只看解衝突時重新撰寫的資源 | 不適用 |
| 核准之後沒有新的寫入 | 要 | — | 要 | — |
| merge 的方向在允許清單內（D28、D83） | 要 | 要 | 要 | 只能是歸檔分支 |
| 已同步到目標分支最新狀態，沒有未解決的衝突 | 要 | 有衝突時改開合併變更集 | 要 | 要 |
| **merge 之後的結果**通過全部驗證：schema、圖完整性、G1（D81）、沒有目標不存在的引用（D110） | 要 | 要 | 要 | 只驗證歸檔檔案的 schema |
| 指向已軟刪除資源的引用（D58、D110） | 只警告 | 只警告 | 只警告 | — |
| 沒有這個 merge 新造成的已知矛盾：merge 結果有、目標分支 merge 前沒有，用診斷碼、節點和位置比對；目標分支重放同一組輸入也不成立的不算新的；有效的豁免涵蓋的不算；抽樣找到的反例也算（2026-12-18，D472；2026-12-23，D505） | 要 | 要（來源分支已經有、目標分支沒有的也算新的） | 要 | — |
| 沒有開著的阻擋性留言串（D126，見 [27](27-review.md) §3） | 要 | 不適用 | 要 | 不適用 |
| 每個受影響資源，要嘛這個變更集也改到它，要嘛列在已 resolve 的影響確認串裡；受影響的分類都有成員擁有定案權限（D149、D151，見 [27](27-review.md) §3.1） | 要 | 不適用 | 只看重新撰寫的資源 | 不適用 |
| 只改到 Workspace 資料夾（D70） | 要 | specdesk 寫入的部分要；來源分支上 Workspace 以外的變更照 Git 帶過去，有衝突時拒絕（D220） | 同左（D220） | 只新增歸檔路徑下的檔案 |
| 變更集不是空的 | 要 | — | — | 沒有內容就跳過 |
| 變更集不是草稿，已標成「可以審查」（D132、D145） | 要 | — | 要 | — |
| 專案狀態正常：G0 已完成、認證沒有失效、沒有封存（D117、D119、D181、D185，見 [29](29-platform-accounts.md) §8） | 要 | 要 | 要 | 封存流程裡的那一次歸檔例外（D185） |
| 目標分支的 Workspace 是目前的 schema 版本（D62）；目標分支上還沒有 Workspace 時（初始化變更集）視為通過（D181） | 要，否則先升級 | 兩邊都要 | 要 | 要 |

- 同一個目標分支上的 merge 一律排隊執行。
- **問題的分級**〔共識：D472〕：「通過全部驗證」指沒有 A、B 級的問題（[21](21-relations.md) §4「問題的分級」）；C 級（已知矛盾）只擋這個 merge 新造成的（上表），D、E、F 級和資訊不擋 merge，引用已軟刪除的目標照 D110 只警告。變更集先同步到目標分支的最新狀態，所以比對的對象等於 D459 的 base。merge 時要有目標分支的完整分析，結果由衍生索引快取〔共識：D472〕（2026-12-22 由 D499 補充：這個 merge 影響到的主張在背景算，還沒有結果時不執行，回 `checksPending`；不算「退回」。細節在 [11](../domains/11-semantic-spec.md) §6「證明和抽樣在哪裡算」）。
  - 現況〔實作：#288〕：變更集 merge（包括合併變更集）和分支合併照上表擋新的已知矛盾，限制的診斷碼是 `merge.new_contradiction`、`branch_merge.new_contradiction`，後面列出還沒豁免的那幾筆；比對和豁免的做法見 [21](21-relations.md) §4「問題的分級」的現況。系統歸檔不檢查。
- **事先看 merge 會不會被內容擋下**〔推得：D472、D499、D505〕：`validate`（[24](24-mcp-skills.md) §1）的 `mergeBlocked` 和 merge 用同一份比對、同一個豁免的判斷、同一份檢查，兩邊說的才會相同。**只有 `false` 才表示內容不會擋**，`null` 和 `true` 都不是。
  - 算在內的是只看變更集的內容和它的 base（合併變更集加上來源 commit）就知道的每一項。會擋的每一筆診斷標 `blocksMerge: true`；已知矛盾的等級照舊是 `advisory`，其他的都是 `error`：

    | 為什麼擋 | `validate` 列出的診斷 |
    | --- | --- |
    | 結果沒有通過驗證（包括目標分支上的資源檔不見了） | 每一筆 `error` |
    | 這個 merge 新造成、沒有豁免的已知矛盾 | 每一筆 |
    | 結果的 Workspace 設定不合法，不論是不是這個變更集改壞的 | 設定的每一筆（`workspace.*`）；base 上就有的標 `preExisting` |
    | 改到不屬於任何內容分類的檔案，所以沒有核准規則涵蓋得到 | `approval.unknown_resource`，每個檔案一筆 |
    | 改到 Workspace 以外的檔案（D70） | `merge.outside_workspace` |
    | 沒有改任何東西 | `merge.empty` |
    | 合併變更集：目的分支已經含有來源、Workspace 以外的檔案有衝突（D220）、內容在資料目錄遺失時不見了（D208） | `merge.source_merged`、`merge.outside_conflict`、`merge.content_lost` |

  - Workspace 的 manifest 不見、不是 JSON、schemaVersion 不見或是別的版本時，規格讀不了，`validate` 直接回錯誤（`workspace.manifest_missing`、`workspace.schema_unsupported`），不回 `mergeBlocked`。merge 同樣會擋。
  - 三個值：`true` 是有會擋的；`false` 是沒有，而且 merge 要看的都有結果；`null` 是還不知道。merge 會因為主張沒有結果而不執行時（`checksPending`、`checks_unavailable`，[11](../domains/11-semantic-spec.md) §6「證明和抽樣在哪裡算」），或讀不到 base 時，是 `null`，不能是 `false`。merge 要等的還有幾個在 `checks.mergeOpen`。讀 merge 的檢查時 Git 失敗，或變更集在驗證途中一直在變時也是 `null`，另外列一筆 `validation.merge_unknown` 說明原因。
  - 這個變更集沒有影響到的主張還沒算完時，merge 不等它們，所以 `mergeBlocked` 照樣可以是 `false`；那時 `checks.complete` 仍然是 false。例子：`main` 上 Rule A 的主張每次都讓 worker 死掉，只改 Rule B 的變更集照常 merge，`mergeBlocked` 是 `false`。
  - 不算在內的由 merge 自己檢查，它們通過不通過不是只看這個變更集的內容：
    - 草稿、核准、留言串、影響確認，和目標分支上自稱是這個變更集 merge 的 commit（D216）：要有人做事。
    - 衝突：記錄的是還沒有人選要用哪一邊，內容不變也能解決（採用目標分支的版本）。`get_change_set` 列出每一個。
    - merge 的方向、目標是不是長期分支、目標分支的 schema 版本和設定讀不讀得到：看的是目標分支上的設定，這個變更集的內容怎麼改都一樣。
  - 看的是變更集的 head：每次寫入都 commit，所以包含已經回應的每一次寫入，和 merge 看的是同一份 Git 內容。變更集的工作目錄裡還沒 commit 的檔案（有人直接放進去的，或另一個寫入正寫到一半的）merge 看不到，不影響 `mergeBlocked`；只有它們才有的診斷照樣列出，標 `uncommitted: true`，不標 `blocksMerge`。例子：工作目錄裡有 `.DS_Store` 時列出 `validation.off_layout_file`，`mergeBlocked` 照樣是 `false`。
  - 一份報告只看同一個 base 和 head；驗證途中變更集換了 base 或 head 時重讀一次。
  - 比對的對象是變更集的 base。目標分支又前進、還沒同步時，同步之後的結果可能不同；merge 會先同步再檢查。
  - 例子：變更集加了一列預期和算出的值不同的例子（`example.mismatch`）。`mergeBlocked` 是 `true`，那一筆標 `blocksMerge`；有定案權限的人豁免之後變成 `false`。同一筆在 `main` 上本來就有時標 `preExisting`，不擋。
- **第 0 階段生效的項目**：阻擋性留言串和影響確認在第 1 階段、G1 在第 2 階段才有；還沒有的機制，那一列在該階段之前視為通過（D187）。
- 每一項沒通過的檢查都回傳診斷碼；Workbench 用清單顯示還沒達成的項目。

## 4. audit log〔共識：D128〕

分兩層：

- **核准紀錄放在 Git 裡**：merge 產生的 commit 用 trailer 記錄寫入的人、核准的人、執行 merge 的人和變更集 ID，格式見 §4.1。變更集 squash 成一個 commit，trailer 和內容在同一個 commit（D86）。Git 歷史不容易竄改，而且會跟著 repo 走，適合當核准紀錄。
- **操作紀錄放在服務端**：同步、衝突、退回、放棄變更集、核准和核准作廢、成員和職責的變更等不產生 commit 的事件，記在平台資料庫（D72、D120）。
  - 「退回」指 merge 被擋下：push 被遠端拒絕，或合併前的限制擋下，變更集維持開啟〔共識：D206〕。
  - 專案建立、平台管理員指派專案管理、成員的帳號停用和恢復、專案狀態的每次轉換（認證失效時帶失敗的分類）、遠端預設分支改變、資料目錄遺失後重新 clone 也記進操作紀錄〔推得：D117、D166、D181、D202，29 §2、§8，23 §6〕。
  - **誰能讀**：操作紀錄屬於專案內容，所有成員和這個專案的 token 都能讀（§1.1）；平台管理員要先加進專案（29 §2）。平台層級的 audit log 由平台管理員讀〔推得：D117、D122〕。
  - 定期 fetch 的暫時性錯誤（D202）只記狀態的轉換：開始失敗（帶分類）和恢復，不是每次重試都記；token 的建立和調整記下當時的名稱，之後改名也查得到當時叫什麼〔推得：D202，§1.2〕。
  - **保存期限**：第一版不清理，專案的紀錄留到專案刪除，平台的紀錄一直保留；保存期限列入 [backlog](../backlog.md)〔共識：D207〕。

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
Specdesk-Approved-By: 林小美 <account:0192…> as 前端 for api,ui
Specdesk-Approved-By: 張志強 <account:0192…> as PM for semantic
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
  - `change-set` 和 `merge-change-set` 的最後一行是 `Specdesk-Signature`，服務對這個 merge commit 的 HMAC 簽章（D216）；
  - `archive`：系統歸檔（D74），沒有人的欄位；最後一行也是 `Specdesk-Signature`，分支合併時才認得出是服務產生的〔推得：D180、D216，見 [23](23-git-team-server.md) §5.1〕；
  - `change-set-backup`：變更集的遠端備份（D87），帶 `Change-Set`、`Target`、`Created-By`，以及 `Title`、`Author`（每位寫入者一行）、`Base`（D184）。還沒解的衝突每個一行 `Specdesk-Conflict: <我方版本的 commit> <Workspace 內的路徑>`，那個 commit 也是備份 commit 的 parent 之一〔推得：D87、D176，見 [23](23-git-team-server.md) §3〕。`Specdesk-Sequence` 記備份當時的寫入序號（D182）。~~變更集裡的 Lifecycle 改名紀錄每次一行 `Specdesk-Lifecycle-Rename: <JSON>`（Lifecycle ID、`renames`、改名前後的 `model` digest，以及那次寫入的序號 `writeSequence`；序號遞增而且不超過 `Specdesk-Sequence`〔推得：D182、D299〕），依改名順序排列，還原時一起復原；沒有這行的備份照樣讀得到〔共識：D299〕。~~ 2026-12-07 由 D323 拿掉：Lifecycle 改名不需要改名紀錄，備份沒有這一行〔共識：D323〕。合併變更集的備份另外帶 `Source` 和 `Source-Commit`，來源 commit 也是備份 commit 的 parent 之一〔推得：D128、D184〕。最後一行是 `Specdesk-Signature`，服務對這個備份的 HMAC 簽章（D210）。
  - `change-set-write`：變更集在服務的 clone 裡的內部 commit，包括每次寫入、解衝突，以及把內容重做成一個 commit 的同步、改目標、還原和重建〔共識：D543〕。帶 `Change-Set` 和 `Author`，寫法是 `Specdesk-Author: <account:0192…> via agent-token:0193… for config,ui`：只寫帳號 ID 和管道，不寫顯示名稱；`for` 是這個人寫過的分類，`*` 是不知道寫過哪些分類（D184）。重做成一個 commit 時列出到那時為止的每一位寫入者。資料庫比 Git 舊時照它補寫入紀錄（[23](23-git-team-server.md) §6）。這些 commit 不進目標分支，merge 時另外產生 squash commit（D86），格式不變；備份的 parent 是它們，所以會跟著備份推到遠端。
- **身分**（D129）：寫成「顯示名稱 `<account:內部 ID>`」。透過 token 時加上 `via agent-token:ID` 或 `via personal-token:ID`；在 Workbench 登入操作時不加（D85）。
  - 寫顯示名稱，查 Git 歷史時看得懂，離開平台也看得懂。代價是名稱會永久留在歷史裡，和 D75 一樣無法抹除。
  - 不寫 email；不寫 token 名稱，因為名稱可以改，也可能透露用途。
- **`Approved-By … as … for`**：`as` 是核准時勾選的職責名稱（D177），記下當時的名稱；`for` 是這次核准算進哪些分類（分類 ID 見 §1.1），查核准規則時對得起來。
- **`Author`**：所有寫入過這個變更集的人；同一個人透過同一種管道只列一次。D23 判斷作者時，token 寫的內容算擁有者寫的，而且依分類判斷（D178，操作紀錄記得每個人寫過哪些分類）。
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
