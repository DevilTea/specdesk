# 23 Git、變更集與合併

[← 索引](../README.md)

## 1. 已確認

- **Git 是必要條件**，不自建版本歷史〔#491 P1，已實作在 uiux 1e82b6db〕。
- **「Changes since Git base」檢視**：預設比較 `HEAD`，可以切換成和預設分支的 merge base 比較〔已實作〕。
- **uiux 目前只會讀 Git**〔實作，uiux 1e82b6db〕：只用 `rev-parse`、`symbolic-ref`、`config --get`、`merge-base`、`ls-tree`、`cat-file`、`diff`、`ls-files` 這些唯讀指令（`src/application/services/git-changes.ts:117-194`、`src/application/services/requirements-provider.ts:43`），沒有 commit、push、fetch、worktree 或開 PR 的程式碼。本章其他內容都還沒實作。
- **Git 只是底層**〔共識，2026-11-19，D20〕：人和 Agent 都不直接操作 Git。分支、commit、同步、merge、push 都由服務執行；人透過 Workbench、Agent 透過 MCP 觸發。
- **變更集**〔共識，2026-11-19，D21〕：變更的單位是變更集，一個變更集對應一個分支。每個變更集有自己的目標分支，預設是 repo 的預設分支；第一版就支援以 release 或 hotfix 分支為目標。
- **merge 由 specdesk 執行**〔共識，2026-11-19，D22〕：不交給 GitHub／GitLab 的 PR／MR。和平台之間只剩 `git push` 和 `git fetch`，不呼叫平台 API、不用 webhook。用 audit log 和合併前的限制取代平台的審查流程（見 [22 核准](22-access-approval.md)）。這條修訂了 D12。
- **服務設定是第一道關卡**〔共識，2026-11-19，D25〕：啟動服務後的第一步是設定 repo（遠端 URL 和認證），完成前其他功能都不能用。不論部署在本機或團隊伺服器，服務一律自己 clone 到資料目錄，不使用、也不碰開發者現有的 checkout。
- **本機來源**〔共識，2026-11-19，D26〕：本機的 bare repo 路徑或 `file://` URL 也可以當作遠端，給試用和自動化測試使用。
- **認證**〔共識，2026-11-19，D27〕：specdesk 只需要一把 SSH 私鑰或一個 HTTPS token。SSH 私鑰可以由服務產生（建議），也可以匯入既有的私鑰（Workbench 要明確警告風險）；公鑰在平台上要註冊成 repo 的 deploy key、掛在某人的帳號或專用機器帳號上，由團隊決定，specdesk 不區分。本機部署另外可以直接使用主機的 Git 憑證。不做 GitHub App（細節見 §7）。
- **允許的目標分支**〔共識，2026-11-19，D28〕：Workspace 設定列出可以當作目標分支的分支或樣式（例如 `main`、`release/*`），變更集只能 merge 到這些分支。
- **專用的規格 repo**〔共識，2026-11-19，D70〕：規格放在專用的 repo，不含產品程式碼。repo 裡可以有人寫的文件、docker compose、script 等；Workspace 是其中一個資料夾，路徑在 G0 指定。specdesk 只寫入、只驗證 Workspace 資料夾。
- **分支保護**〔共識，2026-11-19，D24〕：伺服器的 bot 帳號必須被允許 push 到目標分支，包括繞過分支保護。第一版不提供「開 PR 由平台 merge」的退回模式；所需權限寫進部署文件（見 [25 部署](25-deployment.md)）。

## 2. 服務設定（G0）〔草案〕

1. **流程**：
   1. 設定遠端 URL 和認證，以及 Workspace 資料夾在 repo 裡的路徑（D70，預設名稱見 open-questions E7）；
   2. 驗證連線：`git ls-remote` 確認讀取權限；push 一個暫時的 ref（例如 `refs/specdesk/setup-check`）確認寫入權限，之後刪掉。平台會不會接受 `refs/heads/` 以外的 ref 還沒查證，不接受就改用暫時分支；
   3. 偵測預設分支（`git ls-remote --symref <遠端> HEAD`），允許覆寫；
   4. clone 到服務的資料目錄；
   5. 檢查 repo 裡有沒有 Workspace。沒有的話，建立 Workspace 本身就是第一個變更集，同樣要核准並 merge。這時 Workspace 設定還不存在，允許的目標分支只有預設分支。
