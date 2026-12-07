Feature: 變更集（global：合成後每條可達邊）



  @R-abandon-who
  Scenario: #1 abandon
    Given 一個剛開的變更集
    When 有權限的人放棄變更集
    Then 變更集已放棄

  @R-conflict-unit @R-change-target
  Scenario: #2 changeTargetClean
    Given 一個剛開的變更集
    When 改目標分支，同步後沒有衝突
    Then 狀態不變

  @R-conflict-unit @R-clean-sync
  Scenario: #3 targetAdvancedClean
    Given 一個剛開的變更集
    When 目標分支前進，同步後沒有衝突
    Then 狀態不變

  @R-conflict-unit
  Scenario: #4 targetAdvancedConflict
    Given 一個剛開的變更集
    When 目標分支前進，同步後有衝突
    Then 有衝突中的資源

  Scenario: #5 verifiedMergeCommitSeen
    Given 一個剛開的變更集
    When fetch 之後，目標分支上出現這個變更集、簽章驗得過的 merge commit
    Then 變更集已 merge
    And merge 已經落地

  @R-write-seq
  Scenario: #6 write
    Given 一個剛開的變更集
    When 作者寫入一個沒有衝突的資源
    Then 狀態不變

  @R-conflict-unit @R-change-target @R-abandon-who
  Scenario: #7 changeTargetConflict → abandon
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    When 有權限的人放棄變更集
    Then 變更集已放棄

  @R-conflict-unit @R-change-target
  Scenario: #8 changeTargetConflict → changeTargetClean
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    When 改目標分支，同步後沒有衝突
    Then 狀態不變

  @R-conflict-unit @R-change-target
  Scenario: #9 changeTargetConflict → changeTargetConflict
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    When 改目標分支，同步後有衝突
    Then 狀態不變

  @R-conflict-unit @R-change-target @R-conflict-write @R-conflict-adopt
  Scenario: #10 changeTargetConflict → resolveConflict
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    When 作者解掉一個衝突中的資源，還有其他衝突
    Then 狀態不變

  @R-conflict-unit @R-change-target @R-conflict-write @R-conflict-adopt @R-conflict-done
  Scenario: #11 changeTargetConflict → resolveLastConflict
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    When 作者解掉最後一個衝突中的資源
    Then 沒有衝突中的資源

  @R-conflict-unit @R-change-target @R-clean-sync
  Scenario: #12 changeTargetConflict → targetAdvancedClean
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    When 目標分支前進，同步後沒有衝突
    Then 狀態不變

  @R-conflict-unit @R-change-target
  Scenario: #13 changeTargetConflict → targetAdvancedConflict
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    When 目標分支前進，同步後有衝突
    Then 狀態不變

  @R-conflict-unit @R-change-target
  Scenario: #14 changeTargetConflict → verifiedMergeCommitSeen
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    When fetch 之後，目標分支上出現這個變更集、簽章驗得過的 merge commit
    Then 變更集已 merge
    And merge 已經落地

  @R-conflict-unit @R-change-target @R-write-seq
  Scenario: #15 changeTargetConflict → write
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    When 作者寫入一個沒有衝突的資源
    Then 狀態不變

  @R-reviewable-who @R-abandon-who
  Scenario: #16 markReviewable → abandon
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    When 有權限的人放棄變更集
    Then 變更集已放棄

  @R-reviewable-who @R-conflict-unit @R-change-target
  Scenario: #17 markReviewable → changeTargetClean
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    When 改目標分支，同步後沒有衝突
    Then 狀態不變

  @R-reviewable-who @R-conflict-unit @R-change-target
  Scenario: #18 markReviewable → changeTargetConflict
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    When 改目標分支，同步後有衝突
    Then 有衝突中的資源

  @R-reviewable-who @R-conflict-unit @R-clean-sync
  Scenario: #19 markReviewable → targetAdvancedClean
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    When 目標分支前進，同步後沒有衝突
    Then 狀態不變

  @R-reviewable-who @R-conflict-unit
  Scenario: #20 markReviewable → targetAdvancedConflict
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    When 目標分支前進，同步後有衝突
    Then 有衝突中的資源

  @R-reviewable-who
  Scenario: #21 markReviewable → verifiedMergeCommitSeen
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    When fetch 之後，目標分支上出現這個變更集、簽章驗得過的 merge commit
    Then 變更集已 merge
    And merge 已經落地

  @R-reviewable-who @R-write-seq
  Scenario: #22 markReviewable → write
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    When 作者寫入一個沒有衝突的資源
    Then 狀態不變

  @R-conflict-unit @R-change-target @R-reviewable-who @R-abandon-who
  Scenario: #23 changeTargetConflict → markReviewable → abandon
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    When 有權限的人放棄變更集
    Then 變更集已放棄

  @R-conflict-unit @R-change-target @R-reviewable-who
  Scenario: #24 changeTargetConflict → markReviewable → changeTargetClean
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    When 改目標分支，同步後沒有衝突
    Then 狀態不變

  @R-conflict-unit @R-change-target @R-reviewable-who
  Scenario: #25 changeTargetConflict → markReviewable → changeTargetConflict
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    When 改目標分支，同步後有衝突
    Then 狀態不變

  @R-conflict-unit @R-change-target @R-reviewable-who @R-conflict-write @R-conflict-adopt
  Scenario: #26 changeTargetConflict → markReviewable → resolveConflict
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    When 作者解掉一個衝突中的資源，還有其他衝突
    Then 狀態不變

  @R-conflict-unit @R-change-target @R-reviewable-who @R-conflict-write @R-conflict-adopt @R-conflict-done
  Scenario: #27 changeTargetConflict → markReviewable → resolveLastConflict
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    When 作者解掉最後一個衝突中的資源
    Then 沒有衝突中的資源

  @R-conflict-unit @R-change-target @R-reviewable-who @R-clean-sync
  Scenario: #28 changeTargetConflict → markReviewable → targetAdvancedClean
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    When 目標分支前進，同步後沒有衝突
    Then 狀態不變

  @R-conflict-unit @R-change-target @R-reviewable-who
  Scenario: #29 changeTargetConflict → markReviewable → targetAdvancedConflict
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    When 目標分支前進，同步後有衝突
    Then 狀態不變

  @R-conflict-unit @R-change-target @R-reviewable-who
  Scenario: #30 changeTargetConflict → markReviewable → verifiedMergeCommitSeen
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    When fetch 之後，目標分支上出現這個變更集、簽章驗得過的 merge commit
    Then 變更集已 merge
    And merge 已經落地

  @R-conflict-unit @R-change-target @R-reviewable-who @R-write-seq
  Scenario: #31 changeTargetConflict → markReviewable → write
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    When 作者寫入一個沒有衝突的資源
    Then 狀態不變

  @R-reviewable-who @R-approval-rule @R-abandon-who
  Scenario: #32 markReviewable → approvalsSatisfied → abandon
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 有權限的人放棄變更集
    Then 變更集已放棄

  @R-reviewable-who @R-approval-rule @R-withdraw
  Scenario: #33 markReviewable → approvalsSatisfied → approvalWithdrawn
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 核准人撤回核准，核准規則不再滿足
    Then 核准規則未滿足

  @R-reviewable-who @R-approval-rule @R-conflict-unit @R-change-target
  Scenario: #34 markReviewable → approvalsSatisfied → changeTargetClean
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 改目標分支，同步後沒有衝突
    Then 核准規則未滿足

  @R-reviewable-who @R-approval-rule @R-conflict-unit @R-change-target
  Scenario: #35 markReviewable → approvalsSatisfied → changeTargetConflict
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 改目標分支，同步後有衝突
    Then 核准規則未滿足
    And 有衝突中的資源

  @R-reviewable-who @R-approval-rule @R-conflict-unit @R-clean-sync
  Scenario: #36 markReviewable → approvalsSatisfied → targetAdvancedClean
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 目標分支前進，同步後沒有衝突
    Then 狀態不變

  @R-reviewable-who @R-approval-rule @R-conflict-unit
  Scenario: #37 markReviewable → approvalsSatisfied → targetAdvancedConflict
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 目標分支前進，同步後有衝突
    Then 有衝突中的資源

  @R-reviewable-who @R-approval-rule
  Scenario: #38 markReviewable → approvalsSatisfied → verifiedMergeCommitSeen
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When fetch 之後，目標分支上出現這個變更集、簽章驗得過的 merge commit
    Then 變更集已 merge
    And merge 已經落地

  @R-reviewable-who @R-approval-rule @R-write-seq
  Scenario: #39 markReviewable → approvalsSatisfied → write
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 作者寫入一個沒有衝突的資源
    Then 核准規則未滿足

  @R-conflict-unit @R-change-target @R-reviewable-who @R-approval-rule @R-abandon-who
  Scenario: #40 changeTargetConflict → markReviewable → approvalsSatisfied → abandon
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 有權限的人放棄變更集
    Then 變更集已放棄

  @R-conflict-unit @R-change-target @R-reviewable-who @R-approval-rule @R-withdraw
  Scenario: #41 changeTargetConflict → markReviewable → approvalsSatisfied → approvalWithdrawn
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 核准人撤回核准，核准規則不再滿足
    Then 核准規則未滿足

  @R-conflict-unit @R-change-target @R-reviewable-who @R-approval-rule
  Scenario: #42 changeTargetConflict → markReviewable → approvalsSatisfied → changeTargetClean
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 改目標分支，同步後沒有衝突
    Then 核准規則未滿足

  @R-conflict-unit @R-change-target @R-reviewable-who @R-approval-rule
  Scenario: #43 changeTargetConflict → markReviewable → approvalsSatisfied → changeTargetConflict
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 改目標分支，同步後有衝突
    Then 核准規則未滿足

  @R-conflict-unit @R-change-target @R-reviewable-who @R-approval-rule @R-conflict-write @R-conflict-adopt
  Scenario: #44 changeTargetConflict → markReviewable → approvalsSatisfied → resolveConflict
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 作者解掉一個衝突中的資源，還有其他衝突
    Then 核准規則未滿足

  @R-conflict-unit @R-change-target @R-reviewable-who @R-approval-rule @R-conflict-write @R-conflict-adopt @R-conflict-done
  Scenario: #45 changeTargetConflict → markReviewable → approvalsSatisfied → resolveLastConflict
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 作者解掉最後一個衝突中的資源
    Then 核准規則未滿足
    And 沒有衝突中的資源

  @R-conflict-unit @R-change-target @R-reviewable-who @R-approval-rule @R-clean-sync
  Scenario: #46 changeTargetConflict → markReviewable → approvalsSatisfied → targetAdvancedClean
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 目標分支前進，同步後沒有衝突
    Then 狀態不變

  @R-conflict-unit @R-change-target @R-reviewable-who @R-approval-rule
  Scenario: #47 changeTargetConflict → markReviewable → approvalsSatisfied → targetAdvancedConflict
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 目標分支前進，同步後有衝突
    Then 狀態不變

  @R-conflict-unit @R-change-target @R-reviewable-who @R-approval-rule
  Scenario: #48 changeTargetConflict → markReviewable → approvalsSatisfied → verifiedMergeCommitSeen
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When fetch 之後，目標分支上出現這個變更集、簽章驗得過的 merge commit
    Then 變更集已 merge
    And merge 已經落地

  @R-conflict-unit @R-change-target @R-reviewable-who @R-approval-rule @R-write-seq
  Scenario: #49 changeTargetConflict → markReviewable → approvalsSatisfied → write
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 作者寫入一個沒有衝突的資源
    Then 核准規則未滿足

  @R-reviewable-who @R-approval-rule @R-merge-who @R-crash
  Scenario: #50 markReviewable → approvalsSatisfied → merge → serviceCrashed
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    When 服務在 merge 中途崩潰後重新啟動
    Then 沒有進行中的 merge

  @R-reviewable-who @R-approval-rule @R-merge-who @R-crash
  Scenario: #51 markReviewable → approvalsSatisfied → merge → fetched → serviceCrashed
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    When 服務在 merge 中途崩潰後重新啟動
    Then 沒有進行中的 merge

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit
  Scenario: #52 markReviewable → approvalsSatisfied → merge → fetched → syncConflict
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    When 同步到最新的目標分支，發現衝突
    Then 沒有進行中的 merge
    And 有衝突中的資源

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge
  Scenario: #53 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksFail
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    When 合併前的限制有一項沒通過
    Then 沒有進行中的 merge

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-crash
  Scenario: #54 markReviewable → approvalsSatisfied → merge → fetched → syncClean → serviceCrashed
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    When 服務在 merge 中途崩潰後重新啟動
    Then 沒有進行中的 merge

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-crash
  Scenario: #55 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → serviceCrashed
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    When 服務在 merge 中途崩潰後重新啟動
    Then 沒有進行中的 merge

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash
  Scenario: #56 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → pushAccepted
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

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash @R-push-nonff
  Scenario: #57 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → pushRejectedNonFastForward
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

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash @R-push-perm
  Scenario: #58 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → pushRejectedPermission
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

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash @R-push-nonff
  Scenario: #59 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → pushRetryExhausted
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

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash @R-crash
  Scenario: #60 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → serviceCrashed
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    And 服務把變更集 squash 成一個 commit 並記下它
    When 服務在 merge 中途崩潰後重新啟動
    Then merge 的結果不明

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash @R-landed
  Scenario: #61 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → pushOutcomeUnknown → mergeLandedDetected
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

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash @R-landed
  Scenario: #62 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → pushOutcomeUnknown → mergeNotLandedConfirmed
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

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash @R-landed @R-abandon-who @R-abandon-unknown
  Scenario: #63 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → pushOutcomeUnknown → abandonWhileOutcomeUnknown → mergeLandedDetected
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    And 服務把變更集 squash 成一個 commit 並記下它
    And push 沒有得到明確的結果
    And 有權限的人在 merge 結果不明時放棄變更集
    When 遠端的目標分支含有記下的那個 commit
    Then 變更集已 merge
    And merge 已經落地

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash @R-landed @R-abandon-who @R-abandon-unknown
  Scenario: #64 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → pushOutcomeUnknown → abandonWhileOutcomeUnknown → mergeNotLandedAfterAbandon
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    And 服務把變更集 squash 成一個 commit 並記下它
    And push 沒有得到明確的結果
    And 有權限的人在 merge 結果不明時放棄變更集
    When 放棄之後，目標分支移到不含那個 commit 的地方，或被刪除
    Then 變更集已放棄
    And 沒有進行中的 merge

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash @R-landed @R-repush
  Scenario: #65 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → pushOutcomeUnknown → retryMerge → pushAccepted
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

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash @R-landed @R-repush
  Scenario: #66 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → pushOutcomeUnknown → retryMerge → pushOutcomeUnknown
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
    Then merge 的結果不明

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash @R-landed @R-repush @R-repush-rejected
  Scenario: #67 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → pushOutcomeUnknown → retryMerge → repushRejected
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
    Then merge 的結果不明

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash @R-landed @R-repush @R-crash
  Scenario: #68 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → pushOutcomeUnknown → retryMerge → serviceCrashed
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
    Then merge 的結果不明