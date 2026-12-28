# 23 Git、變更集與合併

[← 索引](../README.md)

## 1. 已確認〔共識：見各條〕

- **Git 是必要條件**，不自建版本歷史〔已接受：#491 P1，已在 uiux 1e82b6db 實作〕。
- **「Changes since Git base」檢視**：預設比較 `HEAD`，可以切換成和預設分支的 merge base 比較〔已接受：#491 P1，已在 uiux 1e82b6db 實作〕。
- **uiux 目前只會讀 Git**〔實作：uiux 1e82b6db〕：只用 `rev-parse`、`symbolic-ref`、`config --get`、`merge-base`、`ls-tree`、`cat-file`、`diff`、`ls-files` 這些唯讀指令（`src/application/services/git-changes.ts:117-194`、`src/application/services/requirements-provider.ts:43`），沒有 commit、push、fetch、worktree 或開 PR 的程式碼。本章其他內容都還沒實作。
- **Git 只是底層**〔共識：D20〕：人和 Agent 都不直接操作 Git。分支、commit、同步、merge、push 都由服務執行；人透過 Workbench、Agent 透過 MCP 觸發。
- **變更集**〔共識：D21〕：變更的單位是變更集，一個變更集對應一個分支。每個變更集有自己的目標分支；第一版就支援以 release 或 hotfix 分支為目標。新變更集的預設目標由 Workspace 設定（D83）。
- **merge 由 specdesk 執行**〔共識：D22〕：不交給 GitHub／GitLab 的 PR／MR。和平台之間只剩 `git push` 和 `git fetch`，不呼叫平台 API、不用 webhook。用 audit log 和合併前的限制取代平台的審查流程（見 [22 核准](22-access-approval.md)）。這條修訂了 D12。
- **服務設定是第一道關卡**〔共識：D25〕：啟動服務後的第一步是設定 repo（遠端 URL 和認證），完成前其他功能都不能用。不論部署在本機或團隊伺服器，服務一律自己 clone 到資料目錄，不使用、也不碰開發者現有的 checkout。2026-11-20 起 G0 改成每個專案建立時各自完成（D117，見 [29](29-platform-accounts.md) §6）。
- **本機來源**〔共識：D26〕：本機的 bare repo 路徑或 `file://` URL 也可以當作遠端，給試用和自動化測試使用。
- **認證**〔共識：D27〕：specdesk 只需要一把 SSH 私鑰或一個 HTTPS token。SSH 私鑰可以由服務產生（建議），也可以匯入既有的私鑰（Workbench 要明確警告風險）；公鑰在平台上要註冊成 repo 的 deploy key、掛在某人的帳號或專用機器帳號上，由團隊決定，specdesk 不區分。本機部署也一樣，不使用主機的 Git 憑證（D171：認證每個專案一份、加密存在資料庫）。2026-11-20 起認證屬於各專案，加密存在平台資料庫（D119、D120）；GitHub App 從「不做」改列 backlog（細節見 §7）。
- **允許的目標分支**〔共識：D28〕：Workspace 設定列出可以當作目標分支的分支或樣式（例如 `main`、`release/*`），變更集只能 merge 到這些分支。D83 擴充成兩種 merge 的允許方向。
- **不預設分支模型**〔共識：D83〕：見 §5.1。
- **專用的規格 repo**〔共識：D70〕：規格放在專用的 repo，不含產品程式碼。repo 裡可以有人寫的文件、docker compose、script 等；Workspace 是其中一個資料夾，路徑在 G0 指定。specdesk 只寫入、只驗證 Workspace 資料夾。
- **分支保護**〔共識：D24〕：伺服器的 bot 帳號必須被允許 push 到目標分支，包括繞過分支保護。第一版不提供「開 PR 由平台 merge」的退回模式；所需權限寫進部署文件（見 [25 部署](25-deployment.md)）。

## 2. 專案的 G0〔共識：D135〕

1. **流程**：
   1. 設定遠端 URL 和認證，以及 Workspace 資料夾在 repo 裡的路徑（D70，預設是 `.specdesk/`，D89）；
   2. 檢查這個 repo 沒有被平台上其他使用中的專案綁定：比對正規化後的遠端 URL，已經被綁定就拒絕；綁定它的專案已經刪除時可以重新綁定（D117、D136）。
      - **綁定在驗證通過時才生效**〔推得：D136〕：只填 URL 不佔住 repo，要在步驟 3 證明有讀寫權限之後才算綁定，clone 前再檢查一次；否則能建立專案的人可以先佔住別人的 repo。
      - **正規化**〔推得：D136〕：寧可把不同的 repo 誤判成同一個而拒絕。主機轉小寫，平台公布的替代主機對應回原本的主機（`ssh.github.com` → `github.com`、`altssh.gitlab.com` → `gitlab.com`）；不看傳輸方式、使用者名稱和 port；路徑不分大小寫，去掉結尾的 `.git` 和 `/`。
      - **本機路徑當遠端**〔推得：D26〕：只給試用和自動化測試用，要用平台設定打開，正式部署預設關閉；打開時也不接受服務資料目錄底下的路徑，避免讀到其他專案的 clone。這道檢查只防誤用：本機遠端假設主機的檔案系統可信任，外部 repo 用 alternates 或符號連結的 ref 指進資料目錄這類情況擋不住，所以團隊伺服器不要打開這個設定〔推得：D26〕。
      - **換遠端時清掉認證**〔推得：D171〕：設定中的專案改了遠端 URL，已存的認證一併清掉，避免把 token 送到另一台主機。HTTPS token 只回應給遠端所在的主機；轉址照樣跟隨，所以改名的 repo 照樣能用（D203），但轉到其他主機時不送 token〔推得：D171、D203〕。
   3. 驗證連線。SSH 先確認主機金鑰〔共識：D201〕：精靈連線取得主機金鑰並顯示指紋，專案管理者對照平台公布的指紋確認後才儲存，也可以直接貼上 known_hosts；不自動信任第一次連線。之後主機金鑰改變時停止連線，專案進入認證失效，要重新確認（D202）。接著 `git ls-remote` 確認讀取權限；push 一個暫時的 ref（例如 `refs/specdesk/setup-check`）確認寫入權限，之後刪掉。平台會不會接受 `refs/heads/` 以外的 ref 還沒查證，不接受就改用暫時分支；暫時分支的名稱帶隨機字尾，不用 force push，不會蓋掉既有的分支〔推得：D87〕。這次測試的結果也決定變更集備份用哪一種 ref（D87，見 §3）；
   4. 偵測預設分支（`git ls-remote --symref <遠端> HEAD`），允許覆寫。repo 是空的（沒有任何 commit）時拒絕，提示先在平台上建立第一個 commit，例如勾選「加上 README」；merge 流程因此不必處理沒有父 commit 的情況〔共識：D175〕；
   5. clone 到服務的資料目錄；
   6. 檢查 repo 裡有沒有 Workspace。沒有的話，建立 Workspace 本身就是第一個變更集，同樣要核准並 merge。這時 Workspace 設定還不存在，允許的目標分支只有預設分支。repo 的預設分支只用在這一步，以及當作預設目標分支和歸檔分支的初始值（D83）。
   - 遠端的預設分支每次 fetch 時重新讀取，遠端改了預設分支，D166 的「專案預設分支」跟著改〔推得：D166〕。
   - **建立 Workspace 只走初始化變更集**：`specdesk init` 移除，在自己的 checkout 先寫 Workspace 再接上 specdesk 的做法不再支援〔共識：D214〕。
   - 初始化時，長期分支、變更集能 merge 到的分支、預設目標分支、歸檔分支都是 repo 的預設分支，延續「未初始化時只能以預設分支為目標」〔推得：D83〕。
   - 「正常」專案的預設分支上 Workspace 不見或讀不到時，當成設定無效：個人 token 政策照禁止處理，Workbench 標出來；專案不退回未初始化〔推得：D166、D181〕。
   - **最後一份有效設定**〔共識：D225〕：服務記下每個分支最後一次讀到的有效 Workspace 設定。分支上的設定讀不到或不合法時，核准規則、合併前的限制、長期分支和 merge 方向都改用這一份判斷，所以修正設定的變更集照常核准後可以 merge；直接 push 壞掉的設定不能拿來放寬規則。從來沒有讀到有效設定的分支維持擋下；個人 token 政策仍照禁止處理。
     - 曾經讀到有效設定的分支上 Workspace 不見時，也當成讀不到，改用這一份；不退回預設的核准規則〔推得：D225〕。
     - 「正常」專案的預設分支上 Workspace 不見、又沒有這一份時維持擋下，不走初始化〔推得：D181、D225〕。
     - manifest 不是 object、沒有 schemaVersion 或 schemaVersion 不是整數時算不合法，改用這一份；schemaVersion 是別的版本號時照 D62 先升級，不改用這一份〔推得：D62、D225〕。
     - 服務 merge 時驗證過的結果也算讀到。直接 push 合法、但比較寬鬆的設定會成為新的一份，這一條只防壞掉的設定〔推得：D225〕。