2. **沒辦法事先驗證的部分**：能不能繞過目標分支的保護，只有第一次 merge 時才知道。失敗時要給出明確的設定指引（見 [25 部署](25-deployment.md)）。
3. **完成前的行為**：Workbench 只顯示設定畫面，MCP 一律回應「尚未設定」。
4. **設定的存放位置**：

   | 設定 | 存放位置 | 理由 |
   | --- | --- | --- |
   | 遠端 URL、認證、bot 的 commit 身分、fetch 間隔、預設分支的覆寫 | 主機本地，`UIUX_HOME` | 屬於這台服務；認證是機密，Workbench 只顯示指紋，log 裡不出現 |
   | 允許的目標分支（D28）、能否核准自己的變更（D23） | Workspace 設定，進 repo | 是團隊的政策；修改政策本身也要經過核准並 merge |

5. **誰能設定**：只有 `owner`。第一個 owner 沿用 uiux 的做法，由 CLI 建立（D29，見 [22 核准](22-access-approval.md)）。
6. **fetch**：D22 不用 webhook，所以服務定期 fetch 才知道目標分支有沒有前進；merge 前也一定 fetch 一次。

## 3. 變更集〔草案〕

1. **生命週期**：開啟 → 撰寫中 → 送審 → 已 merge／已放棄。
2. **worktree 由服務管理**：每個變更集在服務自己的 clone 裡有一個 worktree（D25）。部署在本機或團隊伺服器的行為完全一樣，差別只在誰能連進來。
3. **寫入要指定變更集**：每次 MCP 寫入都落在某個變更集。MCP session 可以設定預設的變更集，避免每次呼叫都要帶參數。同一個變更集內的並行寫入，沿用各資源的 revision CAS。
4. **只改 Workspace 資料夾**（D70）：變更集只能包含 Workspace 資料夾內的變更，服務拒絕 merge 其他路徑。repo 裡的其他檔案（文件、compose、script）由人用一般的 Git 流程維護，specdesk 不寫入，也不驗證。
5. **變更集之間不能疊加**（第一版的限制）：主題 B 需要主題 A 尚未 merge 的內容時，要嘛等 A merge，要嘛把兩件事放進同一個變更集。

## 4. 同步與衝突〔草案〕

1. **同步**：目標分支前進後，服務把變更集同步到新的目標分支。沒有衝突就直接更新；有衝突就擋下這個變更集的寫入。
2. **衝突以資源為單位處理**：
   - 服務絕對不在檔案裡留下 `<<<<<<<` 衝突標記；這樣的 JSON 根本載入不了。
   - 服務列出衝突的資源，由人指揮自己的 Agent 在新的基礎上重新撰寫。這就是 uiux dogfood 現在「在新 base 上重新撰寫」的做法，改由服務執行。
3. **提早提示**：同一個資源也在另一個開著的變更集裡被修改時，Workbench 和 MCP 在 merge 之前就提示。
4. **外部變更**：人會直接 commit repo 裡的其他檔案；這些路徑和 Workspace 不同，不會衝突，最多只是 push 被拒絕後重新 fetch 再試一次（§5）。也可能有人繞過服務直接修改 Workspace 檔案。服務不阻擋（「Git 能做的不做」），而是在 fetch 之後重新驗證，把無效內容標出來。規格 repo 的 CI 應該跑 specdesk 的驗證，相當於 uiux 的 `dogfood:check`。

## 5. 核准並 merge〔草案〕

1. 由符合條件的人在 Workbench 執行（權限和限制見 [22 核准](22-access-approval.md)）。
2. 步驟：
   1. fetch 目標分支；
   2. 把變更集同步到最新的目標分支，有衝突就停止；
   3. 檢查合併前的限制；
   4. merge；
   5. push 到目標分支。push 被拒絕（例如同時有程式碼 PR merge 進來）時，重新 fetch，從步驟 2 再做一次。
3. merge 產生的 commit 用 trailer 記錄核准人、變更集 ID 和參與者，作為核准的紀錄（格式見 [22 核准](22-access-approval.md)）。
4. Review 歸檔的自動 merge（D74）也排進同一個序列化的佇列。

## 6. 團隊常見情境的對照〔草案〕

