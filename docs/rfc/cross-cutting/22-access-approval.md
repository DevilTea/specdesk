# 22 角色、編輯權、核准

[← 索引](../README.md)

## 1. 已確認

- **Agent 是人的工具**〔共識，2026-11-18，D18〕：specdesk 本身不執行任何 AI Agent。每個 Agent 都是某個人擁有、由那個人指揮的 MCP client。
- **四個固定角色**〔#491 P2〕：`viewer`、`reviewer`、`editor`、`owner`。
  - ~~Agent 最高只能是 `editor`~~：改成 token 的權限最多等於擁有者（D85）。
  - Agent token 永遠不能 resolve 或 dismiss 留言串，也不能接受 `ready`、記錄 Decision（D85）。使用者把帶有這些權限的個人 token 交給 Agent，則由使用者自行承擔。
- **名冊和 token**〔共識，2026-11-20，D85〕：
  - 名冊上只有人。uiux 把 Agent 當成獨立成員（`kind: agent`）的做法不沿用。第一版不做服務帳號。
  - 每位成員可以替自己建立多個 token，例如「筆電上的 Claude Code」「CI」。各自命名，可以個別撤銷；成員自己就能建立，不必經過 owner。
  - token 的權限**最多等於擁有者目前的權限**，建立時可以再縮小。權限在每次請求時重新計算，所以擁有者被拔除權限時，token 跟著失去；擁有者被移除時，token 一併失效，移除前 Workbench 列出受影響的 token。
  - **兩種類型**，建立時決定，之後不能改。這樣 Agent token 不會因為一次誤操作就被提升權限；需要的話，另外建立個人 token：

    | | Agent token | 個人 token |
    | --- | --- | --- |
    | 用途 | 交給自己的 Agent（MCP client） | 自己的 script、CI、自動化，或使用者自行決定的用途 |
    | 權限上限 | 擁有者的權限，**強制扣掉**不能授予 Agent token 的權限 | 擁有者的全部權限，可以包含不能授予 Agent token 的權限 |
    | 建立時 | 不出現那些權限的選項 | 勾選那些權限時，Workbench 明確警告風險（比照 D27 匯入私鑰的警告） |
    | 歸屬 | 「某人的 Agent（token 名稱）」 | 「某人本人，透過 token 名稱」 |
    | D23 判斷作者 | 算擁有者寫的 | 算擁有者寫的 |

  - **不能授予 Agent token 的權限**：核准並 merge、分支合併、resolve、dismiss、接受 `ready`、記錄 Decision。能使用這些權限的是人類登入 session，以及帶有這些權限的個人 token（見 §2）。
  - **責任**：使用者把個人 token 交給 Agent 使用，specdesk 擋不住，也不嘗試擋，由使用者自行承擔。
  - **團隊政策**：Workspace 設定可以禁止個人 token 帶不能授予 Agent token 的權限，預設允許。關掉之後，既有 token 上的這些權限立即失效。修改這個設定和其他政策一樣要核准並 merge。
  - **代價**：CI 這類自動化也掛在某個人底下，那個人離開時要重新建立。第一版不做 token 移交。
- **編輯權分工**〔共識，2026-11-18〕：第一版和 uiux 一樣，人只透過留言給回饋；規格的撰寫只由 Agent 透過 MCP 進行。widget 程式碼例外：原本由 Agent 直接修改 `.uiux/kit/` 的原始碼，2026-11-19 改成在 specdesk 之外產製 Design System 套件、以單檔上傳（D30，見 [13 Design System](../domains/13-design-system.md)）；上傳可以由人在 Workbench 進行，也可以由 Agent 透過 MCP 進行。
- **配置不受 D9 限制**〔共識，2026-11-19，D56〕：Workspace 設定、模組、Partition 和指派屬於專案配置，不是規格內容。owner 可以在 Workbench 完成，Agent 也可以透過 MCP 修改，都要核准並 merge（見 [20](20-storage-identity.md) §6）。
- **第一個 owner**〔共識，2026-11-19，D29〕：沿用 uiux 的做法，由 CLI 建立。服務設定（G0）只能由 owner 執行（見 [23 Git](23-git-team-server.md)）。
- **人核准 canonical 內容**〔共識：交接文件〕：Agent 可以分析、提案、協助修改，但不能擅自提升規格的權威性。
- **核准就是 specdesk 的 merge**〔共識，2026-11-19，D22〕：內容在 Workbench 審查，由人執行「核准並 merge」，把變更集 merge 進目標分支（見 [23 Git](23-git-team-server.md)）。不經過 GitHub／GitLab 的 PR／MR。
- **核准自己的變更**〔共識，2026-11-19，D23〕：做成 Workspace 設定。預設允許，團隊可以改成「核准人必須不是作者」。
  - 〔共識，D85〕token 寫的內容算擁有者寫的，所以指揮 Agent 撰寫的人也算作者。