2. **沒辦法事先驗證的部分**：能不能繞過目標分支的保護，只有第一次 merge 時才知道。失敗時要給出明確的設定指引（見 [25 部署](25-deployment.md)）。
3. **完成前的行為**：這個專案的 Workbench 只顯示設定畫面，MCP 一律回應「尚未設定」；平台上的其他專案不受影響。G0 在 clone 成功（步驟 5）時就算完成；repo 裡還沒有 Workspace 時，專案進入「未初始化」，只開放建立 Workspace 的初始化變更集需要的工具（D181，專案狀態見 [29](29-platform-accounts.md) §8）。
4. **設定的存放位置**：

   | 設定 | 存放位置 | 理由 |
   | --- | --- | --- |
   | 遠端 URL、認證、bot 的 commit 身分（選填，預設 `specdesk <specdesk@specdesk.invalid>`，D217）、fetch 間隔、預設分支的覆寫、認證的到期日 | 平台資料庫，認證加密保存（D120） | 屬於這個專案在這個平台上的連線；認證是機密，Workbench 只顯示指紋，log 裡不出現 |
   | 長期分支和允許的 merge 方向（D28、D83）、預設目標分支、歸檔分支、能否核准自己的變更（D23） | Workspace 設定，進 repo | 是團隊的政策；修改政策本身也要經過核准並 merge |

   - 模組~~和 Partition~~（2026-12-19 由 D475 拿掉 Partition）這類整個專案共用的判斷（例如 MCP 依模組列出工具）以專案預設分支上的版本為準；merge 前的驗證用 merge 結果本身的設定〔推得：D166〕。
   - **以哪個分支的版本為準**〔共識：D166〕：核准規則、能否核准自己的變更、merge 方向這類跟著變更集判斷的設定，以目標分支上的版本為準（D124）；長期分支清單、預設目標分支、歸檔分支、歸檔設定（D99）、個人 token 政策（D85）這類整個專案共用的設定，以專案預設分支上的版本為準（遠端的 HEAD，資料庫有「預設分支的覆寫」時以覆寫為準）。修改都走變更集。
5. **誰能設定**：有「專案管理」職責的成員（D122）。專案的建立者預設得到這個職責（D117、D131，見 [29](29-platform-accounts.md) §6）。
6. **fetch**：D22 不用 webhook，所以服務定期 fetch 才知道目標分支有沒有前進；merge 前也一定 fetch 一次。
   - **之後的步驟分兩段**〔共識：D544〕：認出已經 merge 的變更集這類不用等變更集的鎖的，在 fetch 佇列裡做；同步變更集、整理影響確認串在佇列外面做，一個專案一次一輪。merge 和同步之前的 fetch 只等前一段，所以剛 fetch 完時，別的變更集可能還沒同步好。
   - **上限**〔共識：D544〕：佇列裡的一個後續步驟最多 2 分鐘，一次 fetch 和佇列外的一輪同步各最多 10 分鐘；超過就寫進日誌，後面的不再等它。
   - 間隔預設 5 分鐘，各專案可以調整〔共識：D204〕。
   - G0 和 fetch 可以連到任意主機和 port，第一版不限制，列入 [backlog](../backlog.md)；連線失敗時回應只帶失敗的分類，不帶 git 的原始輸出，減少能拿來探測內網的資訊〔共識：D205〕。
   - 伺服器環境的 proxy 和 CA 設定（`HTTPS_PROXY`、`NO_PROXY`、`SSL_CERT_FILE`、`GIT_SSL_CAINFO` 這類）照樣交給 git：它們是部署的設定，不是主機的 Git 憑證〔推得：D171〕。
   - 變更集備份用哪一種 ref（D87）在 clone 時定下，之後重新驗證不會改，避免已有的備份找不到〔推得：D87〕。
7. **遠端 URL 在 clone 之後不能改**〔共識：D203〕：要換 repo 就建立新專案。GitHub、GitLab 上改名的 repo 會轉址，原本的 URL 照樣能用。clone 之後更換遠端 URL 列入 [backlog](../backlog.md)。

## 3. 變更集〔共識：D135〕〔已轉移、待同步：specdesk-spec 590bd16〕

1. **生命週期**〔共識：D132〕：開啟 → 已 merge／已放棄，另外有草稿旗標，取代原本沒有定義的「送審」狀態。
   - 已 merge 是終點。已放棄也是終點，只有一個例外：在 merge 結果不明時放棄的變更集，之後確認那次 merge 落地，就改成已 merge〔推得：D132、D219〕。
   - 變更集一開始是草稿。作者（人或 Agent）標成「可以審查」之後，才能開始核准和 merge（D145）；之後再寫入不會回到草稿，但已經給出的核准會作廢（D124）。
   - **誰能開**：有任何一個分類「撰寫」權限的人或 token。開的時候要給標題，merge 前可以修改（D128）。
   - **誰能改標題**：建立者、寫入過的人，或有「merge 變更集」權限的人~~，比照放棄~~（2026-12-17 由 D454 刪除：放棄不包括只寫入過的人，和改標題不同）〔推得：D128〕。
     - merge 正在 push 或結果不明時不能改，等有結果：變更集和 commit 的標題一定相同〔共識：D547〕。
   - **「作者」**：建立者和寫入過的人都算，所以剛開、還沒寫入的變更集也能由建立者標成可以審查〔推得：D132、D145〕。
   - **誰能放棄**：建立者，或有「merge 變更集」權限的人。放棄後刪除遠端備份（D87），經過留在操作紀錄。
2. **worktree 由服務管理**：每個變更集在服務自己的 clone 裡有一個 worktree（D25）。部署在本機或團隊伺服器的行為完全一樣，差別只在誰能連進來。
3. **寫入要指定變更集**：每次 MCP 寫入都落在某個變更集。寫入和變更集操作的工具一律帶變更集 ID，沒有預設的變更集〔共識：D223〕：MCP 沒有 session，不留隱藏的狀態，也不會寫錯變更集。同一個變更集內的並行寫入，沿用各資源的 revision CAS。
4. **只改 Workspace 資料夾**（D70）：變更集只能包含 Workspace 資料夾內的變更，服務拒絕 merge 其他路徑。repo 裡的其他檔案（文件、compose、script）由人用一般的 Git 流程維護，specdesk 不寫入，也不驗證。
5. **變更集之間不能疊加**（第一版的限制）：主題 B 需要主題 A 尚未 merge 的內容時，要嘛等 A merge，要嘛把兩件事放進同一個變更集。一個主題要拆成多個變更集時，先單獨 merge 主題（D144，見 [10](../domains/10-ideas.md) §4）。
6. **改目標分支**〔共識：D83〕：例如某個功能從 `2.0` 延到 `2.1`。服務把變更集同步到新的目標，有衝突就照 §4 處理。改目標讓已經給出的核准全部作廢，權限和開變更集相同（D182）。
   - 改成目前同一條分支時拒絕，什麼都不變，核准保留〔共識：D547〕。
   - 還有沒解的衝突時，舊的衝突留著，再加上新目標的衝突：每個衝突都由人決定，不會悄悄帶進舊目標的內容〔共識：D547〕。