| 情境 | 怎麼處理 |
| --- | --- |
| 不同人或不同 Agent 同時做不同主題 | 各自開變更集 |
| 多人在同一個變更集裡同時寫 | 同一個 worktree，用各資源的 revision CAS 處理 |
| 兩個變更集改到同一個資源 | 先 merge 的成功；後一個在同步時列出衝突資源，重新撰寫 |
| 變更集開很久，和目標分支越差越遠 | 目標分支前進時自動同步，有衝突才擋下 |
| 主幹開發下的 hotfix | 從預設分支開一個小變更集，很快 merge，不受其他變更集影響 |
| release 分支是舊 schema | 先在那個分支執行「升級 Workspace」的變更集（D62，見 [28](28-release-snapshot.md)） |
| release 分支或 Git flow 下的 hotfix | 變更集以 `release/x.y` 為目標分支；之後要帶回 `develop` 時，由服務執行一次「把 release 分支同步進 `develop`」，衝突同樣以資源為單位處理 |
| hotfix 同時要改程式碼和規格 | 本來就在兩個 repo：規格由 specdesk merge 進規格 repo，程式碼走產品 repo 的 PR，程式碼 PR 引用規格的 commit |
| 已 merge 的變更要 revert | 在平台上 revert，對服務來說是外部變更，fetch 之後重新驗證 |
| 主題 B 依賴尚未 merge 的主題 A | 第一版不支援疊加，見 §3 第 5 點 |

## 7. 認證與身分〔D27 共識，細節為草案〕

1. **憑證種類**：

   | 種類 | 做法 | 注意 |
   | --- | --- | --- |
   | 服務產生的 SSH 金鑰（建議） | 服務產生 ed25519 金鑰對，私鑰存在 `UIUX_HOME`，從不離開服務；Workbench 顯示公鑰 | 金鑰輪替要人手動處理 |
   | 匯入既有的 SSH 私鑰 | owner 在 Workbench 貼上或上傳私鑰；第一版只接受沒有 passphrase 的 key | Workbench 要明確警告：這把 key 可能能存取帳號下的所有 repo；服務被入侵時整個帳號都會暴露；想停用 specdesk 的存取，就得把其他地方用的同一把 key 一起換掉 |
   | HTTPS token | 綁定 GitHub fine-grained token 或 GitLab project access token | 會過期；GitHub 的 PAT 綁定某個人的帳號 |
   | 主機的 Git 憑證（只限本機部署） | 直接使用 ssh-agent、`~/.ssh/config`、credential helper | 不用設定任何金鑰；服務跑在別人的機器或容器裡時不適用 |

2. **公鑰在平台上怎麼註冊**：specdesk 不區分，由團隊決定。部署文件說明各自的取捨：

   | 註冊方式 | 權限範圍 | 和個人帳號的關係 |
   | --- | --- | --- |
   | repo 的 deploy key | 只有這個 repo | GitHub 不綁定個人帳號；GitLab 的 deploy key 屬於建立者，建立者被封鎖或移除時就失效（[GitLab Docs: Deploy keys](https://docs.gitlab.com/user/project/deploy_keys/)） |
   | 掛在 owner 的個人帳號 | owner 能存取的所有 repo | 用 owner 的權限 push：owner 能 push 到受保護分支，specdesk 就能；owner 離開團隊時要換掉 |
   | 掛在專用的機器帳號 | 機器帳號被授權的 repo | 不受成員異動影響，但要多管理一個帳號 |

- 認證不進 repo，也不寫進 log。
- Git author 用 bot 身分；參與的人用 trailer 標註（見 [22 核准](22-access-approval.md)）。

## 8. GitHub／GitLab 的其他用途〔草案〕

- `prepare_work_items` 只產生 Issue 草稿，內容是：目標、規格 ID、`contextId`、`gitCommit`、驗收摘要。不複製完整規格。
- 建立 Issue：由人指揮自己的 Agent，用官方的 GitHub MCP 或 GitLab MCP 建立。specdesk 不呼叫平台 API。
- 工作分配、進度、CI 仍然在平台上，specdesk 不管理。

## 9. 待討論

1. **merge 的方式**：保留 merge commit，或把每個變更集 squash 成一個 commit？squash 的歷史比較乾淨，merge commit 保留了每次寫入的細節。
2. **尚未 merge 的變更集要不要 push 到遠端備份**：只存在伺服器上的話，容器的磁碟遺失就全部不見。我建議以 `specdesk/<變更集 ID>` 之類的分支名稱 push 到遠端，只當作備份，不在上面開 PR。
3. ~~**Review 留言存在哪裡**~~：進行中存在資料庫，定案後定期自動歸檔進 Git（D73、D74，見 [27 審查](27-review.md)）。
4. **signed commits**：如果分支規則要求簽章，Git 支援用 SSH 金鑰簽章，可以拿同一把 deploy key 簽 merge commit。第一版不一定要做。
5. ~~**大型 repo**~~：規格 repo 不含產品程式碼（D70），體積不是問題。