## 2. 核准的位置〔草案〕

- 不另外新增「規格狀態」欄位：spec-tool 刻意排除了 lifecycle，在新工具裡另外加狀態也會造成重複。
- **規格的「已核准」就是已經 merge 進長期分支**。長期分支不只一個時（例如 `main` 和 `2.0`），「已核准」以分支為單位（D83）。
- **分支合併**〔共識，2026-11-19，D83〕：長期分支 → 長期分支的 merge（例如 release 時把 `2.0` merge 進 `main`）也由人執行，沿用「核准並 merge」的權限。分支合併沒有作者，所以 D23 不適用。
- **不能交給 Agent token 的動作**（D85）：
  - 核准並 merge 變更集、分支合併；
  - resolve、dismiss 留言串，接受 `ready`、記錄 Decision；
- 這些動作由人在 Workbench 執行，或用帶有對應權限的個人 token 透過 API 執行。**MCP 不提供這些工具**：MCP 是給 Agent 的介面，Agent 的工具清單裡不出現核准和 merge。這只能減少誤用，持有個人 token 的 Agent 仍然可以直接呼叫 API。
- 用個人 token 執行核准時，merge commit 的 trailer 標明「透過 token」，查紀錄時分得出是本人在 Workbench 按的，還是 script 執行的。
- **唯一的例外**〔共識，2026-11-19，D74〕：服務產生、只新增 Review 歸檔檔案的變更集，由服務定期自動 merge（見 [27 審查](27-review.md) §4）。

## 3. 合併前的限制〔草案〕

1. 執行的人有 merge 權限；D23 的設定要求時，執行的人不能是這個變更集的作者。
2. 驗證全部通過，包括 G1 的不變式（D81），以及沒有目標根本不存在的引用或關聯（D110）。指向已軟刪除資源的引用只警告，不擋 merge（D58、D110）。
3. 範圍內沒有開著的阻擋性 Review；這個變更集轉正的草圖，上面也不能有開著的留言串（D94）。
4. merge 的方向在 Workspace 設定允許的清單內（D28、D83）。
5. 變更集已經同步到目標分支的最新狀態，沒有未解決的衝突。
6. 變更集只改到 Workspace 資料夾（D70，見 [23 Git](23-git-team-server.md)）。

## 4. audit log〔草案〕

分兩層：

- **核准紀錄放在 Git 裡**：每次 merge 的 commit 用 trailer 記錄核准人、變更集 ID 和參與者。Agent token 記成「某人的 Agent」，個人 token 記成「某人本人，透過某個 token」（D85）。變更集 squash 成一個 commit，trailer 和內容在同一個 commit（D86）。Git 歷史不容易竄改，而且會跟著 repo 走，適合當核准紀錄。
- **操作紀錄放在服務端**：同步、衝突、退回、放棄變更集、成員和權限的變更等不產生 commit 的事件，記在服務資料目錄的 SQLite（D72）。

## 5. 不使用 Proposal〔共識，2026-11-19，D63〕

原本的草案用 Proposal 承載「想法 → 語意規格」和「草圖 → 正式 UI」的轉換，由人在 Workbench 套用。現在拿掉，理由：

- 核准已經由 merge 表達（D22），套用 Proposal 會是第二道核准；
- 依 D18，套用 Proposal 的通常就是指揮那個 Agent 的同一個人，等於自己核准自己；
- 跨資源的原子寫入，儲存引擎的交易日誌本來就做得到。

轉換改由 Agent 在變更集裡進行，草圖轉正是一個原子操作（見 [12 線框草圖](../domains/12-wireframes.md) §3）。

## 6. 待討論

1. ~~**Agent credential 綁定擁有者**~~：名冊上只有人，token 權限最多等於擁有者（D85，見 §1）。
2. 合併前限制的完整清單和 trailer 的格式：第 0 階段開工前決定（D116）。trailer 會永久留在 Git 歷史裡，屬於持久格式。