7. **備份到遠端**〔共識：D87〕：服務的資料目錄遺失時，還沒 merge 的變更集不能跟著不見。
   - **推到哪裡**：優先推到 `refs/specdesk/change-sets/<id>`，不會出現在平台的分支列表，也不會觸發 CI。平台不接受時改用 `specdesk/<id>` 分支，部署文件說明怎麼讓 CI 略過它們。用哪一種由 G0 的寫入測試決定（§2）。
   - **時機**：寫入之後稍微延遲再 push，合併短時間內的多次寫入。變更集 merge 或放棄之後，刪掉遠端的備份。
   - **還原**：變更集的 ID、目標分支、建立者、標題、寫入者和 base 記在備份 commit 的 trailer（`Specdesk-Kind: change-set-backup`，格式見 [22](22-access-approval.md) §4.1），不另外寫中繼資料檔（D70）。新的服務完成 G0 後，列出遠端的備份，讓人選擇要還原成變更集。還原後的變更集一律是草稿、沒有任何核准；對應不到帳號的寫入者用 trailer 裡的顯示名稱顯示，D23 仍然依原本的帳號 ID 判斷（D184）。
   - **開關**：屬於這個專案在平台上的營運設定，存在平台資料庫，預設開啟（2026-11-20 修訂，D117）。
   - **涵蓋不到的部分**：資料庫裡進行中的留言串、名冊和 token 不在這個備份裡（見 [25 部署](25-deployment.md)）。
   - **衝突也要備份**〔推得：D87、D176〕：還沒解的衝突，同步前的 head（我方的版本）也是還沒 merge 的內容。備份 commit 把它帶成另一個 parent，並用 trailer 列出衝突中的資源，還原後衝突照樣存在。
   - **只採用 Workspace 資料夾內的變更**〔推得：D70〕：還原和重建時只 replay Workspace 資料夾內相對 base 的差異；備份 commit 改到其他路徑時，那些變更不採用。備份 ref 有 push 權限的人就能寫，不能讓它把 Workspace 以外的檔案帶進 merge。
   - **讀不到備份時不重建**〔推得：D87〕：重新 clone 後列出或讀取備份失敗時，變更集維持「暫時無法使用」並重試，不把它當成沒有備份；推備份時確認遠端的備份是這次要推的 commit 的祖先，否則不覆蓋。
   - **沒有備份時**〔共識：D208〕：資料目錄遺失而某個開啟中的變更集在遠端沒有備份（備份關閉，或最後的寫入還沒推上去）時，變更集保持開啟，保留標題、建立者和目標分支，內容回到目標分支的版本、回到草稿、核准作廢；Workbench 和操作紀錄明確標出內容在資料目錄遺失時丟失，由人決定重寫或放棄。
     - 從來沒有寫入過的變更集不標「內容丟失」，沒有東西丟失〔共識：D548〕。證不出沒有人寫過時照樣標；內容看起來完整，變更集的 worktree 或本機留著的 ref 裡卻可能有資料庫不認得的寫入時也標，留著的內容不動。查不出來時（例如 git 失敗）照丟失標。資料庫還原之後，還有看不出來的情況，例如：那次寫入沒有備份，變更集的 worktree 和本機的 ref 裡也沒有留下（之前搬到 `salvage/` 的不看）；標過之後資料庫又還原，變更集的 ref 還在，不會再重建，標示跟著不見，內容還在保留的 ref 裡；資料庫在不同的時間點之間還原兩次以上，衝突的編號對到另一次衝突，被當成處理過。所以還原資料庫之後，要請作者看過自己的變更集。重建到一半中斷時（伺服器被強制砍掉、git 或資料庫失敗），下一次 fetch 之後接著做完或從頭重來。建到一半的 worktree 也搬到 `salvage/`，只有和重建的 head 完全相同的才刪；分不出是不是重建自己建的時候（例如 clone 也不見了）標丟失，內容沒少也標。還有一種要人處理：git 正在寫 ref 的那一刻被強制砍掉，會在 clone 裡留下 `*.lock`，變更集一直暫時無法使用，要管理員停下伺服器、確認沒有 git 還在執行，再重新啟動：啟動時會刪掉這種檔案，刪不掉的（例如擁有者不對）才手動刪。這樣還不行才刪 clone 讓它重新 clone：保留的 ref 和衝突的我方版本只在 clone 裡，會一起不見。
     - 內容全部遺失之後，原本寫過的人仍然是作者：可以接著重寫，不能核准自己寫的（D23）也照舊〔共識：D548〕。
     - 從自己的完整備份重建之後也回到草稿，由作者看過再標成可以審查〔共識：D548〕。
   - **備份的來源**〔推得：D87〕：服務記下最後推出去的備份 commit。重建時遠端的備份不是這個 commit，就當成外來的備份，不默默採用，交給人決定；遠端備份的 head 比服務記得的 head 舊（最後的寫入沒推上去）時，照 D208 標明這些寫入丟失。遠端備份和本機分歧時停止備份並標出來，由建立者或有「merge 變更集」權限的人決定用本機的內容重新備份。
     - **備份帶簽章**〔共識：D210〕：服務推的備份 commit 帶一個 HMAC trailer，用 `SPECDESK_SECRET_KEY` 導出的子金鑰簽 tree、parents 和其他 trailer；驗證時目前和舊的金鑰都接受（[29](29-platform-accounts.md) §4）。光是「服務備份鏈的後代」證明不了來源，有 push 權限的人可以接一個改過內容的 commit。
     - **簽章綁定專案**〔共識：D224〕：備份、merge commit 和歸檔 commit 的簽章內容都包含專案 slug，同一個平台上別的專案簽的在這個專案驗不過。資料庫遺失後用同一個 slug 重建專案，舊的簽章仍然有效，備份照樣可以還原；殘留風險是專案刪除後另一個專案用同一個 slug 建立。
     - 遠端的備份驗得過簽章、是同一個變更集時算自己的（例如服務推過、但資料庫的紀錄比較舊），採用比較新的那一份；驗不過就是外來的（D209）〔推得：D87、D210，§6〕。
     - 簽章擋不住把服務自己簽過的舊備份重新推回去，所以備份也簽進當時的寫入序號；遠端備份的寫入序號比資料庫記的備份舊時，當成外來的，不讓變更集倒退〔推得：D87、D182、D210〕。
     - 還原和重建時，寫入序號從備份簽進的序號接下去（資料庫和備份兩者較大的再加一），資料庫記下採用的那個備份的序號；這樣同一個變更集早先的備份重新推回去，序號一定比較舊〔推得：D182、D210〕。
     - **補上資料庫不知道的寫入者**〔共識：D541〕：重建採用的備份裡有資料庫不知道的寫入時（備份驗得過簽章，但不是資料庫記下的那一份），備份列出的每一位寫入者都加進寫入紀錄，包括資料庫已經認得的。備份沒有寫分類，所以標成不知道寫過哪些分類，算作改到的每個分類的作者（D178、D184），核准時寧可多擋。備份就是資料庫記下的那一份時，已經有的紀錄不變，只補資料庫沒有的人。
     - 簽章只決定能不能自動採用。新的平台金鑰不同、驗不過舊平台的簽章，人照樣可以選擇還原（§3 第 7 點「還原」，D184）。
     - **遠端的備份就是服務記下的那個 commit 時直接採用，不看簽章**〔共識：D548〕：commit 的 ID 相同，內容就相同。簽章只用來判斷其他的備份。
     - 判斷外來只看 ref 指到的 commit，不必先讀內容；格式壞掉的外來 ref 一樣標成外來〔推得：D87〕。
     - 外來的備份只能用本機的內容重新備份，或放棄變更集；放棄時不刪外來的備份。重新備份只覆蓋標出分歧時看到的那個 commit，遠端又變了就重新標出分歧。「採用外來的備份」列入 [backlog](../backlog.md)〔共識：D209〕。變更集 merge 之後也不刪外來的備份，遠端會留下一份用不到的〔共識：D548〕。
   - **誰能列出和還原備份、手動同步**：和開變更集相同，有任何一個分類「撰寫」權限的人或 token；Agent 是人指揮的工具，所以「讓人選擇」也包括透過 Agent〔推得：D83、前提〕。
   - **同一個 repo 只接一個平台**：D136 只在一個平台內防止重複綁定；兩個平台接同一個 repo 時，備份 ref 會互相覆蓋或刪除，部署文件要說明〔推得：D87、D136〕。
   - **還原的人**：備份裡的建立者不是這個專案的成員時，還原的人當建立者，否則沒有人能標成可以審查；寫入者照 trailer，沒有分類資訊時算作改到的每個分類的作者（D23、D178）〔推得：D184〕。
