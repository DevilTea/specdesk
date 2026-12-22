# 協作和檔案儲存（`collab`）：現有格式寫不寫得出來

狀態：完成（單一 agent 判讀，沒有獨立複核，也沒有把 Rule 寫成模型來跑）

- 共 113 條，來自 27 頁官方文件。112 條判得出是不是寫得出來：A 61 條（54%）、P 22 條（20%）、B 29 條（26%）。另有 U 1 條。
- 最常見的缺口是 `list-edit` 15 條、`recursion` 12 條、`order` 11 條。
- 權限繼承幾乎整組卡在 `recursion`；版本保留卡在「依順序挑出幾筆，再從清單移除」。

## 來源

都在 2026-12-22 直接抓取。

| 代號 | 文件 |
| --- | --- |
| S1 | [Google Drive API：分享檔案、資料夾和雲端硬碟](https://developers.google.com/workspace/drive/api/guides/manage-sharing) |
| S2 | [Google Drive API：受限和擴展存取的資料夾](https://developers.google.com/workspace/drive/api/guides/limited-expansive-access) |
| S3 | [Google Drive API：管理檔案版本](https://developers.google.com/workspace/drive/api/guides/manage-revisions) |
| S4 | [Google Drive 說明：分享和管理存取權](https://support.google.com/drive/answer/7166529?hl=en) |
| S5 | [Google Drive 說明：活動和檔案版本](https://support.google.com/drive/answer/2409045?hl=en) |
| S6 | [Google Drive 說明：刪除檔案](https://support.google.com/drive/answer/2375102?hl=en) |
| S7 | [Google Workspace 學習中心：共用雲端硬碟的限制](https://support.google.com/a/users/answer/7338880?hl=en) |
| S8 | [GitHub Docs：受保護的分支](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches) |
| S9 | [GitHub Docs：code owner](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners) |
| S10 | [GitHub Docs：team](https://docs.github.com/en/organizations/organizing-members-into-teams/about-teams) |
| S11 | [GitHub Docs：team 的審查指派](https://docs.github.com/en/organizations/organizing-members-into-teams/managing-code-review-settings-for-your-team) |
| S12 | [GitHub Docs：通知](https://docs.github.com/en/subscriptions-and-notifications/concepts/about-notifications) |
| S13 | [GitHub Docs：還原刪除的 repository](https://docs.github.com/en/repositories/creating-and-managing-repositories/restoring-a-deleted-repository) |
| S14 | [GitLab Docs：專案成員](https://docs.gitlab.com/user/project/members/) |
| S15 | [GitLab Docs：分享專案和群組](https://docs.gitlab.com/user/project/members/sharing_projects_groups/) |
| S16 | [GitLab Docs：角色和權限](https://docs.gitlab.com/user/permissions/) |
| S17 | [GitLab Docs：檔案鎖定](https://docs.gitlab.com/user/project/file_lock/) |
| S18 | [GitLab Docs：通知信](https://docs.gitlab.com/user/profile/notifications/) |
| S19 | [Microsoft Learn：SharePoint 版本歷史的上限](https://learn.microsoft.com/en-us/sharepoint/document-library-version-history-limits) |
| S20 | [Microsoft Learn：SharePoint 權限繼承](https://learn.microsoft.com/en-us/sharepoint/what-is-permissions-inheritance) |
| S21 | [Dropbox Help：衝突副本](https://help.dropbox.com/organize/conflicted-copy) |
| S22 | [Dropbox Help：分享連結的權限](https://help.dropbox.com/share/set-link-permissions) |
| S23 | [Dropbox Help：版本歷史](https://help.dropbox.com/delete-restore/version-history-overview) |
| S24 | [Nextcloud 使用手冊：版本控制](https://docs.nextcloud.com/server/latest/user_manual/en/files/version_control.html) |
| S25 | [Nextcloud 使用手冊：刪除的檔案](https://docs.nextcloud.com/server/latest/user_manual/en/files/deleted_file_management.html) |
| S26 | [Syncthing 文件：同步的運作](https://docs.syncthing.net/users/syncing.html) |
| S27 | [Syncthing 文件：檔案版本](https://docs.syncthing.net/users/versioning.html) |

## 規則

分類和代碼照 `brief.md`：A 寫得出來、P 部分寫得出來、B 寫不出來、U 不確定。A 的代碼是用到的格式，P 和 B 的代碼是缺口。這個領域沒有現成的規格，每條 A 都要先補名詞和操作；只有還要補清單名詞的才標 `needs-nouns`。

### 權限繼承和階層

| 編號 | Rule | 來源和原文 | 分類 | 代碼 | 理由 |
| --- | --- | --- | --- | --- | --- |
| 1 | 子項目的有效權限包含它所有上層資料夾給的權限 | [S1](https://developers.google.com/workspace/drive/api/guides/manage-sharing) `automatically inherit permissions from their parent folder` | B | `recursion` | 要沿上層一路往上收集權限，層數不固定；`follow` 只能走寫死的幾步 |
| 2 | 不能在子項目移除或降低繼承來的角色，要到原本給權限的上層改 | [S1](https://developers.google.com/workspace/drive/api/guides/manage-sharing) `You cannot remove or reduce an inherited permission` | A | `operation`、`predicate` | 上層算出的有效角色當輸入（怎麼算是上一條），新角色比它低就回失敗；needs-nouns |
| 3 | 使用者有共用雲端硬碟成員的角色，又在單一檔案拿到更高的角色時，有效角色是較高的那個 | [S1](https://developers.google.com/workspace/drive/api/guides/manage-sharing) `the new permission becomes the effective role` | A | `table` | 兩個 enum 角色的組合可以列完 |
| 4 | 項目移到新的上層資料夾後，它和所有子孫改套用新上層的權限 | [S1](https://developers.google.com/workspace/drive/api/guides/manage-sharing) `applies the new parent's permissions to the item and its children` | B | `recursion` | 效果要算到整棵子樹；`map` 可以改每一筆，但判斷不了哪幾筆是子孫 |
| 5 | 受限資料夾只有 owner、organizer 和直接加入的人打得開；只有繼承權限的人看得到但打不開 | [S2](https://developers.google.com/workspace/drive/api/guides/limited-expansive-access) `can see the restricted folder in Drive but can't open it` | A | `table` | 角色、是否直接加入、是否受限的有限組合 |
| 6 | 只有 owner、organizer 可以開關受限存取；`writersCanShare` 為 true 時 writer 也可以 | [S2](https://developers.google.com/workspace/drive/api/guides/limited-expansive-access) `only the owner role in My Drive and the organizer role` | A | `operation`、`table` | 操作的 permission，角色乘上一個設定 |
| 7 | 在我的雲端硬碟刪除整個資料夾階層時，裡面由別人擁有的受限資料夾移回各自擁有者那裡 | [S2](https://developers.google.com/workspace/drive/api/guides/limited-expansive-access) `these folders move to the owner's My Drive` | B | `recursion`、`list-edit` | 要找出子樹裡的受限資料夾，其餘子孫一起刪 |
| 8 | SharePoint 的子項目中斷繼承時，先複製一份上層當時的權限，之後的修改不影響上層 | [S20](https://learn.microsoft.com/en-us/sharepoint/what-is-permissions-inheritance) `the child starts with a copy of the parent's permissions` | P | `list-edit` | 「不影響上層」用 `changes` 寫得出來；複製權限要在子項目的權限清單新增好幾筆 |
| 9 | 上層項目分享或停止分享時，變更一次推到所有子項目，已中斷繼承的也包括 | [S20](https://learn.microsoft.com/en-us/sharepoint/what-is-permissions-inheritance) `a one-time push down of that permission addition or removal` | B | `recursion`、`list-edit` | 子孫的範圍和每個子孫的權限清單增減都寫不出來 |
| 10 | 子 team 繼承上層 team 對 repository 的權限 | [S10](https://docs.github.com/en/organizations/organizing-members-into-teams/about-teams) `Child teams inherit the parent's access permissions` | B | `recursion` | 文件的例子有四層，層數不固定 |
| 11 | 提到上層 team 時子 team 的成員也收到通知；提到最底層的 team 只通知它自己 | [S10](https://docs.github.com/en/organizations/organizing-members-into-teams/about-teams) `Members of child teams also receive notifications` | B | `recursion`、`emit` | 收件人是整棵子樹的成員 |
| 12 | 祕密 team 不能有上層，也不能有子 team | [S10](https://docs.github.com/en/organizations/organizing-members-into-teams/about-teams) `Secret teams cannot be nested under parent teams` | A | `operation`、`ref` | 設定上層的條件看兩邊是不是祕密；needs-nouns |
| 13 | 一個 team 最多一個上層 team | [S10](https://docs.github.com/en/organizations/organizing-members-into-teams/about-teams) `each child team only has one parent team` | P | `null` | 單一的 `ref` 欄位就是最多一個；最上層的 team 沒有上層，`ref` 不能留空 |
| 14 | 開了「不能分享到階層外」時，被邀請的群組要在專案所屬的頂層群組裡 | [S15](https://docs.gitlab.com/user/project/members/sharing_projects_groups/) `the invited group or subgroup must be in the project's namespace` | P | `recursion` | 兩邊的頂層群組相同就通過，寫得出來；頂層群組要往上走到底才算得出來 |
| 15 | 目錄裡已經有鎖定的檔案或目錄時，不能鎖定這個目錄 | [S17](https://docs.gitlab.com/user/project/file_lock/) `You cannot lock a directory if a file or directory inside it is already locked` | B | `recursion` | 條件是子孫裡有沒有鎖定的項目 |
| 16 | 上層目錄被鎖定時，不能解鎖這個目錄 | [S17](https://docs.gitlab.com/user/project/file_lock/) `You cannot unlock a directory if a parent directory is locked` | B | `recursion` | 條件是祖先裡有沒有鎖定的；只看直接上層的話 `follow` 寫得出來，原文沒說死 |
| 17 | 共用雲端硬碟的資料夾最多 100 層 | [S7](https://support.google.com/a/users/answer/7338880?hl=en) `up to 100 levels of nested folders` | P | `recursion` | 新增資料夾時用上層的深度加一寫得出來；搬移整棵子樹要知道子樹的高度 |

### 分享和連結

| 編號 | Rule | 來源和原文 | 分類 | 代碼 | 理由 |
| --- | --- | --- | --- | --- | --- |
| 18 | 新增權限時，在項目的存取清單加一筆 | [S1](https://developers.google.com/workspace/drive/api/guides/manage-sharing) `adds a new ACL entry to the item` | B | `list-edit` | `effect` 只能改清單既有項目的欄位 |
| 19 | 權限撤銷或到期時，把這個人從存取清單移除 | [S1](https://developers.google.com/workspace/drive/api/guides/manage-sharing) `the user is removed from the ACL` | B | `list-edit` | 要移除一筆；改成每筆帶「已撤銷」欄位就寫得出來，但那是改資料模型 |
| 20 | 權限撤銷或到期後，再開連結會被拒絕 | [S1](https://developers.google.com/workspace/drive/api/guides/manage-sharing) `If the user attempts to visit the link again, Drive denies access` | A | `operation`、`time` | 條件是撤銷旗標和 `now ≥ expiresAt` |
| 21 | writer 可以分享；`writersCanShare` 為 false 時只有 owner 可以 | [S1](https://developers.google.com/workspace/drive/api/guides/manage-sharing) `Requires owner if writersCanShare=false` | A | `operation`、`table` | 角色乘上設定 |
| 22 | 權限期限只能設在 user 和 group，不能設在 domain 或 anyone | [S1](https://developers.google.com/workspace/drive/api/guides/manage-sharing) `Can only be set on user and group permissions` | A | `operation`、`predicate` | enum 的條件加失敗結果 |
| 23 | 期限要在未來，最長一年 | [S1](https://developers.google.com/workspace/drive/api/guides/manage-sharing) `Time must be in the future, up to a maximum of one year` | P | `calendar` | 「在未來」寫得出來；`duration` 不收年，寫成 365 天在閏年會差一天 |
| 24 | 資料夾的暫時權限只能是 reader | [S1](https://developers.google.com/workspace/drive/api/guides/manage-sharing) `temporary access is only supported with the reader role` | A | `operation`、`predicate` | 三個純量欄位的條件 |
| 25 | 更新權限時，請求沒列的欄位保留原值 | [S1](https://developers.google.com/workspace/drive/api/guides/manage-sharing) `Any fields not included in the request retain their existing values` | P | `null` | 保留原值用 `changes` 和 `if` 寫得出來；參數沒有「沒給」這個值，要替每個欄位多加一個 boolean |
| 26 | 同一個項目的權限不能同時修改，否則後寫的可能靜靜蓋掉前一筆 | [S1](https://developers.google.com/workspace/drive/api/guides/manage-sharing) `Concurrent permission modifications on the same file, folder, or shared drive` | B | `concurrency` | 模型一次只算一個操作，寫不出兩個請求交錯 |
| 27 | 共用雲端硬碟裡的檔案最多直接分享給 100 個群組 | [S7](https://support.google.com/a/users/answer/7338880?hl=en) `directly shared with a maximum of 100 groups` | A | `operation`、`formula` | `count` 加上限；needs-nouns |
| 28 | 共用雲端硬碟最多 600 個成員，其中群組最多 100 個 | [S7](https://support.google.com/a/users/answer/7338880?hl=en) `a maximum of 100 members can be groups` | A | `operation`、`formula` | 兩個 `count`；needs-nouns |
| 29 | 同一個人屬於好幾個成員群組時，在個人總數裡只算一次 | [S7](https://support.google.com/a/users/answer/7338880?hl=en) `they only count as one individual` | B | `open-set`、`nested-quant` | 要數不重複的人：成員 ID 的聯集不能用 `set`；改成逐人數「至少屬於一個群組」又是巢狀 |
| 30 | 透過超過 2,500 人的多個群組分享時，先加入的 2,500 人看得到，之後的預設隱藏 | [S7](https://support.google.com/a/users/answer/7338880?hl=en) `they were added beyond the 2500 limit` | B | `order` | 依加入順序取前 2,500 人 |
| 31 | 分享給聊天室的檔案，之後才加入聊天室的人自動有權限 | [S4](https://support.google.com/drive/answer/7166529?hl=en) `People who join the space later will automatically gain access` | A | `predicate`、`ref` | 權限由目前的成員清單用 `exists` 算出，不另外存；needs-nouns |
| 32 | 連結設了密碼時，要輸入正確的密碼才看得到內容 | [S22](https://help.dropbox.com/share/set-link-permissions) `they'll need the password to see its contents` | A | `operation`、`predicate` | `text` 的相等比較，或一個 boolean |
| 33 | 連結的密碼和限制只管透過連結進來的人，直接加入的人維持原本的權限 | [S22](https://help.dropbox.com/share/set-link-permissions) `keeps their existing permissions` | A | `table` | 是否直接加入、是否通過連結限制的組合 |
| 34 | 連結在選定日期的晚上 11:59 到期，依設定者的時區 | [S22](https://help.dropbox.com/share/set-link-permissions) `The shared link expires at 11:59 pm on the day you choose` | B | `calendar` | 到期時間要從日期和時區算出來，沒有型別也沒有運算 |
| 35 | 連結到期後停用，改到期日可以重新啟用 | [S22](https://help.dropbox.com/share/set-link-permissions) `you can re-enable it by editing the expiration date` | A | `lifecycle`、`operation`、`time` | 到期和重新啟用是轉移，新日期是 `effect` |
| 36 | 檔案類型不支援預覽時，不能關閉下載 | [S22](https://help.dropbox.com/share/set-link-permissions) `For these files, downloads can't be disabled` | A | `operation`、`predicate` | boolean 條件加失敗結果 |

### 群組成員和角色

| 編號 | Rule | 來源和原文 | 分類 | 代碼 | 理由 |
| --- | --- | --- | --- | --- | --- |
| 37 | 使用者在群組和專案有不同角色時，用最高的那個 | [S16](https://docs.gitlab.com/user/permissions/) `permissions for their highest role` | A | `predicate`、`table` | 角色是固定的 enum，由高到低各寫一個 `exists` 再用 `first` 的表；needs-nouns |
| 38 | 整個群組被邀請時，成員的角色是原角色和邀請上限中較低的 | [S15](https://docs.gitlab.com/user/project/members/sharing_projects_groups/) `Invited members keep the lower of these two roles` | A | `table` | 兩個 enum 角色的組合 |
| 39 | 邀請群組到另一個群組時，只有直接成員得到存取權 | [S15](https://docs.gitlab.com/user/project/members/sharing_projects_groups/) `Only direct members of the invited group get access to the shared group` | A | `predicate` | 成員種類是欄位，用 `exists` 判斷；needs-nouns |
| 40 | 從別的專案匯入成員時，只匯入直接成員 | [S14](https://docs.gitlab.com/user/project/members/) `Only direct members of a project are imported` | P | `list-edit` | 挑選條件寫得出來；匯入要在成員清單新增好幾筆 |
| 41 | 匯入者是 Maintainer 時，來源專案的 Owner 以 Maintainer 匯入；匯入者是 Owner 時保持 Owner | [S14](https://docs.gitlab.com/user/project/members/) `are imported with the Maintainer role` | A | `table` | 兩個 enum 決定匯入後的角色 |
| 42 | 移除 Owner 需要 Owner 角色；移除其他成員，Maintainer 或 Owner 都可以 | [S14](https://docs.gitlab.com/user/project/members/) `The Owner role when removing a member with the Owner role` | A | `operation`、`table` | permission 的角色矩陣 |
| 43 | Maintainer 不能核准 Owner 角色的存取申請 | [S14](https://docs.gitlab.com/user/project/members/) `Project Maintainers cannot approve Owner role access requests` | A | `operation`、`table` | 角色乘上申請的角色 |
| 44 | 關閉存取申請後擋掉新的申請，已經送出的仍可核准或拒絕 | [S14](https://docs.gitlab.com/user/project/members/) `Existing pending requests are not removed` | A | `operation`、`lifecycle` | 設定只出現在「申請」的條件，不在「核准」的條件，也不列進 `changes` |
| 45 | 存取申請最多通知十位最近活躍的 Maintainer 或 Owner | [S14](https://docs.gitlab.com/user/project/members/) `Up to ten project Maintainers or Owners are notified` | B | `order`、`emit` | 依最近活躍排序取前十位，結果是收件人清單 |
| 46 | 專案沒有直接的 Owner、Maintainer 時，改通知上層群組最近活躍的 Owner | [S14](https://docs.gitlab.com/user/project/members/) `the most recently active Owners of the project's parent group` | P | `order`、`emit` | 後備條件用 `exists` 寫得出來；挑最近活躍的人和收件人清單寫不出來 |
| 47 | 邀請沒被接受時，在第 2、5、10 天寄提醒 | [S14](https://docs.gitlab.com/user/project/members/) `GitLab sends reminder emails two, five, and ten days later` | P | `side-effect` | 三個環境事件加時間條件寫得出來；寄信只能寫成文字 |
| 48 | 沒被接受的邀請在 90 天後自動刪除 | [S14](https://docs.gitlab.com/user/project/members/) `Unaccepted invites are automatically deleted after 90 days` | A | `lifecycle`、`time` | 環境事件，條件是 `now ≥ invitedAt + P90D` |
| 49 | 成員權限到期前七天寄信通知 | [S14](https://docs.gitlab.com/user/project/members/) `seven days before their access expires` | P | `side-effect` | 時間條件寫得出來；寄信只能寫成文字 |
| 50 | 祕密 team 只有成員和組織 owner 看得到 | [S10](https://docs.github.com/en/organizations/organizing-members-into-teams/about-teams) `only visible to the people on the team and organization owners` | A | `predicate` | 成員用 `exists`，owner 用角色；needs-nouns |

### 審查和鎖定

| 編號 | Rule | 來源和原文 | 分類 | 代碼 | 理由 |
| --- | --- | --- | --- | --- | --- |
| 51 | PR 要有規定數量、由有寫入權限的人給的核准，才能合併 | [S8](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches) `approved by the required number of reviewers with write permissions` | A | `operation`、`formula` | 帶條件的 `count` 和名詞比較；needs-nouns |
| 52 | 有 admin 要求修改時，要由他核准，或由有寫入權限的人撤掉那份審查，才能合併 | [S8](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches) `then that person must approve the pull request before` | A | `operation`、`predicate` | 每個人一筆目前的審查狀態，用 `forall`；needs-nouns |
| 53 | 指向同一個 commit 的其他 PR 還有待處理或被拒的審查時，不能合併 | [S8](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches) `pointing to the same commit with pending or rejected reviews` | A | `operation`、`ref` | 審查清單沿 `ref` 讀 PR 的 commit，一層 `exists` 就夠；needs-nouns |
| 54 | 開了「撤銷過期核准」時，PR 的差異一變，原本的核准就作廢 | [S8](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches) `the approving review is dismissed as stale` | A | `operation` | `effect` 用 `map` 改每筆審查的狀態；needs-nouns |
| 55 | 最近一次可審查的 push，要由 push 的人以外的人核准 | [S8](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches) `approved by someone other than the person who pushed it` | A | `operation`、`predicate`、`time` | `exists` 比人和時間；needs-nouns |
| 56 | 必要的狀態檢查都要是 successful、skipped 或 neutral，才能合併 | [S8](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches) `must have a successful, skipped, or neutral status` | A | `operation`、`predicate` | `forall` 加 `in`；needs-nouns |
| 57 | 保護規則可以用名稱樣式指定分支 | [S8](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches) `any branch that matches a name pattern` | B | `text-op` | `fnmatch` 樣式比對 |
| 58 | 合併佇列要確認 PR 套在目標分支最新版本，加上佇列裡已有的 PR 之後，必要檢查仍通過 | [S8](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches) `and any pull requests already in the queue` | B | `order`、`flow-data` | 要看佇列順序，也要表示前面幾個 PR 依序套用後的結果 |
| 59 | 改到有 code owner 的檔案時，每個這樣的檔案都要有任一位 owner 核准 | [S9](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners) `an approval from any of the owners is sufficient` | B | `nested-quant` | 每個檔案裡再「至少一位 owner 核准」 |
| 60 | 一個檔案符合好幾個 CODEOWNERS 樣式時，最後一個優先 | [S9](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners) `the last matching pattern takes the most` | B | `order`、`text-op` | 路徑樣式比對，再取清單裡最後一個符合的 |
| 61 | CODEOWNERS 依 `.github/`、根目錄、`docs/` 的順序找，用第一個找到的 | [S9](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners) `use the first one it finds` | A | `table` | 位置固定三個，三個 boolean 加 `first` |
| 62 | CODEOWNERS 要小於 3 MB，超過就不載入 | [S9](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners) `A CODEOWNERS file over this limit will not be loaded` | A | `predicate` | 大小的門檻；剛好 3 MB 時原文前後兩句不一致 |
| 63 | CODEOWNERS 指定的人不存在或權限不足時，不指派 | [S9](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners) `a code owner will not be assigned` | A | `predicate` | `exists` 找得到這個人且可寫入；needs-nouns |
| 64 | CODEOWNERS 有語法錯誤的那一行跳過 | [S9](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners) `that line will be skipped` | B | `text-op` | 要判斷一行文字合不合語法 |
| 65 | 草稿 PR 不自動請 code owner 審查，改成可審查時才通知 | [S9](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners) `not automatically requested to review draft pull requests` | A | `lifecycle`、`operation` | 草稿是狀態，請求審查是轉移觸發的 |
| 66 | 輪流指派時，選最久沒被請求審查的人 | [S11](https://docs.github.com/en/organizations/organizing-members-into-teams/managing-code-review-settings-for-your-team) `who's received the least recent review request` | B | `order` | 依時間找最小的那一筆 |
| 67 | 狀態是 Busy 的人不會被指派；全部都 Busy 時留給 team | [S11](https://docs.github.com/en/organizations/organizing-members-into-teams/managing-code-review-settings-for-your-team) `the pull request will remain assigned to the team itself` | A | `operation`、`predicate` | 後備用 `exists`，選出的人不是 Busy 用 Predicate；needs-nouns |
| 68 | 預設分支上鎖定的檔案或目錄，只有鎖定者可以改 | [S17](https://docs.gitlab.com/user/project/file_lock/) `Only the user who created the lock can modify the file or directory` | P | `recursion` | 檔案本身的鎖寫得出來；目錄的鎖管到底下的檔案，要看祖先 |
| 69 | 合併時的鎖定檢查只看 merge request 作者，不看是誰 push | [S17](https://docs.gitlab.com/user/project/file_lock/) `The lock check only considers the merge request author` | A | `operation` | 條件只讀作者，推的人當參數也不影響結果 |

### 同步衝突

| 編號 | Rule | 來源和原文 | 分類 | 代碼 | 理由 |
| --- | --- | --- | --- | --- | --- |
| 70 | 同一個檔案在兩台裝置同時修改、內容不同時，其中一份改名成衝突檔 | [S26](https://docs.syncthing.net/users/syncing.html) `modified on two devices simultaneously and the content actually differs` | P | `concurrency`、`list-edit` | 內容不同的條件寫得出來；「同時」和多出一份檔案寫不出來 |
| 71 | 修改時間較舊的那份成為衝突檔；時間相同時，是裝置 ID 前 63 位較大的那份 | [S26](https://docs.syncthing.net/users/syncing.html) `The file with the older modification time will be marked` | A | `predicate`、`time` | 兩個時間、兩個整數的比較；ID 的前 63 位當整數輸入 |
| 72 | 衝突檔名由原檔名、日期、時間、修改者和副檔名組成 | [S26](https://docs.syncthing.net/users/syncing.html) `<filename>.sync-conflict-<date>-<time>-<modifiedBy>.<ext>` | B | `text-op` | 文字拼接 |
| 73 | 衝突檔建立後當成一般檔案，繼續傳到其他裝置 | [S26](https://docs.syncthing.net/users/syncing.html) `treated as normal files after they are created` | B | `flow-data` | 結果要看後續好幾次同步之後各裝置的檔案 |
| 74 | 遠端檔案和本地檔案只差大小寫時，在不分大小寫的系統上不同步，並回報大小寫衝突 | [S26](https://docs.syncthing.net/users/syncing.html) `reported as a case conflict by Syncthing` | P | `case` | 條件用 `exists`、結果是失敗；不分大小寫的相等寫不出來 |
| 75 | 同步時不直接寫目的檔，先寫暫存檔再換上去 | [S26](https://docs.syncthing.net/users/syncing.html) `Syncthing never writes directly to a destination file` | B | `failure` | 要檢查的是中途崩潰時看不到寫一半的檔案；正常完成的結果分不出兩種做法 |
| 76 | 同步出錯時，暫存檔最多保留一天 | [S26](https://docs.syncthing.net/users/syncing.html) `the temporary file is kept around for up to a day` | A | `operation`、`time` | 外部決定的失敗結果可以改名詞，保留期限是時間比較 |
| 77 | 收到的區塊雜湊不符就丟掉，再找別的來源 | [S26](https://docs.syncthing.net/users/syncing.html) `otherwise it is discarded and Syncthing tries to find another source` | P | `failure` | 雜湊當文字比相等寫得出來；換來源重試到成功或沒有來源寫不出來 |
| 78 | 兩人改同一個檔案時，最後存的那份成為衝突副本 | [S21](https://help.dropbox.com/organize/conflicted-copy) `The last version saved will always appear as the conflicted copy` | A | `predicate`、`time` | 比較兩個儲存時間 |
| 79 | 同時開啟超過 100 個分頁或裝置時，只有 owner 和部分有編輯權的人可以改 | [S4](https://support.google.com/drive/answer/7166529?hl=en) `only the owner and some users with edit permissions` | U | — | 原文沒說「部分」是哪些人 |

### 版本和刪除的保留

| 編號 | Rule | 來源和原文 | 分類 | 代碼 | 理由 |
| --- | --- | --- | --- | --- | --- |
| 80 | 舊版本在 30 天後，或有 100 個較新的版本時，可能被永久刪除；標成 Keep forever 的除外 | [S5](https://support.google.com/drive/answer/2409045?hl=en) `after 30 days or if there are 100 newer versions` | P | `nested-quant`、`list-edit` | 單一版本的條件寫得出來，但較新的版本數要當輸入；對每個版本各數一次是巢狀，刪除是移除一筆 |
| 81 | 一個檔案最多 200 個版本標成 Keep Forever | [S3](https://developers.google.com/workspace/drive/api/guides/manage-revisions) `revisions can be set to "Keep Forever"` | A | `operation`、`formula` | `count` 加上限；needs-nouns |
| 82 | 最新的版本不會自動清除 | [S3](https://developers.google.com/workspace/drive/api/guides/manage-revisions) `The head revision is never auto-purged` | A | `operation`、`predicate` | 清除單一版本的條件，是不是最新用欄位表示 |
| 83 | 檔案只剩最後一個版本時，不能刪除它 | [S3](https://developers.google.com/workspace/drive/api/guides/manage-revisions) `the last remaining revision of the binary file, can't be deleted` | A | `operation`、`formula` | `count` 等於 1 就失敗；needs-nouns |
| 84 | 文件庫設 500 版、365 天時，最多留 500 版，超過 365 天的自動刪除 | [S19](https://learn.microsoft.com/en-us/sharepoint/document-library-version-history-limits) `the system stores no more than 500 versions` | P | `order`、`list-edit` | `count ≤ 500` 和版齡寫得出來；刪哪幾版要取最舊的，再從清單移除 |
| 85 | 受保留政策或 eDiscovery hold 管的項目，不套用版本上限 | [S19](https://learn.microsoft.com/en-us/sharepoint/document-library-version-history-limits) `the versioning limits for the document library are ignored` | A | `predicate` | 刪除條件多一個 boolean |
| 86 | 清理工作遇到保留中的版本時先蓋到期日；到期時仍在保留就延長，否則刪除 | [S19](https://learn.microsoft.com/en-us/sharepoint/document-library-version-history-limits) `the expiration date is extended` | A | `lifecycle`、`operation`、`time` | 兩個操作加狀態；延長多久原文沒寫，只能要求新的比舊的晚 |
| 87 | 使用者刪的版本進回收桶，超過上限被系統刪的不進 | [S19](https://learn.microsoft.com/en-us/sharepoint/document-library-version-history-limits) `This version deletion workflow bypasses the normal recycle bin` | A | `lifecycle`、`table` | 刪除的原因決定下一個狀態 |
| 88 | 新文件庫用網站的版本設定；網站沒設定時用組織預設 | [S19](https://learn.microsoft.com/en-us/sharepoint/document-library-version-history-limits) `the organization default setting is applied to new libraries` | A | `formula` | 固定兩層，一個 boolean 加 `if` |
| 89 | 版本越舊留得越疏：第一小時每分鐘一版、第一天每小時一版、之後每天、每週 | [S24](https://docs.nextcloud.com/server/latest/user_manual/en/files/version_control.html) `For the first 24 hours Nextcloud keeps one version every hour` | B | `nested-quant`、`order`、`list-edit` | 要把版本分到時間格，每格留一版 |
| 90 | 分段保留時，每個時段留最舊的那一版 | [S27](https://docs.syncthing.net/users/versioning.html) `the oldest version in every hour is kept` | B | `nested-quant`、`order`、`list-edit` | 對每一格找最舊的一筆，其餘刪除 |
| 91 | 版本用量不超過可用空間的一半，超過時從最舊的刪到符合為止 | [S24](https://docs.nextcloud.com/server/latest/user_manual/en/files/version_control.html) `deletes the oldest versions until it meets the disk space limit` | P | `order`、`list-edit` | 上限用 `sum` 寫得出來；從最舊的依序刪到剛好夠寫不出來 |
| 92 | 有名稱的版本不會自動到期 | [S24](https://docs.nextcloud.com/server/latest/user_manual/en/files/version_control.html) `excluded from the automatic expiration process` | A | `predicate` | 刪除條件多一個 boolean |
| 93 | 垃圾桶裡已有同名檔案時，新刪的取代它 | [S27](https://docs.syncthing.net/users/versioning.html) `If a file with the same name was already in the trash can` | P | `list-edit` | 同名用 `exists` 寫得出來，取代時用 `map` 改欄位；沒有同名時要新增一筆 |
| 94 | 清理垃圾桶時先刪逾期的，再從最舊的刪到總量符合上限 | [S27](https://docs.syncthing.net/users/versioning.html) `files past the age limit are removed first` | B | `order`、`list-edit` | 兩段依序刪除，後一段看前一段剩下的 |
| 95 | 版本歷史的天數依方案是 30、180 或 365 天 | [S23](https://help.dropbox.com/delete-restore/version-history-overview) `Dropbox Basic, Plus, and Family customers have 30 days` | A | `table`、`time` | 方案決定天數，再比時間 |
| 96 | 升級方案後，較長的版本歷史從升級那天算起，不追溯 | [S23](https://help.dropbox.com/delete-restore/version-history-overview) `doesn't apply retroactively` | A | `formula`、`time` | 最早看得到的時間是「現在減新天數」和「升級日減舊天數」中較晚的 |
| 97 | 移到垃圾桶的檔案 30 天後永久刪除 | [S6](https://support.google.com/drive/answer/2375102?hl=en) `Files you move to the Trash are deleted forever after 30 days` | A | `lifecycle`、`time` | 環境事件加時間條件 |
| 98 | 檔案在垃圾桶裡時，被分享的人仍可存取，直到永久刪除 | [S6](https://support.google.com/drive/answer/2375102?hl=en) `can continue to access it until the file is permanently deleted` | A | `lifecycle`、`predicate` | 存取條件讀檔案的狀態 |
| 99 | 不是 owner 的人不能刪除檔案，只能從自己的雲端硬碟移除 | [S6](https://support.google.com/drive/answer/2375102?hl=en) `If you're not the owner of a file, you won't be able to delete it` | A | `operation`、`predicate` | permission 加失敗結果 |
| 100 | 還原時原位置不存在或不能寫，就還原到根目錄 | [S25](https://docs.nextcloud.com/server/latest/user_manual/en/files/deleted_file_management.html) `the item is restored to the root of your Files area` | A | `operation`、`formula` | 兩個 boolean 決定還原後的位置 |
| 101 | 還原時已有同名項目，就給還原的項目一個不重複的名稱 | [S25](https://docs.nextcloud.com/server/latest/user_manual/en/files/deleted_file_management.html) `Nextcloud gives the restored item a unique name` | P | `text-op` | 結果不重複寫得出來；新名稱怎麼產生寫不出來 |
| 102 | 被分享的人刪除項目時，項目移到擁有者的垃圾桶，並盡量在自己的垃圾桶放一份 | [S25](https://docs.nextcloud.com/server/latest/user_manual/en/files/deleted_file_management.html) `Nextcloud moves the item to the owner's trash bin` | P | `list-edit` | 移動可以用位置欄位寫；多一份副本要新增一筆 |
| 103 | 有配額的帳號，垃圾桶上限預設是剩餘配額的一半 | [S25](https://docs.nextcloud.com/server/latest/user_manual/en/files/deleted_file_management.html) `up to 50% of the account's remaining quota space` | A | `formula` | 一條公式，10 GB 用 8 GB 時算出 1 GB |
| 104 | 刪除的 repository 90 天內可以還原，除非它的 fork network 還有其他 repository | [S13](https://docs.github.com/en/repositories/creating-and-managing-repositories/restoring-a-deleted-repository) `A deleted repository can be restored within 90 days` | A | `operation`、`time` | 時間條件加一個 `exists`；needs-nouns |
| 105 | 每人 24 小時內最多上傳和複製 750 GB | [S7](https://support.google.com/a/users/answer/7338880?hl=en) `Each user can upload and copy 750 GB to Drive within 24 hours` | A | `operation`、`formula`、`time` | 對上傳紀錄做帶時間條件的 `sum`；needs-nouns |

### 通知

| 編號 | Rule | 來源和原文 | 分類 | 代碼 | 理由 |
| --- | --- | --- | --- | --- | --- |
| 106 | 專案的通知等級設成 Global 時，往上找第一個不是 Global 的群組設定，都沒有才用個人的全域設定 | [S18](https://docs.gitlab.com/user/profile/notifications/) `inherits the next non-global notification level` | B | `recursion` | 沿上層走到第一個符合的，層數不固定 |
| 107 | 同時有好幾個通知原因時，標籤依固定的優先順序選，不看哪個最新 | [S12](https://docs.github.com/en/subscriptions-and-notifications/concepts/about-notifications) `using a consistent priority order, not the most recent activity` | A | `table` | 每個原因一個 boolean，用 `first`；完整順序原文沒列 |
| 108 | 沒標成 Saved 的通知保留 3 個月；標成 Saved 的一直保留 | [S12](https://docs.github.com/en/subscriptions-and-notifications/concepts/about-notifications) `Notifications that are not marked as Saved are kept for 3 months` | P | `calendar` | Saved 的分支寫得出來；`duration` 不收月 |
| 109 | 超過 3 個月的通知取消 Saved 後，一天內從收件匣消失 | [S12](https://docs.github.com/en/subscriptions-and-notifications/concepts/about-notifications) `will disappear from your inbox within a day` | P | `calendar`、`flow-data` | 條件要算 3 個月；「一天內一定會發生」是期限，不是某一刻的條件 |
| 110 | 取消訂閱後又被提到，就重新開始收到通知 | [S12](https://docs.github.com/en/subscriptions-and-notifications/concepts/about-notifications) `you will start to receive notifications from this conversation again` | A | `lifecycle`、`operation` | 訂閱狀態的轉移 |
| 111 | issue 到期前一天的 00:50 寄通知，依伺服器時區 | [S18](https://docs.gitlab.com/user/profile/notifications/) `The notification is sent at 00:50 in the server's time zone` | B | `calendar`、`side-effect` | 日期、當地時刻和時區都沒有寫法 |
| 112 | pipeline 失敗後第一次成功寄「Fixed」，之後的成功寄「Successful」 | [S18](https://docs.gitlab.com/user/profile/notifications/) `for the first successful pipeline after the failure` | A | `lifecycle`、`table` | 上一次的結果當狀態，決定訊息種類 |
| 113 | 預設不會收到自己建立的 issue、merge request、epic 的通知，可以自己開啟 | [S18](https://docs.gitlab.com/user/profile/notifications/) `you don't receive notifications for issues, merge requests, or epics you create` | A | `predicate` | 兩個 boolean |

## 數量

| 主題 | A | P | B | U | 合計 |
| --- | --- | --- | --- | --- | --- |
| 權限繼承和階層 | 5 | 4 | 8 | 0 | 17 |
| 分享和連結 | 11 | 2 | 6 | 0 | 19 |
| 群組成員和角色 | 9 | 4 | 1 | 0 | 14 |
| 審查和鎖定 | 12 | 1 | 6 | 0 | 19 |
| 同步衝突 | 3 | 3 | 3 | 1 | 10 |
| 版本和刪除的保留 | 17 | 6 | 3 | 0 | 26 |
| 通知 | 4 | 2 | 2 | 0 | 8 |
| 合計 | 61 | 22 | 29 | 1 | 113 |

沒有 C 和 D：收集時只挑有條件和結果的規則，沒收畫面和操作步驟。

A 用到的格式（可複選）：`operation` 34、`predicate` 23、`table` 15、`time` 13、`formula` 10、`lifecycle` 10、`ref` 3。

P、B 的缺口（可複選）。「只差這一項」是 P、B 裡只有這一個代碼的條數。

| 缺口 | 條數 | 只差這一項 |
| --- | --- | --- |
| 清單新增、移除一筆（`list-edit`） | 15 | 6 |
| 樹、遞移關係（`recursion`） | 12 | 9 |
| 順序、取最舊或第一個（`order`） | 11 | 2 |
| 日曆、月和年、時區（`calendar`） | 5 | 3 |
| 巢狀量詞（`nested-quant`） | 5 | 1 |
| 文字樣式和拼接（`text-op`） | 5 | 4 |
| 輸出包含哪些對象（`emit`） | 3 | 0 |
| 對外的動作（`side-effect`） | 3 | 2 |
| 多步之後的資料、期限（`flow-data`） | 3 | 1 |
| 沒給或留空（`null`） | 2 | 2 |
| 並行（`concurrency`） | 2 | 1 |
| 崩潰、重試（`failure`） | 2 | 2 |
| 值不是 enum 的集合（`open-set`） | 1 | 0 |
| 不分大小寫（`case`） | 1 | 1 |

假設各組缺口補齊後，112 條裡寫得出來的比例。累加的順序由我排，每一步的增量會隨順序改變：

| 累加 | 寫得出來 | 比例 |
| --- | --- | --- |
| 現在 | 61 | 54% |
| ＋關聯查詢和清單增減（`list-edit`、`order`、`nested-quant`、`open-set`） | 77 | 69% |
| ＋階層（`recursion`、`null`） | 90 | 80% |
| ＋日曆（`calendar`） | 93 | 83% |
| ＋文字（`text-op`、`case`） | 99 | 88% |
| ＋輸出和對外動作（`emit`、`side-effect`） | 105 | 94% |
| ＋多步、並行、失敗（`flow-data`、`concurrency`、`failure`） | 112 | 100% |

## 五條代表例子

「抓得到的錯」是依規則推想的實作錯誤，不是文件記載的事故；文件有提到的另外註明。

### 1. 有效權限沿整條上層資料夾繼承（#1，`recursion`）

- **想檢查什麼**：使用者對檔案的有效角色，是檔案本身和所有上層資料夾給的角色裡最高的。搬移資料夾後，整棵子樹都照新的上層重算（#4）。
- **抓得到的錯**：只看直接上層，漏掉第三層以上給的權限；搬移後子孫還留著舊上層的權限，離開專案的人仍讀得到檔案。
- **現在硬要寫**：加一個「上層的有效角色」名詞當輸入，由例子列手填。這樣只檢查得到最後一步的比較（#2），填錯了模型不會發現。也可以把 `follow` 寫死成 `parent`、`parent.parent`，超過寫死的層數就沒檢查到，而且最上層的資料夾沒有上層，`ref` 又不能留空。

### 2. 版本超過上限時刪掉最舊的（#84，`order`、`list-edit`）

- **想檢查什麼**：已有 500 版時再存一版，結果仍是 500 版：新版本在裡面，少掉的是最舊的那一版。#91、#94 更進一步，要從最舊的刪到總量剛好符合上限。
- **抓得到的錯**：刪到最新的版本；先檢查上限再新增，實際留了 501 版；一次刪太多。
- **現在硬要寫**：只剩純量「版本數」，`effect` 是 `min(版本數 + 1, 500)`。刪錯版本時數字照樣正確，檢查會通過。加上 `count ≤ 500` 的 invariant 也一樣，它不管留下的是哪幾版。

### 3. 每個有 code owner 的檔案都要有 owner 核准（#59，`nested-quant`）

- **想檢查什麼**：對 PR 改到的每個有 owner 的檔案，至少有一位它的 owner 核准。
- **抓得到的錯**：寫成「至少有一位 code owner 核准」。PR 改到前端和付款兩處時，前端的 owner 核准就能合併付款的程式碼。
- **現在硬要寫**：在檔案清單加一個 boolean 欄位「已有 owner 核准」，再寫 `forall`。這個欄位由例子列手填，最容易錯的配對沒有檢查到。

### 4. 同時修改同一個項目的權限（#26，`concurrency`）

- **想檢查什麼**：兩個人同時改同一份存取清單，兩個改動都要留下，或其中一個明確失敗。
- **抓得到的錯**：兩個請求都讀到舊清單，後寫的蓋掉先寫的。A 撤銷某人的權限並收到成功，B 同時新增另一個人，結果被撤銷的人又回來了。文件自己寫明這會靜靜蓋掉權限的變更。
- **現在硬要寫**：加一個 boolean 參數「有其他修改在處理中」，成立時回失敗。這只說明偵測到衝突後怎麼回應，寫不出兩個操作讀寫交錯的順序，所以「漏掉偵測」照樣通過。

### 5. 分享連結在選定日期的晚上 11:59 到期（#34，`calendar`）

- **想檢查什麼**：使用者選了日期，連結在他的時區當天 23:59 到期。
- **抓得到的錯**：用伺服器的 UTC 算。在台灣選 3 月 5 日，連結到 3 月 6 日早上 7:59 才失效，多開放 8 小時；在美國西岸則提早失效。
- **現在硬要寫**：把算好的 UTC `expiresAt` 當輸入，規則只剩 `now ≥ expiresAt`。日期加時區換成 UTC 的那一步沒有檢查到，而錯就在那一步。#23 的一年、#108 的三個月和 #111 的當地時刻是同一類，只能改寫成固定天數，或把結果當輸入。

## 限制

- 分類由一個 agent 依文件判斷，沒有獨立複核。完成後全部重看一次，改了 2 條的代碼，分類沒變。
- 113 條由我挑選，刻意涵蓋不同類型，所以比例不代表這類產品的規格實際會有的分布，也不宜和 specdesk 盤點的 58% 直接比較。
- 同類規則在不同產品重複出現（繼承、版本清理），會放大 `recursion`、`order` 和 `list-edit` 的條數。
- 引用以 25 個英文單字為上限，用腳本對過抓下來的頁面，每條都找得到原文。Rule 是我的改寫，有些綜合了同一頁相鄰的句子。
- 角色這類固定的 enum 可以把每一種列出來，所以「取最高角色」算 A。角色可以自訂時（GitLab 有自訂角色），這個寫法不成立，要另外判斷。
- 「加一個 boolean 輸入就寫得出來」的條件，在原文另有規則說明它怎麼算時才算 A，沿用盤點的判法。更嚴格的算法會讓 A 變少。
- 原文不夠清楚的有三處：#79 沒說哪些編輯者還能改；#16 的 parent directory 沒說是否包含更上層；#62 剛好 3 MB 時，前後兩句的說法不同。
- 文件會改版。Nextcloud 的頁面標示為 36（即將推出）的手冊，Syncthing 的是 2.2.0。
