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

  @R-claim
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

  @R-conflict-unit @R-change-target @R-claim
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

  @R-reviewable-who @R-claim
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

  @R-claim @R-abandon-who
  Scenario: #23 unverifiedMergeTrailerSeen → abandon
    Given 一個剛開的變更集
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 有權限的人放棄變更集
    Then 變更集已放棄

  @R-claim @R-conflict-unit @R-change-target
  Scenario: #24 unverifiedMergeTrailerSeen → changeTargetClean
    Given 一個剛開的變更集
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 改目標分支，同步後沒有衝突
    Then 狀態不變

  @R-claim @R-conflict-unit @R-change-target
  Scenario: #25 unverifiedMergeTrailerSeen → changeTargetConflict
    Given 一個剛開的變更集
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 改目標分支，同步後有衝突
    Then 有衝突中的資源

  @R-claim @R-claim-clear
  Scenario: #26 unverifiedMergeTrailerSeen → claimCleared
    Given 一個剛開的變更集
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 有權限的人確認那個 commit 不是這個變更集的 merge，解除標記
    Then 沒有「自稱已 merge」的標記

  @R-claim @R-reviewable-who
  Scenario: #27 unverifiedMergeTrailerSeen → markReviewable
    Given 一個剛開的變更集
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 作者把變更集標成可以審查
    Then 變更集可以審查

  @R-claim @R-conflict-unit @R-clean-sync
  Scenario: #28 unverifiedMergeTrailerSeen → targetAdvancedClean
    Given 一個剛開的變更集
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 目標分支前進，同步後沒有衝突
    Then 狀態不變

  @R-claim @R-conflict-unit
  Scenario: #29 unverifiedMergeTrailerSeen → targetAdvancedConflict
    Given 一個剛開的變更集
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 目標分支前進，同步後有衝突
    Then 有衝突中的資源

  @R-claim
  Scenario: #30 unverifiedMergeTrailerSeen → verifiedMergeCommitSeen
    Given 一個剛開的變更集
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When fetch 之後，目標分支上出現這個變更集、簽章驗得過的 merge commit
    Then 變更集已 merge
    And merge 已經落地

  @R-claim @R-write-seq
  Scenario: #31 unverifiedMergeTrailerSeen → write
    Given 一個剛開的變更集
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 作者寫入一個沒有衝突的資源
    Then 狀態不變

  @R-conflict-unit @R-change-target @R-reviewable-who @R-abandon-who
  Scenario: #32 changeTargetConflict → markReviewable → abandon
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    When 有權限的人放棄變更集
    Then 變更集已放棄

  @R-conflict-unit @R-change-target @R-reviewable-who
  Scenario: #33 changeTargetConflict → markReviewable → changeTargetClean
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    When 改目標分支，同步後沒有衝突
    Then 狀態不變

  @R-conflict-unit @R-change-target @R-reviewable-who
  Scenario: #34 changeTargetConflict → markReviewable → changeTargetConflict
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    When 改目標分支，同步後有衝突
    Then 狀態不變

  @R-conflict-unit @R-change-target @R-reviewable-who @R-conflict-write @R-conflict-adopt
  Scenario: #35 changeTargetConflict → markReviewable → resolveConflict
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    When 作者解掉一個衝突中的資源，還有其他衝突
    Then 狀態不變

  @R-conflict-unit @R-change-target @R-reviewable-who @R-conflict-write @R-conflict-adopt @R-conflict-done
  Scenario: #36 changeTargetConflict → markReviewable → resolveLastConflict
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    When 作者解掉最後一個衝突中的資源
    Then 沒有衝突中的資源

  @R-conflict-unit @R-change-target @R-reviewable-who @R-clean-sync
  Scenario: #37 changeTargetConflict → markReviewable → targetAdvancedClean
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    When 目標分支前進，同步後沒有衝突
    Then 狀態不變

  @R-conflict-unit @R-change-target @R-reviewable-who
  Scenario: #38 changeTargetConflict → markReviewable → targetAdvancedConflict
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    When 目標分支前進，同步後有衝突
    Then 狀態不變

  @R-conflict-unit @R-change-target @R-reviewable-who @R-claim
  Scenario: #39 changeTargetConflict → markReviewable → verifiedMergeCommitSeen
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    When fetch 之後，目標分支上出現這個變更集、簽章驗得過的 merge commit
    Then 變更集已 merge
    And merge 已經落地

  @R-conflict-unit @R-change-target @R-reviewable-who @R-write-seq
  Scenario: #40 changeTargetConflict → markReviewable → write
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    When 作者寫入一個沒有衝突的資源
    Then 狀態不變

  @R-conflict-unit @R-change-target @R-claim @R-abandon-who
  Scenario: #41 changeTargetConflict → unverifiedMergeTrailerSeen → abandon
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 有權限的人放棄變更集
    Then 變更集已放棄

  @R-conflict-unit @R-change-target @R-claim
  Scenario: #42 changeTargetConflict → unverifiedMergeTrailerSeen → changeTargetClean
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 改目標分支，同步後沒有衝突
    Then 狀態不變

  @R-conflict-unit @R-change-target @R-claim
  Scenario: #43 changeTargetConflict → unverifiedMergeTrailerSeen → changeTargetConflict
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 改目標分支，同步後有衝突
    Then 狀態不變

  @R-conflict-unit @R-change-target @R-claim @R-claim-clear
  Scenario: #44 changeTargetConflict → unverifiedMergeTrailerSeen → claimCleared
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 有權限的人確認那個 commit 不是這個變更集的 merge，解除標記
    Then 沒有「自稱已 merge」的標記

  @R-conflict-unit @R-change-target @R-claim @R-reviewable-who
  Scenario: #45 changeTargetConflict → unverifiedMergeTrailerSeen → markReviewable
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 作者把變更集標成可以審查
    Then 變更集可以審查

  @R-conflict-unit @R-change-target @R-claim @R-conflict-write @R-conflict-adopt
  Scenario: #46 changeTargetConflict → unverifiedMergeTrailerSeen → resolveConflict
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 作者解掉一個衝突中的資源，還有其他衝突
    Then 狀態不變

  @R-conflict-unit @R-change-target @R-claim @R-conflict-write @R-conflict-adopt @R-conflict-done
  Scenario: #47 changeTargetConflict → unverifiedMergeTrailerSeen → resolveLastConflict
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 作者解掉最後一個衝突中的資源
    Then 沒有衝突中的資源

  @R-conflict-unit @R-change-target @R-claim @R-clean-sync
  Scenario: #48 changeTargetConflict → unverifiedMergeTrailerSeen → targetAdvancedClean
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 目標分支前進，同步後沒有衝突
    Then 狀態不變

  @R-conflict-unit @R-change-target @R-claim
  Scenario: #49 changeTargetConflict → unverifiedMergeTrailerSeen → targetAdvancedConflict
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 目標分支前進，同步後有衝突
    Then 狀態不變

  @R-conflict-unit @R-change-target @R-claim
  Scenario: #50 changeTargetConflict → unverifiedMergeTrailerSeen → verifiedMergeCommitSeen
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When fetch 之後，目標分支上出現這個變更集、簽章驗得過的 merge commit
    Then 變更集已 merge
    And merge 已經落地

  @R-conflict-unit @R-change-target @R-claim @R-write-seq
  Scenario: #51 changeTargetConflict → unverifiedMergeTrailerSeen → write
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 作者寫入一個沒有衝突的資源
    Then 狀態不變

  @R-reviewable-who @R-approval-rule @R-abandon-who
  Scenario: #52 markReviewable → approvalsSatisfied → abandon
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 有權限的人放棄變更集
    Then 變更集已放棄

  @R-reviewable-who @R-approval-rule @R-withdraw
  Scenario: #53 markReviewable → approvalsSatisfied → approvalWithdrawn
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 核准人撤回核准，核准規則不再滿足
    Then 核准規則未滿足

  @R-reviewable-who @R-approval-rule @R-conflict-unit @R-change-target
  Scenario: #54 markReviewable → approvalsSatisfied → changeTargetClean
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 改目標分支，同步後沒有衝突
    Then 核准規則未滿足

  @R-reviewable-who @R-approval-rule @R-conflict-unit @R-change-target
  Scenario: #55 markReviewable → approvalsSatisfied → changeTargetConflict
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 改目標分支，同步後有衝突
    Then 核准規則未滿足
    And 有衝突中的資源

  @R-reviewable-who @R-approval-rule @R-conflict-unit @R-clean-sync
  Scenario: #56 markReviewable → approvalsSatisfied → targetAdvancedClean
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 目標分支前進，同步後沒有衝突
    Then 狀態不變

  @R-reviewable-who @R-approval-rule @R-conflict-unit
  Scenario: #57 markReviewable → approvalsSatisfied → targetAdvancedConflict
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 目標分支前進，同步後有衝突
    Then 有衝突中的資源

  @R-reviewable-who @R-approval-rule @R-claim
  Scenario: #58 markReviewable → approvalsSatisfied → verifiedMergeCommitSeen
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When fetch 之後，目標分支上出現這個變更集、簽章驗得過的 merge commit
    Then 變更集已 merge
    And merge 已經落地

  @R-reviewable-who @R-approval-rule @R-write-seq
  Scenario: #59 markReviewable → approvalsSatisfied → write
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 作者寫入一個沒有衝突的資源
    Then 核准規則未滿足

  @R-reviewable-who @R-claim @R-abandon-who
  Scenario: #60 markReviewable → unverifiedMergeTrailerSeen → abandon
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 有權限的人放棄變更集
    Then 變更集已放棄

  @R-reviewable-who @R-claim @R-approval-rule
  Scenario: #61 markReviewable → unverifiedMergeTrailerSeen → approvalsSatisfied
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 最後一個需要的核准給出，核准規則滿足
    Then 核准規則已滿足

  @R-reviewable-who @R-claim @R-conflict-unit @R-change-target
  Scenario: #62 markReviewable → unverifiedMergeTrailerSeen → changeTargetClean
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 改目標分支，同步後沒有衝突
    Then 狀態不變

  @R-reviewable-who @R-claim @R-conflict-unit @R-change-target
  Scenario: #63 markReviewable → unverifiedMergeTrailerSeen → changeTargetConflict
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 改目標分支，同步後有衝突
    Then 有衝突中的資源

  @R-reviewable-who @R-claim @R-claim-clear
  Scenario: #64 markReviewable → unverifiedMergeTrailerSeen → claimCleared
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 有權限的人確認那個 commit 不是這個變更集的 merge，解除標記
    Then 沒有「自稱已 merge」的標記

  @R-reviewable-who @R-claim @R-conflict-unit @R-clean-sync
  Scenario: #65 markReviewable → unverifiedMergeTrailerSeen → targetAdvancedClean
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 目標分支前進，同步後沒有衝突
    Then 狀態不變

  @R-reviewable-who @R-claim @R-conflict-unit
  Scenario: #66 markReviewable → unverifiedMergeTrailerSeen → targetAdvancedConflict
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 目標分支前進，同步後有衝突
    Then 有衝突中的資源

  @R-reviewable-who @R-claim
  Scenario: #67 markReviewable → unverifiedMergeTrailerSeen → verifiedMergeCommitSeen
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When fetch 之後，目標分支上出現這個變更集、簽章驗得過的 merge commit
    Then 變更集已 merge
    And merge 已經落地

  @R-reviewable-who @R-claim @R-write-seq
  Scenario: #68 markReviewable → unverifiedMergeTrailerSeen → write
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 作者寫入一個沒有衝突的資源
    Then 狀態不變

  @R-conflict-unit @R-change-target @R-reviewable-who @R-approval-rule @R-abandon-who
  Scenario: #69 changeTargetConflict → markReviewable → approvalsSatisfied → abandon
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 有權限的人放棄變更集
    Then 變更集已放棄

  @R-conflict-unit @R-change-target @R-reviewable-who @R-approval-rule @R-withdraw
  Scenario: #70 changeTargetConflict → markReviewable → approvalsSatisfied → approvalWithdrawn
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 核准人撤回核准，核准規則不再滿足
    Then 核准規則未滿足

  @R-conflict-unit @R-change-target @R-reviewable-who @R-approval-rule
  Scenario: #71 changeTargetConflict → markReviewable → approvalsSatisfied → changeTargetClean
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 改目標分支，同步後沒有衝突
    Then 核准規則未滿足

  @R-conflict-unit @R-change-target @R-reviewable-who @R-approval-rule
  Scenario: #72 changeTargetConflict → markReviewable → approvalsSatisfied → changeTargetConflict
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 改目標分支，同步後有衝突
    Then 核准規則未滿足

  @R-conflict-unit @R-change-target @R-reviewable-who @R-approval-rule @R-conflict-write @R-conflict-adopt
  Scenario: #73 changeTargetConflict → markReviewable → approvalsSatisfied → resolveConflict
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 作者解掉一個衝突中的資源，還有其他衝突
    Then 核准規則未滿足

  @R-conflict-unit @R-change-target @R-reviewable-who @R-approval-rule @R-conflict-write @R-conflict-adopt @R-conflict-done
  Scenario: #74 changeTargetConflict → markReviewable → approvalsSatisfied → resolveLastConflict
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 作者解掉最後一個衝突中的資源
    Then 核准規則未滿足
    And 沒有衝突中的資源

  @R-conflict-unit @R-change-target @R-reviewable-who @R-approval-rule @R-clean-sync
  Scenario: #75 changeTargetConflict → markReviewable → approvalsSatisfied → targetAdvancedClean
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 目標分支前進，同步後沒有衝突
    Then 狀態不變

  @R-conflict-unit @R-change-target @R-reviewable-who @R-approval-rule
  Scenario: #76 changeTargetConflict → markReviewable → approvalsSatisfied → targetAdvancedConflict
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 目標分支前進，同步後有衝突
    Then 狀態不變

  @R-conflict-unit @R-change-target @R-reviewable-who @R-approval-rule @R-claim
  Scenario: #77 changeTargetConflict → markReviewable → approvalsSatisfied → verifiedMergeCommitSeen
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When fetch 之後，目標分支上出現這個變更集、簽章驗得過的 merge commit
    Then 變更集已 merge
    And merge 已經落地

  @R-conflict-unit @R-change-target @R-reviewable-who @R-approval-rule @R-write-seq
  Scenario: #78 changeTargetConflict → markReviewable → approvalsSatisfied → write
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    When 作者寫入一個沒有衝突的資源
    Then 核准規則未滿足

  @R-conflict-unit @R-change-target @R-reviewable-who @R-claim @R-abandon-who
  Scenario: #79 changeTargetConflict → markReviewable → unverifiedMergeTrailerSeen → abandon
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 有權限的人放棄變更集
    Then 變更集已放棄

  @R-conflict-unit @R-change-target @R-reviewable-who @R-claim @R-approval-rule
  Scenario: #80 changeTargetConflict → markReviewable → unverifiedMergeTrailerSeen → approvalsSatisfied
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 最後一個需要的核准給出，核准規則滿足
    Then 核准規則已滿足

  @R-conflict-unit @R-change-target @R-reviewable-who @R-claim
  Scenario: #81 changeTargetConflict → markReviewable → unverifiedMergeTrailerSeen → changeTargetClean
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 改目標分支，同步後沒有衝突
    Then 狀態不變

  @R-conflict-unit @R-change-target @R-reviewable-who @R-claim
  Scenario: #82 changeTargetConflict → markReviewable → unverifiedMergeTrailerSeen → changeTargetConflict
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 改目標分支，同步後有衝突
    Then 狀態不變

  @R-conflict-unit @R-change-target @R-reviewable-who @R-claim @R-claim-clear
  Scenario: #83 changeTargetConflict → markReviewable → unverifiedMergeTrailerSeen → claimCleared
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 有權限的人確認那個 commit 不是這個變更集的 merge，解除標記
    Then 沒有「自稱已 merge」的標記

  @R-conflict-unit @R-change-target @R-reviewable-who @R-claim @R-conflict-write @R-conflict-adopt
  Scenario: #84 changeTargetConflict → markReviewable → unverifiedMergeTrailerSeen → resolveConflict
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 作者解掉一個衝突中的資源，還有其他衝突
    Then 狀態不變

  @R-conflict-unit @R-change-target @R-reviewable-who @R-claim @R-conflict-write @R-conflict-adopt @R-conflict-done
  Scenario: #85 changeTargetConflict → markReviewable → unverifiedMergeTrailerSeen → resolveLastConflict
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 作者解掉最後一個衝突中的資源
    Then 沒有衝突中的資源

  @R-conflict-unit @R-change-target @R-reviewable-who @R-claim @R-clean-sync
  Scenario: #86 changeTargetConflict → markReviewable → unverifiedMergeTrailerSeen → targetAdvancedClean
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 目標分支前進，同步後沒有衝突
    Then 狀態不變

  @R-conflict-unit @R-change-target @R-reviewable-who @R-claim
  Scenario: #87 changeTargetConflict → markReviewable → unverifiedMergeTrailerSeen → targetAdvancedConflict
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 目標分支前進，同步後有衝突
    Then 狀態不變

  @R-conflict-unit @R-change-target @R-reviewable-who @R-claim
  Scenario: #88 changeTargetConflict → markReviewable → unverifiedMergeTrailerSeen → verifiedMergeCommitSeen
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When fetch 之後，目標分支上出現這個變更集、簽章驗得過的 merge commit
    Then 變更集已 merge
    And merge 已經落地

  @R-conflict-unit @R-change-target @R-reviewable-who @R-claim @R-write-seq
  Scenario: #89 changeTargetConflict → markReviewable → unverifiedMergeTrailerSeen → write
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 作者寫入一個沒有衝突的資源
    Then 狀態不變

  @R-reviewable-who @R-approval-rule @R-merge-who @R-crash
  Scenario: #90 markReviewable → approvalsSatisfied → merge → serviceCrashed
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    When 服務在 merge 中途崩潰後重新啟動
    Then 沒有進行中的 merge

  @R-reviewable-who @R-approval-rule @R-claim @R-abandon-who
  Scenario: #91 markReviewable → approvalsSatisfied → unverifiedMergeTrailerSeen → abandon
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 有權限的人放棄變更集
    Then 變更集已放棄

  @R-reviewable-who @R-approval-rule @R-claim @R-withdraw
  Scenario: #92 markReviewable → approvalsSatisfied → unverifiedMergeTrailerSeen → approvalWithdrawn
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 核准人撤回核准，核准規則不再滿足
    Then 核准規則未滿足

  @R-reviewable-who @R-approval-rule @R-claim @R-conflict-unit @R-change-target
  Scenario: #93 markReviewable → approvalsSatisfied → unverifiedMergeTrailerSeen → changeTargetClean
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 改目標分支，同步後沒有衝突
    Then 核准規則未滿足

  @R-reviewable-who @R-approval-rule @R-claim @R-conflict-unit @R-change-target
  Scenario: #94 markReviewable → approvalsSatisfied → unverifiedMergeTrailerSeen → changeTargetConflict
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 改目標分支，同步後有衝突
    Then 核准規則未滿足
    And 有衝突中的資源

  @R-reviewable-who @R-approval-rule @R-claim @R-claim-clear
  Scenario: #95 markReviewable → approvalsSatisfied → unverifiedMergeTrailerSeen → claimCleared
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 有權限的人確認那個 commit 不是這個變更集的 merge，解除標記
    Then 沒有「自稱已 merge」的標記

  @R-reviewable-who @R-approval-rule @R-claim @R-conflict-unit @R-clean-sync
  Scenario: #96 markReviewable → approvalsSatisfied → unverifiedMergeTrailerSeen → targetAdvancedClean
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 目標分支前進，同步後沒有衝突
    Then 狀態不變

  @R-reviewable-who @R-approval-rule @R-claim @R-conflict-unit
  Scenario: #97 markReviewable → approvalsSatisfied → unverifiedMergeTrailerSeen → targetAdvancedConflict
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 目標分支前進，同步後有衝突
    Then 有衝突中的資源

  @R-reviewable-who @R-approval-rule @R-claim
  Scenario: #98 markReviewable → approvalsSatisfied → unverifiedMergeTrailerSeen → verifiedMergeCommitSeen
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When fetch 之後，目標分支上出現這個變更集、簽章驗得過的 merge commit
    Then 變更集已 merge
    And merge 已經落地

  @R-reviewable-who @R-approval-rule @R-claim @R-write-seq
  Scenario: #99 markReviewable → approvalsSatisfied → unverifiedMergeTrailerSeen → write
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 作者寫入一個沒有衝突的資源
    Then 核准規則未滿足

  @R-conflict-unit @R-change-target @R-reviewable-who @R-approval-rule @R-claim @R-abandon-who
  Scenario: #100 changeTargetConflict → markReviewable → approvalsSatisfied → unverifiedMergeTrailerSeen → abandon
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 有權限的人放棄變更集
    Then 變更集已放棄

  @R-conflict-unit @R-change-target @R-reviewable-who @R-approval-rule @R-claim @R-withdraw
  Scenario: #101 changeTargetConflict → markReviewable → approvalsSatisfied → unverifiedMergeTrailerSeen → approvalWithdrawn
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 核准人撤回核准，核准規則不再滿足
    Then 核准規則未滿足

  @R-conflict-unit @R-change-target @R-reviewable-who @R-approval-rule @R-claim
  Scenario: #102 changeTargetConflict → markReviewable → approvalsSatisfied → unverifiedMergeTrailerSeen → changeTargetClean
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 改目標分支，同步後沒有衝突
    Then 核准規則未滿足

  @R-conflict-unit @R-change-target @R-reviewable-who @R-approval-rule @R-claim
  Scenario: #103 changeTargetConflict → markReviewable → approvalsSatisfied → unverifiedMergeTrailerSeen → changeTargetConflict
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 改目標分支，同步後有衝突
    Then 核准規則未滿足

  @R-conflict-unit @R-change-target @R-reviewable-who @R-approval-rule @R-claim @R-claim-clear
  Scenario: #104 changeTargetConflict → markReviewable → approvalsSatisfied → unverifiedMergeTrailerSeen → claimCleared
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 有權限的人確認那個 commit 不是這個變更集的 merge，解除標記
    Then 沒有「自稱已 merge」的標記

  @R-conflict-unit @R-change-target @R-reviewable-who @R-approval-rule @R-claim @R-conflict-write @R-conflict-adopt
  Scenario: #105 changeTargetConflict → markReviewable → approvalsSatisfied → unverifiedMergeTrailerSeen → resolveConflict
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 作者解掉一個衝突中的資源，還有其他衝突
    Then 核准規則未滿足

  @R-conflict-unit @R-change-target @R-reviewable-who @R-approval-rule @R-claim @R-conflict-write @R-conflict-adopt @R-conflict-done
  Scenario: #106 changeTargetConflict → markReviewable → approvalsSatisfied → unverifiedMergeTrailerSeen → resolveLastConflict
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 作者解掉最後一個衝突中的資源
    Then 核准規則未滿足
    And 沒有衝突中的資源

  @R-conflict-unit @R-change-target @R-reviewable-who @R-approval-rule @R-claim @R-clean-sync
  Scenario: #107 changeTargetConflict → markReviewable → approvalsSatisfied → unverifiedMergeTrailerSeen → targetAdvancedClean
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 目標分支前進，同步後沒有衝突
    Then 狀態不變

  @R-conflict-unit @R-change-target @R-reviewable-who @R-approval-rule @R-claim
  Scenario: #108 changeTargetConflict → markReviewable → approvalsSatisfied → unverifiedMergeTrailerSeen → targetAdvancedConflict
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 目標分支前進，同步後有衝突
    Then 狀態不變

  @R-conflict-unit @R-change-target @R-reviewable-who @R-approval-rule @R-claim
  Scenario: #109 changeTargetConflict → markReviewable → approvalsSatisfied → unverifiedMergeTrailerSeen → verifiedMergeCommitSeen
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When fetch 之後，目標分支上出現這個變更集、簽章驗得過的 merge commit
    Then 變更集已 merge
    And merge 已經落地

  @R-conflict-unit @R-change-target @R-reviewable-who @R-approval-rule @R-claim @R-write-seq
  Scenario: #110 changeTargetConflict → markReviewable → approvalsSatisfied → unverifiedMergeTrailerSeen → write
    Given 一個剛開的變更集
    And 改目標分支，同步後有衝突
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 作者寫入一個沒有衝突的資源
    Then 核准規則未滿足

  @R-reviewable-who @R-approval-rule @R-merge-who @R-crash
  Scenario: #111 markReviewable → approvalsSatisfied → merge → fetched → serviceCrashed
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    When 服務在 merge 中途崩潰後重新啟動
    Then 沒有進行中的 merge

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit
  Scenario: #112 markReviewable → approvalsSatisfied → merge → fetched → syncConflict
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    When 同步到最新的目標分支，發現衝突
    Then 沒有進行中的 merge
    And 有衝突中的資源

  @R-reviewable-who @R-approval-rule @R-merge-who @R-claim @R-claim-clear
  Scenario: #113 markReviewable → approvalsSatisfied → merge → unverifiedMergeTrailerSeen → claimCleared
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 有權限的人確認那個 commit 不是這個變更集的 merge，解除標記
    Then 沒有「自稱已 merge」的標記

  @R-reviewable-who @R-approval-rule @R-merge-who @R-claim
  Scenario: #114 markReviewable → approvalsSatisfied → merge → unverifiedMergeTrailerSeen → fetched
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 服務 fetch 目標分支完成
    Then merge 正在同步

  @R-reviewable-who @R-approval-rule @R-merge-who @R-claim @R-crash
  Scenario: #115 markReviewable → approvalsSatisfied → merge → unverifiedMergeTrailerSeen → serviceCrashed
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 服務在 merge 中途崩潰後重新啟動
    Then 沒有進行中的 merge

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge
  Scenario: #116 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksFail
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    When 合併前的限制有一項沒通過
    Then 沒有進行中的 merge

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-crash
  Scenario: #117 markReviewable → approvalsSatisfied → merge → fetched → syncClean → serviceCrashed
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    When 服務在 merge 中途崩潰後重新啟動
    Then 沒有進行中的 merge

  @R-reviewable-who @R-approval-rule @R-merge-who @R-claim @R-claim-clear
  Scenario: #118 markReviewable → approvalsSatisfied → merge → fetched → unverifiedMergeTrailerSeen → claimCleared
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 有權限的人確認那個 commit 不是這個變更集的 merge，解除標記
    Then 沒有「自稱已 merge」的標記

  @R-reviewable-who @R-approval-rule @R-merge-who @R-claim @R-crash
  Scenario: #119 markReviewable → approvalsSatisfied → merge → fetched → unverifiedMergeTrailerSeen → serviceCrashed
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 服務在 merge 中途崩潰後重新啟動
    Then 沒有進行中的 merge

  @R-reviewable-who @R-approval-rule @R-merge-who @R-claim @R-conflict-unit
  Scenario: #120 markReviewable → approvalsSatisfied → merge → fetched → unverifiedMergeTrailerSeen → syncClean
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 同步到最新的目標分支，沒有衝突
    Then merge 正在檢查合併前的限制

  @R-reviewable-who @R-approval-rule @R-merge-who @R-claim @R-conflict-unit
  Scenario: #121 markReviewable → approvalsSatisfied → merge → fetched → unverifiedMergeTrailerSeen → syncConflict
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 同步到最新的目標分支，發現衝突
    Then 沒有進行中的 merge
    And 有衝突中的資源

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-crash
  Scenario: #122 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → serviceCrashed
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    When 服務在 merge 中途崩潰後重新啟動
    Then 沒有進行中的 merge

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-claim @R-premerge
  Scenario: #123 markReviewable → approvalsSatisfied → merge → fetched → syncClean → unverifiedMergeTrailerSeen → checksFail
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 合併前的限制有一項沒通過
    Then 沒有進行中的 merge

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-claim @R-premerge
  Scenario: #124 markReviewable → approvalsSatisfied → merge → fetched → syncClean → unverifiedMergeTrailerSeen → checksPass
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 合併前的限制全部通過
    Then merge 正在產生 commit

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-claim @R-claim-clear
  Scenario: #125 markReviewable → approvalsSatisfied → merge → fetched → syncClean → unverifiedMergeTrailerSeen → claimCleared
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 有權限的人確認那個 commit 不是這個變更集的 merge，解除標記
    Then 沒有「自稱已 merge」的標記

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-claim @R-crash
  Scenario: #126 markReviewable → approvalsSatisfied → merge → fetched → syncClean → unverifiedMergeTrailerSeen → serviceCrashed
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 服務在 merge 中途崩潰後重新啟動
    Then 沒有進行中的 merge

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash
  Scenario: #127 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → pushAccepted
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
  Scenario: #128 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → pushRejectedNonFastForward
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
  Scenario: #129 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → pushRejectedPermission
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
  Scenario: #130 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → pushRetryExhausted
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
  Scenario: #131 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → serviceCrashed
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

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-claim @R-claim-clear
  Scenario: #132 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → unverifiedMergeTrailerSeen → claimCleared
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 有權限的人確認那個 commit 不是這個變更集的 merge，解除標記
    Then 沒有「自稱已 merge」的標記

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-claim @R-squash
  Scenario: #133 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → unverifiedMergeTrailerSeen → committed
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 服務把變更集 squash 成一個 commit 並記下它
    Then merge 正在 push

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-claim @R-crash
  Scenario: #134 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → unverifiedMergeTrailerSeen → serviceCrashed
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 服務在 merge 中途崩潰後重新啟動
    Then 沒有進行中的 merge

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash @R-landed
  Scenario: #135 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → pushOutcomeUnknown → mergeLandedDetected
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
  Scenario: #136 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → pushOutcomeUnknown → mergeNotLandedConfirmed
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

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash @R-claim @R-claim-clear
  Scenario: #137 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → unverifiedMergeTrailerSeen → claimCleared
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    And 服務把變更集 squash 成一個 commit 並記下它
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 有權限的人確認那個 commit 不是這個變更集的 merge，解除標記
    Then 沒有「自稱已 merge」的標記

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash @R-claim
  Scenario: #138 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → unverifiedMergeTrailerSeen → pushAccepted
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    And 服務把變更集 squash 成一個 commit 並記下它
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 遠端接受 push
    Then 變更集已 merge
    And merge 已經落地

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash @R-claim @R-landed
  Scenario: #139 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → unverifiedMergeTrailerSeen → pushOutcomeUnknown
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    And 服務把變更集 squash 成一個 commit 並記下它
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When push 沒有得到明確的結果
    Then merge 的落地未定

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash @R-claim @R-push-nonff
  Scenario: #140 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → unverifiedMergeTrailerSeen → pushRejectedNonFastForward
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    And 服務把變更集 squash 成一個 commit 並記下它
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When push 因為 non-fast-forward 被拒絕，還沒到重試上限
    Then merge 正在 fetch

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash @R-claim @R-push-perm
  Scenario: #141 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → unverifiedMergeTrailerSeen → pushRejectedPermission
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    And 服務把變更集 squash 成一個 commit 並記下它
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When push 因為權限或分支保護被拒絕
    Then 沒有進行中的 merge

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash @R-claim @R-push-nonff
  Scenario: #142 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → unverifiedMergeTrailerSeen → pushRetryExhausted
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    And 服務把變更集 squash 成一個 commit 並記下它
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When push 因為 non-fast-forward 被拒絕，已到重試上限
    Then 沒有進行中的 merge

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash @R-claim @R-crash
  Scenario: #143 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → unverifiedMergeTrailerSeen → serviceCrashed
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    And 服務把變更集 squash 成一個 commit 並記下它
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 服務在 merge 中途崩潰後重新啟動
    Then merge 的落地未定

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash @R-landed @R-abandon-who @R-abandon-unknown
  Scenario: #144 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → pushOutcomeUnknown → abandonWhileOutcomeUnknown → mergeLandedDetected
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

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash @R-landed @R-abandon-who @R-abandon-unknown
  Scenario: #145 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → pushOutcomeUnknown → abandonWhileOutcomeUnknown → mergeNotLandedAfterAbandon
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

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash @R-landed @R-repush
  Scenario: #146 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → pushOutcomeUnknown → retryMerge → pushAccepted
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
  Scenario: #147 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → pushOutcomeUnknown → retryMerge → pushOutcomeUnknown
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

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash @R-landed @R-repush @R-repush-rejected
  Scenario: #148 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → pushOutcomeUnknown → retryMerge → repushRejected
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

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash @R-landed @R-repush @R-crash
  Scenario: #149 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → pushOutcomeUnknown → retryMerge → serviceCrashed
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

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash @R-landed @R-claim @R-claim-clear
  Scenario: #150 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → pushOutcomeUnknown → unverifiedMergeTrailerSeen → claimCleared
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    And 服務把變更集 squash 成一個 commit 並記下它
    And push 沒有得到明確的結果
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 有權限的人確認那個 commit 不是這個變更集的 merge，解除標記
    Then 沒有「自稱已 merge」的標記

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash @R-landed @R-claim
  Scenario: #151 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → pushOutcomeUnknown → unverifiedMergeTrailerSeen → mergeLandedDetected
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    And 服務把變更集 squash 成一個 commit 並記下它
    And push 沒有得到明確的結果
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 遠端的目標分支含有記下的那個 commit
    Then 變更集已 merge
    And merge 已經落地

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash @R-landed @R-claim
  Scenario: #152 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → pushOutcomeUnknown → unverifiedMergeTrailerSeen → mergeNotLandedConfirmed
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    And 服務把變更集 squash 成一個 commit 並記下它
    And push 沒有得到明確的結果
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 目標分支移到不含那個 commit 的地方，或被刪除
    Then 沒有進行中的 merge

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash @R-landed @R-claim @R-repush
  Scenario: #153 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → pushOutcomeUnknown → unverifiedMergeTrailerSeen → retryMerge
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    And 服務把變更集 squash 成一個 commit 並記下它
    And push 沒有得到明確的結果
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 有「merge 變更集」權限的人重按 merge
    Then merge 正在重推同一個 commit

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash @R-landed @R-repush @R-claim @R-claim-clear
  Scenario: #154 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → pushOutcomeUnknown → retryMerge → unverifiedMergeTrailerSeen → claimCleared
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
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 有權限的人確認那個 commit 不是這個變更集的 merge，解除標記
    Then 沒有「自稱已 merge」的標記

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash @R-landed @R-repush @R-claim
  Scenario: #155 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → pushOutcomeUnknown → retryMerge → unverifiedMergeTrailerSeen → pushAccepted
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
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 遠端接受 push
    Then 變更集已 merge
    And merge 已經落地

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash @R-landed @R-repush @R-claim
  Scenario: #156 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → pushOutcomeUnknown → retryMerge → unverifiedMergeTrailerSeen → pushOutcomeUnknown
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
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When push 沒有得到明確的結果
    Then merge 的落地未定

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash @R-landed @R-repush @R-claim @R-repush-rejected
  Scenario: #157 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → pushOutcomeUnknown → retryMerge → unverifiedMergeTrailerSeen → repushRejected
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
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 重推被遠端明確拒絕
    Then merge 的落地未定

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash @R-landed @R-repush @R-claim @R-crash
  Scenario: #158 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → pushOutcomeUnknown → retryMerge → unverifiedMergeTrailerSeen → serviceCrashed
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
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    When 服務在 merge 中途崩潰後重新啟動
    Then merge 的落地未定

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash @R-landed @R-claim @R-abandon-who @R-abandon-unknown
  Scenario: #159 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → pushOutcomeUnknown → unverifiedMergeTrailerSeen → abandonWhileOutcomeUnknown → mergeLandedDetected
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    And 服務把變更集 squash 成一個 commit 並記下它
    And push 沒有得到明確的結果
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    And 有權限的人在 merge 落地未定時放棄變更集
    When 遠端的目標分支含有記下的那個 commit
    Then 變更集已 merge
    And merge 已經落地

  @R-reviewable-who @R-approval-rule @R-merge-who @R-conflict-unit @R-premerge @R-squash @R-landed @R-claim @R-abandon-who @R-abandon-unknown
  Scenario: #160 markReviewable → approvalsSatisfied → merge → fetched → syncClean → checksPass → committed → pushOutcomeUnknown → unverifiedMergeTrailerSeen → abandonWhileOutcomeUnknown → mergeNotLandedAfterAbandon
    Given 一個剛開的變更集
    And 作者把變更集標成可以審查
    And 最後一個需要的核准給出，核准規則滿足
    And 有「merge 變更集」權限的人執行 merge
    And 服務 fetch 目標分支完成
    And 同步到最新的目標分支，沒有衝突
    And 合併前的限制全部通過
    And 服務把變更集 squash 成一個 commit 並記下它
    And push 沒有得到明確的結果
    And fetch 之後，目標分支上出現帶這個變更集 trailer、簽章驗不過的 commit
    And 有權限的人在 merge 落地未定時放棄變更集
    When 放棄之後，目標分支移到不含那個 commit 的地方，或被刪除
    Then 變更集已放棄
    And 沒有進行中的 merge