8. **寫入序號**〔共識：D182〕：每個變更集有一個寫入序號，內容寫入和解衝突時加一，沒有衝突的同步不加（和 D133 一致，所以不直接綁 commit SHA）。
   - 核准時帶上審查人看到的序號，不符就拒絕，避免「核准算進沒有人看過的版本」。
   - merge 期間持有這個變更集的寫入鎖：檢查合併前限制到 push 完成之間，寫入一律等待或拒絕。
   - 改目標分支另外有一個「目標世代」，改目標時加一；核准同時比對寫入序號和目標世代，任何一個不符就拒絕（§3 第 6 點「改目標讓核准全部作廢」）〔推得：D182〕。

## 4. 同步與衝突〔共識：D135〕〔已轉移、待同步：specdesk-spec 590bd16〕

1. **同步**〔共識：D133〕：目標分支前進後，服務把變更集同步到新的目標分支。
   - 沒有衝突的變更照常帶到新的基礎上。沒有衝突的同步不會讓核准作廢：核准針對的是變更集本身的差異，merge 時還會再驗證一次合併後的結果（D127）。
   - **只擋衝突的資源**：衝突的資源標成「衝突中」，Workbench 和 MCP 可以看到雙方的版本；重新撰寫時要以目標分支上的版本為基礎（`expectedRevision`）：寫入衝突中的資源一律要帶目標版本的 `expectedRevision`，沒帶或帶的是我方的舊 revision 都拒絕，並回傳衝突的診斷，確定寫的人讀過目標分支的版本〔共識：D230〕。目標分支已經刪掉那個資源時沒有 revision 可以帶，寫入一律拒絕；要保留時先採用目標分支的版本，再照一般寫入重新建立〔推得：D230〕。變更集的其他資源照常可以寫。所有衝突解完之前不能 merge（D127）。解決衝突算一次寫入，核准會作廢。
2. **衝突以資源為單位處理**〔共識：D176〕：
   - 雙方都改到同一個資源就是衝突，即使改的是不同的行。雙方改成相同的內容時不算衝突，同步和分支合併都適用〔共識：D221〕。已經標成衝突、後來兩邊變成相同內容的，同步時自動解除；不算寫入，核准保留〔共識：D547〕。行層級合併可能產生語法壞掉或不符合 schema 的 JSON，也會讓上游的修改在核准之後悄悄混進已經核准的資源（D133 規定沒有衝突的同步不讓核准作廢）。
   - **同步的做法**：把變更集相對於原本 base 的差異，重新套用到新的 base 上（replay），不把目標分支 merge 進變更集分支；改目標分支（§3 第 6 點）時也一樣，不會帶進舊目標的歷史。
   - **衝突時雙方的版本**：同步前的變更集 head 保留成 Git ref，對方的版本就是新 base 上的內容；兩邊都在 Git 物件裡，服務崩潰或資料庫遺失後仍然找得到。
   - 服務絕對不在檔案裡留下 `<<<<<<<` 衝突標記；這樣的 JSON 根本載入不了。
   - 服務列出衝突的資源，由人指揮自己的 Agent 在新的基礎上重新撰寫。這就是 uiux dogfood 現在「在新 base 上重新撰寫」的做法，改由服務執行。
   - 也可以直接採用目標分支的版本（包括目標分支刪掉了那個資源），同樣算解決衝突、算一次寫入；目標分支刪掉、變更集又要保留時，重新建立那個資源〔推得：D133〕。
3. **提早提示**：同一個資源也在另一個開著的變更集裡被修改時，Workbench 和 MCP 在 merge 之前就提示。只看目標分支相同的變更集；不同目標分支之間的衝突，要到之後分支合併時才看得到〔共識：D547〕。
4. **外部變更**：人會直接 commit repo 裡的其他檔案；這些路徑和 Workspace 不同，不會衝突，最多只是 push 被拒絕後重新 fetch 再試一次（§5）。也可能有人繞過服務直接修改 Workspace 檔案。服務不阻擋（「Git 能做的不做」），而是在 fetch 之後重新驗證，把無效內容標出來。規格 repo 的 CI 應該跑 specdesk 的驗證，相當於 uiux 的 `dogfood:check`。

## 5. 核准與 merge〔共識：D135〕〔已轉移、待同步：specdesk-spec 590bd16〕

1. 核准規則滿足後（D124），由有「merge 變更集」權限的人在 Workbench 執行，或用帶有對應權限的個人 token 透過 API 執行（D85；權限和限制見 [22 核准](22-access-approval.md)）。
2. 步驟：
   1. fetch 目標分支。fetch 因為認證以外的原因失敗（例如網路中斷）時，這次 merge 停止：沒有 push，變更集不變（維持開啟、核准保留，不算 D206 的「退回」），回應只帶失敗的分類（D205），由人重試；已經有一筆結果不明的紀錄時保留紀錄，回應「結果不明」，不說「沒有 merge」〔共識：D244〕。分支合併（§5.1）的 fetch 失敗照同樣的規則處理〔推得：D244〕；只有同一組來源和目標分支的結果不明紀錄算「這次 merge 的紀錄」，同一個目標、其他來源的紀錄不影響回應〔推得：D244〕。認證失敗照 §7 讓專案進入認證失效；
      - 等 fetch 最多 5 分鐘〔共識：D544〕，超過時照同樣的規則停止，分類是 `other`，訊息寫明是等太久。同步和改目標之前的 fetch 也一樣，回 `change_set.git_failed`。
      - 等鎖太久、本機的 git 失敗，或服務正在關閉時也一樣：已經有一筆結果不明的紀錄就回應「結果不明」；git 逾時或被停掉是沒有回答，不能當成「commit 不在目標分支上」而清掉紀錄〔推得：D183、D244〕。
   2. 把變更集同步到最新的目標分支~~，有衝突就停止~~；有衝突就不 merge，和下一步其他沒過的限制一起列出（2026-12-26 由 D547 修訂）；
   3. 檢查合併前的限制；
   4. squash 成一個 commit 寫進目標分支（D86）；
   5. push 到目標分支。push 被拒絕時分兩種〔共識：D183〕：
      - non-fast-forward（例如同時有程式碼 PR merge 進來）：重新 fetch，從步驟 2 再做一次，最多試 3 次〔共識：D547〕；
      - 租約過時（stale info）和 ref 被鎖住也算暫時性的拒絕，和 non-fast-forward 一樣處理，共用次數上限〔共識：D237〕。
      - 權限或分支保護造成的拒絕：停止，回傳診斷碼和設定指引（§2 第 2 點），不重試。認證通過、但沒有寫入權限（HTTPS 的 403 "Permission denied"、唯讀的 deploy key）也算這一種，專案不進入認證失效〔共識：D227〕。
