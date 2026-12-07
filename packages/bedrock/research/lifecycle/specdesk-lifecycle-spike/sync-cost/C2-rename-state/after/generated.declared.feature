Feature: 變更集（declared：每個事件 × 成員層效果）

  # ── 轉換：abandonWhileOutcomeUnknown（有權限的人在 merge 落地未定時放棄變更集）
  #    R-abandon-who［permission］建立者或有「merge 變更集」權限的人可以放棄；放棄後刪除遠端備份。
  #    R-abandon-unknown［data］落地未定時放棄，內容都在記下的 commit 裡；之後發現落地就改標成已 merge，記進操作紀錄。

  @R-abandon-who @R-abandon-unknown
  Scenario: 有權限的人在 merge 落地未定時放棄變更集
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    And 服務把變更集 squash 成一個 commit 並記下它
    And push 沒有得到明確的結果
    When 有權限的人在 merge 落地未定時放棄變更集
    Then 變更集已放棄，那次 merge 的結果還不明

  # ── 轉換：abandon（有權限的人放棄變更集）
  #    R-abandon-who［permission］建立者或有「merge 變更集」權限的人可以放棄；放棄後刪除遠端備份。

  @R-abandon-who
  Scenario: 有權限的人放棄變更集
    Given 一個剛開的變更集
    When 有權限的人放棄變更集
    Then 變更集已放棄

  # ── 轉換：approvalWithdrawn（核准人撤回核准，核准規則不再滿足）
  #    R-approval-rule［condition］每個被改到的分類照 Workspace 設定的條件計算核准人數；核准要帶審查人看到的寫入序號和目標世代，不符就拒絕。
  #    R-withdraw［permission］merge 之前核准人可以撤回自己的核准，不能撤回別人的。

  @R-approval-rule @R-withdraw
  Scenario: 核准人撤回核准，核准規則不再滿足
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 核准人撤回核准，核准規則不再滿足
    Then 核准規則未滿足

  # ── 轉換：approvalsSatisfied（最後一個需要的核准給出，核准規則滿足）
  #    R-approval-rule［condition］每個被改到的分類照 Workspace 設定的條件計算核准人數；核准要帶審查人看到的寫入序號和目標世代，不符就拒絕。

  @R-approval-rule
  Scenario: 最後一個需要的核准給出，核准規則滿足
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    When 最後一個需要的核准給出，核准規則滿足
    Then 核准規則已滿足

  # ── 轉換：changeTargetClean（改目標分支，同步後沒有衝突）
  #    R-conflict-unit［condition］雙方都改到同一個資源就是衝突，即使改的是不同的行；雙方改成相同的內容時不算衝突。
  #    R-change-target［data］改目標讓目標世代加一、已經給出的核准全部作廢；權限和開變更集相同。

  @R-conflict-unit @R-change-target
  Scenario: 改目標分支，同步後沒有衝突（1／4）
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 改目標分支，同步後沒有衝突
    Then 核准規則未滿足

  @R-conflict-unit @R-change-target
  Scenario: 改目標分支，同步後沒有衝突（2／4）
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 改目標分支，同步後沒有衝突
    Then 核准規則未滿足

  @R-conflict-unit @R-change-target
  Scenario: 改目標分支，同步後沒有衝突（3／4）
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    When 改目標分支，同步後沒有衝突
    Then 狀態不變

  @R-conflict-unit @R-change-target
  Scenario: 改目標分支，同步後沒有衝突（4／4）
    Given 一個剛開的變更集
    When 改目標分支，同步後沒有衝突
    Then 狀態不變

  # ── 轉換：changeTargetConflict（改目標分支，同步後有衝突）
  #    R-conflict-unit［condition］雙方都改到同一個資源就是衝突，即使改的是不同的行；雙方改成相同的內容時不算衝突。
  #    R-change-target［data］改目標讓目標世代加一、已經給出的核准全部作廢；權限和開變更集相同。

  @R-conflict-unit @R-change-target
  Scenario: 改目標分支，同步後有衝突（1／4）
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 改目標分支，同步後有衝突
    Then 核准規則未滿足

  @R-conflict-unit @R-change-target
  Scenario: 改目標分支，同步後有衝突（2／4）
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 改目標分支，同步後有衝突
    Then 核准規則未滿足
    And 有衝突中的資源

  @R-conflict-unit @R-change-target
  Scenario: 改目標分支，同步後有衝突（3／4）
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    When 改目標分支，同步後有衝突
    Then 狀態不變

  @R-conflict-unit @R-change-target
  Scenario: 改目標分支，同步後有衝突（4／4）
    Given 一個剛開的變更集
    When 改目標分支，同步後有衝突
    Then 有衝突中的資源

  # ── 轉換：checksFail（合併前的限制有一項沒通過）
  #    R-premerge［condition］合併前的限制照 22 §3 的清單逐項檢查，每一項沒通過都回傳診斷碼。

  @R-premerge
  Scenario: 合併前的限制有一項沒通過
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    When 合併前的限制有一項沒通過
    Then 沒有進行中的 merge

  # ── 轉換：checksPass（合併前的限制全部通過）
  #    R-premerge［condition］合併前的限制照 22 §3 的清單逐項檢查，每一項沒通過都回傳診斷碼。

  @R-premerge
  Scenario: 合併前的限制全部通過
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    When 合併前的限制全部通過
    Then merge 正在產生 commit

  # ── 轉換：claimCleared（有權限的人確認那個 commit 不是這個變更集的 merge，解除標記）
  #    R-claim-clear［permission］建立者或有「merge 變更集」權限的人確認之後解除，記進操作紀錄。

  @R-claim-clear
  Scenario: 有權限的人確認那個 commit 不是這個變更集的 merge，解除標記
    Given 一個剛開的變更集
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 有權限的人確認那個 commit 不是這個變更集的 merge，解除標記
    Then 沒有「自稱已 merge」的標記

  # ── 轉換：committed（服務把變更集 squash 成一個 commit 並記下它）
  #    R-squash［data］squash 成一個 commit；trailer 記錄寫入的人、所有核准人、執行 merge 的人和變更集 ID，並帶 HMAC 簽章。

  @R-squash
  Scenario: 服務把變更集 squash 成一個 commit 並記下它
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    When 服務把變更集 squash 成一個 commit 並記下它
    Then merge 正在 push

  # ── 轉換：fetched（服務 fetch 目標分支完成）
  #    （沒有錨定的 Rule）

  Scenario: 服務 fetch 目標分支完成
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    When 服務 fetch 目標分支完成
    Then merge 正在同步

  # ── 轉換：markReviewable（作者把變更集標成可以審查）
  #    R-reviewable-who［permission］建立者和寫入過的人都算作者，都可以標成可以審查。

  @R-reviewable-who
  Scenario: 作者把變更集標成可以審查
    Given 一個剛開的變更集
    When 作者把變更集標成可以審查
    Then 變更集可以審查

  # ── 轉換：mergeLandedDetected（遠端的目標分支含有記下的那個 commit）
  #    R-landed［condition］遠端含有記下的那個 commit 就算落地；目標分支移到不含那個 commit 的地方或被刪除才算確定沒有落地；目標分支還是 base 時落地未定。

  @R-landed
  Scenario: 遠端的目標分支含有記下的那個 commit（1／2）
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    And 服務把變更集 squash 成一個 commit 並記下它
    And push 沒有得到明確的結果
    And 有權限的人在 merge 落地未定時放棄變更集
    When 遠端的目標分支含有記下的那個 commit
    Then 變更集已 merge
    And merge 已經落地

  @R-landed
  Scenario: 遠端的目標分支含有記下的那個 commit（2／2）
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    And 服務把變更集 squash 成一個 commit 並記下它
    And push 沒有得到明確的結果
    When 遠端的目標分支含有記下的那個 commit
    Then 變更集已 merge
    And merge 已經落地

  # ── 轉換：mergeNotLandedAfterAbandon（放棄之後，目標分支移到不含那個 commit 的地方，或被刪除）
  #    R-landed［condition］遠端含有記下的那個 commit 就算落地；目標分支移到不含那個 commit 的地方或被刪除才算確定沒有落地；目標分支還是 base 時落地未定。

  @R-landed
  Scenario: 放棄之後，目標分支移到不含那個 commit 的地方，或被刪除
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    And 服務把變更集 squash 成一個 commit 並記下它
    And push 沒有得到明確的結果
    And 有權限的人在 merge 落地未定時放棄變更集
    When 放棄之後，目標分支移到不含那個 commit 的地方，或被刪除
    Then 變更集已放棄
    And 沒有進行中的 merge

  # ── 轉換：mergeNotLandedConfirmed（目標分支移到不含那個 commit 的地方，或被刪除）
  #    R-landed［condition］遠端含有記下的那個 commit 就算落地；目標分支移到不含那個 commit 的地方或被刪除才算確定沒有落地；目標分支還是 base 時落地未定。

  @R-landed
  Scenario: 目標分支移到不含那個 commit 的地方，或被刪除
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    And 服務把變更集 squash 成一個 commit 並記下它
    And push 沒有得到明確的結果
    When 目標分支移到不含那個 commit 的地方，或被刪除
    Then 沒有進行中的 merge

  # ── 轉換：merge（有「merge 變更集」權限的人執行 merge）
  #    R-merge-who［permission］由有「merge 變更集」權限的人執行。

  @R-merge-who
  Scenario: 有「merge 變更集」權限的人執行 merge
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 有「merge 變更集」權限的人執行 merge
    Then merge 正在 fetch

  # ── 轉換：pushAccepted（遠端接受 push）
  #    （沒有錨定的 Rule）

  Scenario: 遠端接受 push（1／2）
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    And 服務把變更集 squash 成一個 commit 並記下它
    When 遠端接受 push
    Then 變更集已 merge
    And merge 已經落地

  Scenario: 遠端接受 push（2／2）
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    And 服務把變更集 squash 成一個 commit 並記下它
    And push 沒有得到明確的結果
    And 有「merge 變更集」權限的人重按 merge
    When 遠端接受 push
    Then 變更集已 merge
    And merge 已經落地

  # ── 轉換：pushOutcomeUnknown（push 沒有得到明確的結果）
  #    R-landed［condition］遠端含有記下的那個 commit 就算落地；目標分支移到不含那個 commit 的地方或被刪除才算確定沒有落地；目標分支還是 base 時落地未定。

  @R-landed
  Scenario: push 沒有得到明確的結果（1／2）
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    And 服務把變更集 squash 成一個 commit 並記下它
    When push 沒有得到明確的結果
    Then merge 的落地未定

  @R-landed
  Scenario: push 沒有得到明確的結果（2／2）
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    And 服務把變更集 squash 成一個 commit 並記下它
    And push 沒有得到明確的結果
    And 有「merge 變更集」權限的人重按 merge
    When push 沒有得到明確的結果
    Then merge 的落地未定

  # ── 轉換：pushRejectedNonFastForward（push 因為 non-fast-forward 被拒絕，還沒到重試上限）
  #    R-push-nonff［condition］non-fast-forward 的拒絕重新 fetch 再做一次，有次數上限。

  @R-push-nonff
  Scenario: push 因為 non-fast-forward 被拒絕，還沒到重試上限
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    And 服務把變更集 squash 成一個 commit 並記下它
    When push 因為 non-fast-forward 被拒絕，還沒到重試上限
    Then merge 正在 fetch

  # ── 轉換：pushRejectedPermission（push 因為權限或分支保護被拒絕）
  #    R-push-perm［condition］權限或分支保護造成的拒絕停止、回傳診斷碼和設定指引，不重試；專案不進入認證失效。

  @R-push-perm
  Scenario: push 因為權限或分支保護被拒絕
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    And 服務把變更集 squash 成一個 commit 並記下它
    When push 因為權限或分支保護被拒絕
    Then 沒有進行中的 merge

  # ── 轉換：pushRetryExhausted（push 因為 non-fast-forward 被拒絕，已到重試上限）
  #    R-push-nonff［condition］non-fast-forward 的拒絕重新 fetch 再做一次，有次數上限。

  @R-push-nonff
  Scenario: push 因為 non-fast-forward 被拒絕，已到重試上限
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    And 服務把變更集 squash 成一個 commit 並記下它
    When push 因為 non-fast-forward 被拒絕，已到重試上限
    Then 沒有進行中的 merge

  # ── 轉換：repushRejected（重推被遠端明確拒絕）
  #    R-repush-rejected［invariant］重推被明確拒絕只代表這一次沒有成功，前一次 push 可能還在進行，紀錄保留。

  @R-repush-rejected
  Scenario: 重推被遠端明確拒絕
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    And 服務把變更集 squash 成一個 commit 並記下它
    And push 沒有得到明確的結果
    And 有「merge 變更集」權限的人重按 merge
    When 重推被遠端明確拒絕
    Then merge 的落地未定

  # ── 轉換：resolveConflict（作者解掉一個衝突中的資源，還有其他衝突）
  #    R-conflict-write［data］寫入衝突中的資源一律要帶目標分支版本的 expectedRevision；沒帶或帶我方的舊 revision 都拒絕並回傳衝突的診斷。目標分支已經刪掉那個資源時，先採用目標版本再重新建立。
  #    R-conflict-adopt［data］直接採用目標分支的版本也算解決衝突、算一次寫入。

  @R-conflict-write @R-conflict-adopt
  Scenario: 作者解掉一個衝突中的資源，還有其他衝突（1／2）
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 作者解掉一個衝突中的資源，還有其他衝突
    Then 核准規則未滿足

  @R-conflict-write @R-conflict-adopt
  Scenario: 作者解掉一個衝突中的資源，還有其他衝突（2／2）
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    When 作者解掉一個衝突中的資源，還有其他衝突
    Then 狀態不變

  # ── 轉換：resolveLastConflict（作者解掉最後一個衝突中的資源）
  #    R-conflict-write［data］寫入衝突中的資源一律要帶目標分支版本的 expectedRevision；沒帶或帶我方的舊 revision 都拒絕並回傳衝突的診斷。目標分支已經刪掉那個資源時，先採用目標版本再重新建立。
  #    R-conflict-adopt［data］直接採用目標分支的版本也算解決衝突、算一次寫入。
  #    R-conflict-done［condition］所有衝突中的資源都解完，變更集才算沒有衝突；解完之前不能 merge。

  @R-conflict-write @R-conflict-adopt @R-conflict-done
  Scenario: 作者解掉最後一個衝突中的資源（1／2）
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 作者解掉最後一個衝突中的資源
    Then 核准規則未滿足
    And 沒有衝突中的資源

  @R-conflict-write @R-conflict-adopt @R-conflict-done
  Scenario: 作者解掉最後一個衝突中的資源（2／2）
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    When 作者解掉最後一個衝突中的資源
    Then 沒有衝突中的資源

  # ── 轉換：retryMerge（有「merge 變更集」權限的人重按 merge）
  #    R-merge-who［permission］由有「merge 變更集」權限的人執行。
  #    R-repush［data］重按 merge 再推同一個 commit，不重建新的 commit，核准不重新計算。

  @R-merge-who @R-repush
  Scenario: 有「merge 變更集」權限的人重按 merge
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    And 服務把變更集 squash 成一個 commit 並記下它
    And push 沒有得到明確的結果
    When 有「merge 變更集」權限的人重按 merge
    Then merge 正在重推同一個 commit

  # ── 轉換：serviceCrashed（服務在 merge 中途崩潰後重新啟動）
  #    R-crash［data］本機 commit 了但沒 push 成功的 merge 視為沒有發生；本機的目標分支 ref 重設成遠端的位置。

  @R-crash
  Scenario: 服務在 merge 中途崩潰後重新啟動（1／6）
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    When 服務在 merge 中途崩潰後重新啟動
    Then 沒有進行中的 merge

  @R-crash
  Scenario: 服務在 merge 中途崩潰後重新啟動（2／6）
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    When 服務在 merge 中途崩潰後重新啟動
    Then 沒有進行中的 merge

  @R-crash
  Scenario: 服務在 merge 中途崩潰後重新啟動（3／6）
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    When 服務在 merge 中途崩潰後重新啟動
    Then 沒有進行中的 merge

  @R-crash
  Scenario: 服務在 merge 中途崩潰後重新啟動（4／6）
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    And 服務把變更集 squash 成一個 commit 並記下它
    When 服務在 merge 中途崩潰後重新啟動
    Then merge 的落地未定

  @R-crash
  Scenario: 服務在 merge 中途崩潰後重新啟動（5／6）
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    And 服務把變更集 squash 成一個 commit 並記下它
    And push 沒有得到明確的結果
    And 有「merge 變更集」權限的人重按 merge
    When 服務在 merge 中途崩潰後重新啟動
    Then merge 的落地未定

  @R-crash
  Scenario: 服務在 merge 中途崩潰後重新啟動（6／6）
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    When 服務在 merge 中途崩潰後重新啟動
    Then 沒有進行中的 merge

  # ── 轉換：syncClean（同步到最新的目標分支，沒有衝突）
  #    R-conflict-unit［condition］雙方都改到同一個資源就是衝突，即使改的是不同的行；雙方改成相同的內容時不算衝突。

  @R-conflict-unit
  Scenario: 同步到最新的目標分支，沒有衝突
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    When 同步到最新的目標分支，沒有衝突
    Then merge 正在檢查合併前的限制

  # ── 轉換：syncConflict（同步到最新的目標分支，發現衝突）
  #    R-conflict-unit［condition］雙方都改到同一個資源就是衝突，即使改的是不同的行；雙方改成相同的內容時不算衝突。

  @R-conflict-unit
  Scenario: 同步到最新的目標分支，發現衝突
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    When 同步到最新的目標分支，發現衝突
    Then 沒有進行中的 merge
    And 有衝突中的資源

  # ── 轉換：targetAdvancedClean（目標分支前進，同步後沒有衝突）
  #    R-conflict-unit［condition］雙方都改到同一個資源就是衝突，即使改的是不同的行；雙方改成相同的內容時不算衝突。
  #    R-clean-sync［data］沒有衝突的同步不加寫入序號，不讓核准作廢。

  @R-conflict-unit @R-clean-sync
  Scenario: 目標分支前進，同步後沒有衝突（1／2）
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    When 目標分支前進，同步後沒有衝突
    Then 狀態不變

  @R-conflict-unit @R-clean-sync
  Scenario: 目標分支前進，同步後沒有衝突（2／2）
    Given 一個剛開的變更集
    When 目標分支前進，同步後沒有衝突
    Then 狀態不變

  # ── 轉換：targetAdvancedConflict（目標分支前進，同步後有衝突）
  #    R-conflict-unit［condition］雙方都改到同一個資源就是衝突，即使改的是不同的行；雙方改成相同的內容時不算衝突。

  @R-conflict-unit
  Scenario: 目標分支前進，同步後有衝突（1／2）
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    When 目標分支前進，同步後有衝突
    Then 狀態不變

  @R-conflict-unit
  Scenario: 目標分支前進，同步後有衝突（2／2）
    Given 一個剛開的變更集
    When 目標分支前進，同步後有衝突
    Then 有衝突中的資源

  # ── 轉換：unverifiedMergeTrailerSeen（fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit）
  #    R-claim［condition］只有 Specdesk-Kind 是 change-set、簽章驗得過的 commit 才把變更集標成已 merge；驗不過的只是自稱已 merge。

  @R-claim
  Scenario: fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    Given 一個剛開的變更集
    When fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    Then 標著「自稱已 merge」

  # ── 轉換：verifiedMergeCommitSeen（fetch 之後，目標分支上出現這個變更集、簽章驗得過的 merge commit）
  #    R-claim［condition］只有 Specdesk-Kind 是 change-set、簽章驗得過的 commit 才把變更集標成已 merge；驗不過的只是自稱已 merge。

  @R-claim
  Scenario: fetch 之後，目標分支上出現這個變更集、簽章驗得過的 merge commit
    Given 一個剛開的變更集
    When fetch 之後，目標分支上出現這個變更集、簽章驗得過的 merge commit
    Then 變更集已 merge
    And merge 已經落地

  # ── 轉換：write（作者寫入一個沒有衝突的資源）
  #    R-write-seq［data］每次內容寫入讓變更集的寫入序號加一；已經給出的核准全部作廢。

  @R-write-seq
  Scenario: 作者寫入一個沒有衝突的資源（1／2）
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 作者寫入一個沒有衝突的資源
    Then 核准規則未滿足

  @R-write-seq
  Scenario: 作者寫入一個沒有衝突的資源（2／2）
    Given 一個剛開的變更集
    When 作者寫入一個沒有衝突的資源
    Then 狀態不變