3. merge 產生的 commit 用 trailer 記錄寫入的人、所有核准人、執行 merge 的人和變更集 ID，作為核准的紀錄（格式見 [22 核准](22-access-approval.md) §4.1，D128）。
4. **squash**〔共識：D86〕：變更集內部的 commit 由服務自動產生，對人沒有意義；人審查和核准的單位是整個變更集。所以一次核准對應目標分支上的一個 commit，在平台上 revert 也只要 revert 一個普通 commit。每次寫入的細節留在服務的操作紀錄（D72）。分支合併仍然一律產生 merge commit（§5.1）。
5. **崩潰和不一致**〔共識：D183〕：資料庫和 Git 不一致時以遠端 Git 為準。
   - 服務啟動和每次 fetch 後，比對目標分支上帶 `Specdesk-Change-Set` trailer 的 commit，把對應但還標成開啟的變更集自動標成已 merge，避免 merge 兩次。
     - **merge commit 帶簽章**〔共識：D216〕：比照備份（D210），服務的 merge commit 帶 HMAC 簽章 trailer。只有 `Specdesk-Kind: change-set`、簽章驗得過的 commit 才把變更集標成已 merge；資料庫比遠端舊時也一樣認得出來。驗不過的只是「自稱已 merge」：不關掉變更集，擋住這個變更集的 merge，標出來交給人處理，因為有 push 權限的人可以偽造 trailer，關掉別人的變更集會連帶刪掉備份和 worktree。
       - 解除〔共識：D218〕：建立者或有「merge 變更集」權限的人看過那個 commit，確認它不是這個變更集的 merge 之後，清掉標記、恢復可以 merge，記進操作紀錄；也可以直接放棄變更集。服務記住那個 commit，不再標它〔共識：D548〕。
     - 判斷「push 有沒有落地」以遠端是否含有服務記下的那個 commit 為準；在 push 開始前讀到的遠端狀態不能拿來判定沒有落地〔推得：D183〕。push 帶租約（只在目標分支還是 base 時更新），所以只有在目標分支已經移到不含那個 commit 的地方，或目標分支被刪除時，才算確定沒有落地；目標分支還是 base 時結果不明，紀錄保留、寫入照樣擋住，重按 merge 會再推同一個 commit。第一次 push 被遠端明確拒絕（權限、分支保護、ref 被鎖住等）時，這個 commit 沒有別的 push 在進行，所以算確定沒有落地；重推時被明確拒絕只代表這一次沒有成功，前一次 push 可能還在進行，紀錄保留〔推得：D183〕。重新 clone 之後本機找不到記下的 commit 時，fetch 目標分支會帶回所有祖先，所以目標分支不是 base 就算確定沒有落地；目標分支還是 base 時結果不明，這時推不出同一個 commit，merge 回傳結果不明，不重建新的 commit〔推得：D183〕。重按 merge 的人要有「merge 變更集」權限；核准不重新計算，因為 commit 裡已經記了核准人，結果不明的期間也不能撤回核准〔推得：D183、D212〕。
     - 結果不明的期間可以放棄變更集〔共識：D219〕：內容都在記下的 commit 裡，不會遺失；之後發現那次 merge 其實落地了，改標成已 merge，記進操作紀錄。寫入照樣擋住，所以不會有寫入被吃掉。遠端含有記下的那個 commit 時就算落地，不論簽章驗不驗得過、掃描找不找得到〔推得：D183〕。服務啟動時，有開啟中變更集的專案都先 fetch 一次再判定〔推得：D183、D216〕。
       - 已放棄的變更集的結果不明紀錄沒有期限，保留到有結論為止：目標分支含有記下的 commit 就改成已 merge；目標分支離開 base 或被刪除就清掉紀錄，維持已放棄。專案封存期間不 fetch，所以不判定；刪除專案時一起刪除〔推得：D183、D219〕。
       - Workbench 在變更集清單的標記和詳細頁的橫幅標出「已放棄，merge 結果不明（之後可能變成已 merge）」〔共識：D245〕。
     - **結果不明時資料目錄遺失**〔共識：D541〕：重新 clone 之後不從備份重建這個變更集，等結果確定，不動可能已經進目標分支的內容和核准；這段時間變更集不能用，放棄照舊可以（D219）。確定已經 merge 就標成已 merge，不重建；確定沒有 merge 才照 §3 第 7 點重建，回到草稿、核准作廢（D184）。服務重新啟動之後也一樣。
   - 本機的目標分支 ref 一律重設成遠端的位置；本機 commit 了但沒 push 成功的 merge 視為沒有發生，變更集維持開啟。
   - 交易日誌復原之後補一次 commit，worktree 不留下沒有 commit 的變更。補 commit 前依實際改到的資源推出分類、用寫入者當下的權限重新檢查；寫入者不明或已經沒有權限時，這些變更丟掉並記進操作紀錄，因為作者不明的內容不能進到變更集（22 §1.1）〔推得：D23、D178〕。clone 壞掉時保留下來的 worktree 也照這條規則處理沒有 commit 的變更。
6. Review 歸檔的自動 merge（D74）和分支合併（§5.1）也排進同一個序列化的佇列。
7. **算完後 merge**〔共識：D506〕〔實作：#311〕：影響到的主張還沒算完而不能 merge 時（[11](../domains/11-semantic-spec.md) §6「merge 不等」），Workbench 的按鈕變成「算完後 merge」，由伺服器等。
   - **什麼時候開始等**〔推得：D499、D506〕：按的時候先照一般的 merge 做一次。已經算完就直接 merge；其他合併前的限制沒過就馬上拒絕，不等。這時連不上 Git 主機也馬上回報，不開始等，由按的人再按一次〔共識：D547〕。
   - **等的時候**〔推得：D499〕：不佔鎖、佇列和寫入閘門。誰按的、按的時候的寫入序號和目標世代記在資料庫，所以可以關掉頁面，伺服器重啟之後接著等。一個變更集同時只有一次等待，再按不會多等一次。
   - **內容換了就取消**〔共識：D506〕：寫入序號（D182）不同就不 merge。改目標比照辦理〔推得：D182、D506〕。目標分支前進只是同步，不加寫入序號，照樣等。內容改了、舊的等待還沒取消時又有人按，照目前的內容重新開始等〔共識：D547〕。等的時候變更集被放棄或被別人 merge，等待直接結束，不另外記原因和紀錄〔共識：D547〕。
   - **算完之後**〔推得：D499、D506〕：從頭做一次一般的 merge，照那時的權限、核准和限制檢查，執行 merge 的人是按的人。沒有過就停下來，不再自己試；原因留在變更集上，Workbench 列出來，等人處理之後再按。專案封存、認證失效、檢查沒有結果、push 被拒絕或結果不明時也停。和內容無關的暫時失敗（fetch 失敗、Git 主機這次沒有收、目標分支一直在動）先自己再試，隔 10 秒、30 秒、1 分鐘、3 分鐘、15 分鐘各一次，還是不行才停；每次都重新檢查，中間取消了或內容換了就不 merge。
   - **誰能按、誰能取消**〔推得：D218、D506〕：按的人要有「merge 變更集」權限，而且是登入 Workbench 的人；token 在等的時候可能被撤銷，自動化用 validate 的 `wait` 等到算完再 merge。按的人、建立者和有「merge 變更集」權限的人都能取消，取消之後不會再 merge；取消可以透過 token，包括 Agent token，開始不行〔共識：D547〕。專案封存時不能取消，認證失效時可以，HTTP 和 MCP 相同〔共識：D547〕。開始、取消和停下來都記進操作紀錄。
   - 分支合併（§5.1）還沒有，照舊回應還沒算完，由人再按一次。

### 5.1 分支模型與分支合併〔共識：D83〕

各團隊的分支用法差很多，specdesk 不預設任何一種。

1. **兩種分支**：
   - **長期分支**：團隊在 Workspace 設定登記的分支或樣式，例如 `main`、`2.0`、`develop`、`release/*`。裡面的內容都經過人核准。
   - **變更集分支**：由服務管理。
2. **兩種 merge**：變更集 → 長期分支（§5）；長期分支 → 長期分支，稱為**分支合併**。Workspace 設定用樣式描述兩種 merge 允許的方向（擴充 D28）：

   | 模型 | 變更集可以 merge 到 | 允許的分支合併 |
   | --- | --- | --- |
   | 主幹開發 | `main` | 無 |
   | 版本分支（每個版本一條開發分支，release 時 merge 進 `main` 並打 tag） | `[0-9]*` | 版本分支 → `main` |
   | Git flow | `develop`、`release/*`、`hotfix/*` | `release/*` → `main`、`develop`；`hotfix/*` → `main`、`develop` |
   | GitLab flow | `main` | `main` → `staging` → `production` |

   - **分支樣式的語法**〔共識：D189〕：比照 GitHub ruleset 的 fnmatch 寫法。`*` 符合任意字元但不跨 `/`，`**` 可以跨 `/`，`?` 符合單一字元，`[0-9]` 是字元類別，其餘照字面比對；大小寫有別；比對分支的短名稱（不含 `refs/heads/`）。例如 `[0-9]*` 符合 `2.0`、`10.1`，`release/*` 符合 `release/2.0` 但不符合 `release/2.0/rc`。細節照 GitHub 用的 Ruby `File.fnmatch` 加 `FNM_PATHNAME`，但共識的「`**` 可以跨 `/`」優先：`**` 單獨成一段時符合任意多層（包括零層），所以 `release/**` 符合 `release/a/b`、`**/main` 也符合 `main`；結尾的 `/**` 只符合底下的分支，`release/**` 不符合 `release` 本身（零層會是 `release/`，不是合法的分支名稱；和 Git 的 wildmatch 一致）；`**` 在段落中間時只是兩個 `*`，不跨 `/`；`?` 和字元類別不符合 `/`，`[!…]`、`[^…]` 是反向的字元類別，其他邊界情況照 Ruby；比對要在線性時間內完成〔推得：D189〕。
3. **分支合併**：
   - 由有「分支合併」權限的人在 Workbench 執行，或用個人 token 透過 API 執行（D85、D122）；分支合併沒有作者，所以 D23 不適用，也不套用核准規則（見 [22 核准](22-access-approval.md)）。
   - **外部 commit**〔共識：D180〕：長期分支允許有人直接 push，所以「內容在來源分支已經核准」不一定成立。分支合併時，服務找出來源分支上自 merge base 以來、不是 specdesk 產生（沒有 `Specdesk-Kind` trailer）而且改到 Workspace 資料夾的 commit。有的話改成開合併變更集，這些 commit 改到的資源照核准規則核准，和解衝突時重新撰寫的資源一樣處理。部署文件建議長期分支只開放 bot push。
     - 「specdesk 產生」以簽章判斷〔推得：D180、D216〕：trailer 可以偽造，所以只有 `Specdesk-Kind` 是 `change-set`、`merge-change-set` 或 `archive`，而且簽章驗得過的 commit 才算；只有 trailer、簽章驗不過的都算外部 commit。第 1 階段的 `archive` commit 因此也要帶簽章。平台金鑰遺失或換新平台之後，舊的簽章驗不過，範圍內原本由服務產生的 commit 都會被當成外部 commit，要核准的量會變大（D210、D216 的後果）。
     - merge commit 怎樣算改到 Workspace〔推得：D180、D176、D221〕：每個路徑和這個 merge commit 自己的 parents 的 merge base 比較。只改到的那一邊（或改成相同內容的幾邊）的內容被採用時，等於照資源為單位的合併結果，不算；沒有任何一邊改過、內容也沒變時，不算。其他情況都算改到 Workspace：內容和每一個 parent 都不同、幾邊改成不同內容而 merge 選了其中一邊（等於自己解衝突），或者採用沒有改過的那一邊，丟掉另一邊的修改（等於改回舊版）。有多個 merge base 時，要對每一個都不算才不算。超過兩個 parent 的 merge commit（octopus）一律從嚴：和任何一個 parent 不同的路徑都算改到，因為多加一個 parent 就能把 merge base 拉低。不存在的檔案也當成一個值比較。
     - 簽章驗得過的 `merge-change-set` commit M 在範圍內時，從它來源那一邊的 parent 可以到達、從目的那一邊的 parent 到達不了的 commit，是那個合併變更集當時檢查過的範圍。只有 M 採用了來源那一邊內容的路徑（M 和目的那一邊的 parent 不同），才已經在那個合併變更集核准過，這些路徑不再對那些 commit 找一次；其他路徑照常檢查。M 保留目的那一邊內容的路徑，那個內容不一定核准過（可能是直接 push 進目的分支的），所以 M 本身在這些路徑上照一般 merge commit 的規則檢查；例如 `main` → `staging` → `production` 不會每一段都重新核准同一批外部 commit〔推得：D180、D216〕。
     - 外部 commit 在 specdesk 裡沒有作者，所以 D23 對它不起作用〔推得：D83、D180〕。
   - 合併前的限制一樣適用：merge 之後的結果要通過全部驗證（包括 G1），方向要在允許的清單內。方向讀目的分支上的 Workspace 設定，每次嘗試重新檢查；來源和目的都要是長期分支，而且不是同一條〔推得：D83、D166〕。變更集的目標分支也要是長期分支〔推得：D83〕。
   - **Workspace 以外的檔案**〔共識：D220〕：來源分支上 Workspace 以外的變更照 Git 的 merge 帶過去，不驗證、不需要核准；這些檔案有衝突時拒絕分支合併並附上診斷，由人用一般的 Git 流程解決。「只改到 Workspace 資料夾」只限 specdesk 自己寫入的內容。
   - 目的分支已經含有來源的全部內容時，拒絕分支合併，說明沒有東西可以合併〔共識：D547〕。
   - 分支合併的 push 和變更集一樣帶租約、先記下要推的 commit，結果的判定和崩潰復原照 §5 第 5 點〔推得：D183〕。
   - **有衝突時**，服務開一個**合併變更集**：以目的分支為基礎，併入來源分支，衝突照 §4 以資源為單位處理；解完之後，核准規則只看解衝突時重新撰寫的資源，和外部 commit 改到的資源（D180），再執行 merge（D127）。這些資源也要做影響確認（[22](22-access-approval.md) §3）〔共識：D547〕。
     - 初始狀態〔共識：D222〕：沒有衝突、只因為外部 commit 而開的合併變更集，一開始就是「可以審查」；有衝突時是草稿。
     - 標題和建立者〔共識：D547〕：標題由服務產生，之後可以改，例如「Merge 2.0 into main」，確切的字句不是需求；建立者是執行分支合併的人。
     - 開之前不檢查合併之後的結果，merge 時再檢查，錯誤可以在合併變更集裡修好〔共識：D547〕。
     - 核准範圍〔推得：D127、D180〕：外部 commit 改到的資源，加上在合併變更集裡寫入過的資源。衝突採用目的分支版本的資源不需要核准，內容已經在目的分支上核准過；其他額外的寫入都算重新撰寫，要核准。
     - 來源固定〔推得：D182〕：建立時記下來源的 commit，之後來源再有新的 commit，要另外執行一次分支合併；核准對應的是審查人看過的內容。目的分支前進時照常同步。
     - 同一組來源和目的同時只能有一個開啟中的合併變更集；它開著時，同一組的分支合併回傳診斷，指向那個合併變更集。合併變更集不能改目標分支〔推得：D83、D182〕。
     - 備份〔推得：D128、D184〕：合併變更集的備份 commit 另外帶 `Specdesk-Source` 和 `Specdesk-Source-Commit`，來源 commit 也是備份 commit 的 parent 之一；還原之後仍然是合併變更集，merge 時照樣產生兩個 parent 的 merge commit。
     - 還原合併變更集〔推得：D83、D209、D210〕：來源 commit 決定哪些內容不需要核准，所以只有簽章驗得過的備份能還原成合併變更集；驗不過的是外來的，不能還原，要重新執行分支合併。還原要有「分支合併」權限，和開合併變更集相同；這是不能授予 Agent token 的權限，所以 MCP 不提供還原合併變更集，帶這個權限的個人 token 也要透過 API 或在 Workbench 執行（[22](22-access-approval.md) §2）。外部 commit 以目前的目的分支重新計算。
       - 還原之後用內容判斷哪些資源要核准〔共識：D548〕：和自動合併的結果不同的就要。備份格式不用改，也不怕漏記。
       - 只有「分支合併」權限、沒有任何分類撰寫權限的人，也能列出合併變更集的備份，否則能還原卻看不到〔推得：D83〕。
     - 內容遺失〔推得：D208〕：合併變更集的內容回到目的分支的版本（D208，沒有任何備份）之後不能 merge，因為 merge 會把來源記成已經合併，卻沒有帶上它的 Workspace 變更；只能放棄，再重新執行一次分支合併。從比較舊的備份還原、只少了最後幾次寫入時，內容裡仍然有來源的變更，照常核准之後可以 merge。
   - 一律產生 merge commit，不 squash，保留兩邊的歷史，之後再合併時不會重複出現同樣的衝突。trailer 記錄執行人和來源分支（`Specdesk-Kind: branch-merge`，D128）。
4. **預設目標分支**：新變更集的預設目標由 Workspace 設定，例如版本分支的流程每開一個新版本就改成新的版本分支。
5. **建立長期分支**：有「建立長期分支」權限（`branch.create`，D180）的人可以在 Workbench 從某個長期分支或 tag 建立（例如從 `main` 開出 `2.1`）；直接在平台上建也可以，服務 fetch 之後就看得到。specdesk 不刪除長期分支。新分支的名稱要符合長期分支的樣式；從 tag 建立時，tag 指到的 commit 要在某條長期分支的歷史裡，維持「長期分支的內容都經過核准」；分支已經存在時拒絕〔推得：D83〕。
6. **release tag**（D71）可以建在任何長期分支上，不限 `main`（見 [28](28-release-snapshot.md)）。
7. **歸檔分支**：Review 歸檔 merge 到 Workspace 設定的歸檔分支（修訂 D74，見 [27 審查](27-review.md) §4）。

## 6. 團隊常見情境的對照〔共識：D135〕

| 情境 | 怎麼處理 |
| --- | --- |
| 不同人或不同 Agent 同時做不同主題 | 各自開變更集 |
| 多人在同一個變更集裡同時寫 | 同一個 worktree，用各資源的 revision CAS 處理 |
| 兩個變更集改到同一個資源 | 先 merge 的成功；後一個在同步時列出衝突資源，重新撰寫 |
| 變更集開很久，和目標分支越差越遠 | 目標分支前進時自動同步，有衝突才擋下 |
| 主幹開發下的 hotfix | 從 `main` 開一個小變更集，很快 merge，不受其他變更集影響 |
| 版本分支（MR 合併進版本分支，release 時 merge 進 `main` 並打 tag） | 變更集以版本分支為目標；release 時執行分支合併，再在 `main` 上建立 tag（§5.1） |
| release 分支是舊 schema | 先在那個分支執行「升級 Workspace」的變更集（D62，見 [28](28-release-snapshot.md)） |
| release 分支或 Git flow 下的 hotfix | 變更集以 `release/x.y` 為目標分支；之後要帶回 `develop` 時，由人執行分支合併（§5.1），衝突同樣以資源為單位處理 |
| 功能延到下一個版本 | 變更集改目標分支（§3 第 6 點） |
| hotfix 同時要改程式碼和規格 | 本來就在兩個 repo：規格由 specdesk merge 進規格 repo，程式碼走產品 repo 的 PR，程式碼 PR 引用規格的 commit |
| 已 merge 的變更要 revert | 在平台上 revert 那個 squash commit（D86），對服務來說是外部變更，fetch 之後重新驗證 |
| 服務的資料目錄遺失 | 專案的連線設定和認證都在資料庫裡（D120），服務自動重新 clone，再從遠端備份還原還沒 merge 的變更集（D87）；merge 結果不明的等結果確定再還原（D541，§5 第 5 點）。使用 SQLite 時資料庫也在資料目錄裡，要靠資料目錄的備份。clone 壞掉但變更集的 worktree 還在時，worktree 先搬到旁邊保留；它的 Workspace 內容和重建結果不同時，以它自己的 base 算出差異，當成比備份新的內容 replay 進重建的變更集，並在操作紀錄標明〔推得：D87〕。資料目錄和資料庫來自不同時間的備份時，以遠端 Git 和兩邊較新的一方為準：本機的 ref 比資料庫記的 head 舊時不倒退，改從遠端備份重建，找不到就照 D208 標明丟失；資料庫裡沒有的變更集，worktree 和 ref 搬到旁邊保留，不直接刪掉〔推得：D87，§5 第 5 點〕。資料庫比本機的 ref 舊時照 Git 補齊；資料庫不知道的寫入，寫入者和分類照內部 commit 寫的補進寫入紀錄，沒有備份過的也補得到（D543，格式見 [22](22-access-approval.md) §4.1）。只讀服務自己的變更集 ref，不讀遠端的 ref，有 push 權限的人改得到遠端的。以前的版本留下的 commit 沒有寫寫入者：本機最後一個備份裡有資料庫不知道的寫入時，備份列出的寫入者都標成不知道寫過哪些分類（D541）；備份裡也沒有的就查不出來，在操作紀錄標明，這個人可能可以核准自己寫的〔共識：D543〕。資料庫比較舊、clone 又壞掉、寫入也還沒備份時，內容從保留的 worktree 救回來，但是寫入者查不出來，同樣可能可以核准自己寫的：內部 commit 跟著 clone 一起遺失，worktree 只有檔案，也看不出資料庫漏了寫入。三件事要同時發生，所以照舊採用那份內容，不為它擋住所有只是 clone 壞掉的情況〔共識：D543〕。資料庫不知道哪些寫入，看 commit 是不是資料庫記得的 head 的祖先，不比寫入序號：資料庫還原過，序號可能重複〔推得：D543〕。補齊之後，寫入序號從本機最後一個備份的接下去〔推得：D541、D210〕。遠端有服務自己推過、比較新的備份，本機也有之後的寫入時，以遠端為準，本機的寫入搬到旁邊保留並照 D208 標明丟失，由人決定；保留的 worktree 分不出哪些寫入 commit 過時，整個差異照中斷寫入的規則重新檢查權限（§5 第 5 點）〔推得：D87、D208〕 |
| 主題 B 依賴尚未 merge 的主題 A | 第一版不支援疊加，見 §3 第 5 點 |
| 改了上游，影響到別人負責的下游（例如 PM 改 Rule，UX 的 View 引用它） | 改動者撰寫時就看得到 Impact；有權限就一起改下游，照核准規則；沒改的下游開影響確認串，下游需要調整時把修改寫進同一個變更集，確認結果只有「沒有影響」和「已調整完畢」（D147–D149、D151，見 [27](27-review.md) §3.1） |

## 7. 認證與身分〔共識：D27、D119、D171〕

1. **憑證種類**：

   | 種類 | 做法 | 注意 |
   | --- | --- | --- |
   | 服務產生的 SSH 金鑰（建議） | 每個專案各產生一組 ed25519 金鑰對，私鑰加密後存在平台資料庫（D120），從不離開服務；Workbench 顯示公鑰 | 金鑰輪替要人手動處理 |
   | 匯入既有的 SSH 私鑰 | 專案管理者在 Workbench 貼上或上傳私鑰；第一版只接受沒有 passphrase 的 key | Workbench 要明確警告：這把 key 可能能存取帳號下的所有 repo；服務被入侵時整個帳號都會暴露；想停用 specdesk 的存取，就得把其他地方用的同一把 key 一起換掉 |
   | HTTPS token | 綁定 GitHub fine-grained token 或 GitLab project access token | 會過期，設定時由人填入到期日，到期前 14 天開始提醒專案管理者〔共識：D226〕；GitHub 的 PAT 綁定某個人的帳號 |

2. **公鑰在平台上怎麼註冊**：specdesk 不區分，由團隊決定。部署文件說明各自的取捨：

   | 註冊方式 | 權限範圍 | 和個人帳號的關係 |
   | --- | --- | --- |
   | repo 的 deploy key | 只有這個 repo | GitHub 不綁定個人帳號；GitLab 的 deploy key 屬於建立者，建立者被封鎖或移除時就失效（[GitLab Docs: Deploy keys](https://docs.gitlab.com/user/project/deploy_keys/)） |
   | 掛在某個人的帳號 | 那個人能存取的所有 repo | 用那個人的權限 push：他能 push 到受保護分支，specdesk 就能；他離開團隊時要換掉 |
   | 掛在專用的機器帳號 | 機器帳號被授權的 repo | 不受成員異動影響，但要多管理一個帳號 |

- 匯入有 passphrase 的 SSH 私鑰第一版不支援，列入 [backlog](../backlog.md)。
- ~~**不做 GitHub App**（D27）~~：2026-11-20 改列 [backlog](../backlog.md)（D119）。平台集中管理很多 repo 時，一個 App 涵蓋多個 repo 確實比較方便；但 installation token 每小時要用 App 的私鑰呼叫一次 GitHub API 換發，違反「只用 git」的原則，而且 GitLab 沒有對應的機制。第一版維持 SSH 金鑰或 HTTPS token。
- **認證失效**：fetch 或 push 因為認證失敗時，專案顯示「認證失效」，通知專案管理者，寫入暫停，直到重新設定。
  - 已經 clone 的專案，fetch 或 push 回應找不到 repo（GitHub 對撤銷的 token 常回 404），或主機金鑰改變，也算認證失效；網路斷線這類暫時性錯誤只記錄、繼續重試〔共識：D202〕。
  - 資料庫裡的認證用目前和舊的金鑰都解不開時，也算認證失效，由專案管理者重新設定認證〔推得：D119、D187〕。
- 認證不進 repo，也不寫進 log。
- Git author 用 bot 身分；參與的人用 trailer 標註（見 [22 核准](22-access-approval.md)）。

### 7.1 各平台的授權機制〔共識：D119；查證日 2026-11-20〕

兩個平台通用、又能做到「只屬於一個 repo、不綁個人、能推受保護分支」的機制，只有 **SSH deploy key**：GitHub 沒有 HTTPS 的 deploy token，GitLab 的 deploy token 只有 `read_repository`，不能 push。

| 平台 | 機制 | 傳輸 | 綁定個人 | 推受保護分支 | 要呼叫 API | 備註 |
| --- | --- | --- | --- | --- | --- | --- |
| GitHub | deploy key（write） | SSH | 否 | ruleset 可以把 deploy key 設為 bypass 對象；classic 分支保護下和管理員同樣對待，跟著 `enforce_admins`（見下方實測結果第 2、3 點） | 否 | 一把 key 只能用在一個 repo；沒有到期日（[GitHub Docs: Deploy keys](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/managing-deploy-keys)、[REST: rules](https://docs.github.com/en/rest/repos/rules)） |
| GitHub | fine-grained PAT | HTTPS | 是 | 以那個人的身分 | 否 | 組織可以限制最長效期、要求核准（[GitHub Docs: PAT policy](https://docs.github.com/en/organizations/managing-programmatic-access-to-your-organization/setting-a-personal-access-token-policy-for-your-organization)） |
| GitHub | GitHub App | HTTPS | 否 | ruleset 和 classic 的推送名單都能加入 | 是，每小時換發 | backlog（[GitHub Docs: installation token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation)） |
| GitLab | deploy key（write） | SSH | 有建立者，建立者被封鎖時 key 失效 | 可以加進「Allowed to push and merge」 | 否 | 文件建議由 service account 建立（[GitLab Docs: Deploy keys](https://docs.gitlab.com/user/project/deploy_keys/)） |
| GitLab | deploy token | HTTPS | 否 | 不能 push | 否 | 不適用（[GitLab Docs: Deploy tokens](https://docs.gitlab.com/user/project/deploy_tokens/)） |
| GitLab | project access token | HTTPS | 否（bot user） | 用 Maintainer 角色能推預設的保護分支 | 建立和輪替要；git 操作不需要 | 一定有到期日，預設上限 365 天；gitlab.com 需要 Premium 以上（[GitLab Docs: Project access tokens](https://docs.gitlab.com/user/project/settings/project_access_tokens/)） |

**部署文件建議的設定**：

- GitHub：specdesk 產生的 SSH 金鑰註冊成 deploy key（write），再加進 ruleset 的 bypass 名單。
- GitLab 自架版：project access token（HTTPS，Maintainer），或由 service account 建立的 deploy key。
- gitlab.com 的 Free 方案：由 service account 建立的 deploy key。
- 企業網路擋 22 port 時，GitHub 可以用 `ssh.github.com:443`，gitlab.com 可以用 `altssh.gitlab.com:443`。

**必須實測的項目**（第 0 階段）：

1. 自訂 ref `refs/specdesk/...` 在 github.com、GHES、gitlab.com、GitLab 自架版會不會被接受（不接受時用 D87 的分支退回做法）。
2. GitHub classic 分支保護下，deploy key 能不能 push 到受保護分支。
3. github.com 的 ruleset 介面有沒有 deploy key 這個 bypass 選項（官方文件原始碼裡這一行只在 GHES 版本顯示；REST API 有列出 `DeployKey`）。
4. 用 deploy key 或 token 推 tag，會不會觸發 GitHub Actions 和 GitLab CI 的 tag pipeline（兩邊文件都沒有逐字寫明）。
5. GitLab 的 bot user 能不能個別加進受保護分支的推送名單。

**實測結果**〔背景：2026-12-02，#21；github.com（Free 方案的個人帳號）、GitLab CE 19.6.2 自架版（Free）〕：

1. 自訂 ref：github.com 和 GitLab 自架版都接受（`backupRefKind: ref`，SSH deploy key 和 HTTPS token 都一樣）。GHES、gitlab.com 未測。
2. classic 分支保護：write deploy key 和管理員同樣對待。「Include administrators」（`enforce_admins`）關閉時 deploy key 可以直接推受保護分支；打開時被擋（GH006）。沒有把 deploy key 個別列為例外的選項。
3. ruleset：REST API 在 github.com 可以把 `DeployKey` 設成 bypass（`bypass_mode: always`），設定後 deploy key 的 merge 推得上去；網頁介面有沒有這個選項未確認。private repo 在 Free 方案不能用 ruleset 和分支保護。
4. tag 觸發 CI：用 deploy key 或 token 推 tag，GitHub Actions 和 GitLab CI 的 tag pipeline 都會觸發（GitHub Actions 的觸發者顯示 deploy key 所屬帳號，GitLab 顯示 deploy key 的建立者或 project bot）。tag 是用 git 直接推的；specdesk 推 tag 要到第 6 階段的 release 快照才有。
5. GitLab 推送名單：deploy key 可以個別加進「Allowed to push and merge」（要用 POST，CE 的 PATCH 會忽略 `allowed_to_push`）；project access token 的 bot user 在 Free 方案不能個別加入（API 回 201 但設定被忽略），只能靠 Maintainer 角色。
- 其他觀察：GitLab 的 deploy key 綁著建立者的專案權限，project 搬到建立者不是成員的 group 之後所有 push 都被拒；GitHub 撤銷的 fine-grained PAT 回 401（git 訊息是 "Invalid username or token"），不是 404；`SSL_CERT_FILE` 在 macOS 的 Homebrew git 2.51 上對 git 沒有作用，部署時以 `GIT_SSL_CAINFO` 指定 CA 為準（Linux 未測）。

## 8. GitHub／GitLab 的其他用途〔共識：D163〕

- **定位**〔共識：D119〕：Git 平台只負責兩件事：規格 repo 的存放區，以及 release 快照的 CI。specdesk push tag 觸發 CI，快照由 CI 存成 Release asset（見 [28](28-release-snapshot.md) §5）。
- `prepare_work_items` 只產生 Issue 草稿，內容是：目標、規格 ID、`contextId`、`gitCommit`、驗收摘要。不複製完整規格。
- 建立 Issue：由人指揮自己的 Agent，用官方的 GitHub MCP 或 GitLab MCP 建立。specdesk 不呼叫平台 API。
- 工作分配、進度、CI 仍然在平台上，specdesk 不管理。

## 9. 問題紀錄

1. ~~**merge 的方式**~~：變更集 squash 成一個 commit（D86，見 §5）。
2. ~~**尚未 merge 的變更集要不要 push 到遠端備份**~~：要（D87，見 §3）。
3. ~~**Review 留言存在哪裡**~~：進行中存在資料庫，定案後定期自動歸檔進 Git（D73、D74，見 [27 審查](27-review.md)）。
4. ~~**signed commits**~~：第一版不做，列入 [backlog](../backlog.md)。如果分支規則要求簽章，Git 支援用 SSH 金鑰簽章，可以拿同一把 deploy key 簽 merge commit。
5. ~~**大型 repo**~~：規格 repo 不含產品程式碼（D70），體積不是問題。
