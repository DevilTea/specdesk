### lifecycle：D132：開啟 → 已 merge／已放棄。abandonedPendingOutcome 是 D219 隱含的第四個狀態

```mermaid
stateDiagram-v2
  [*] --> open
  open --> merged: merged
  open --> abandoned: abandon
  open --> abandonedPendingOutcome: abandonWhileUnknown
  abandonedPendingOutcome --> merged: merged
  abandonedPendingOutcome --> abandoned: notLanded
  merged --> [*]
  abandoned --> [*]
```

### review：草稿旗標（D132、D145）

```mermaid
stateDiagram-v2
  [*] --> draft
  draft --> reviewable: markReviewable
```

### approval：核准規則是否滿足（D124）。條件本身在 Rule；這裡只有結果

```mermaid
stateDiagram-v2
  [*] --> unsatisfied
  unsatisfied --> unsatisfied: void
  unsatisfied --> satisfied: satisfied
  satisfied --> unsatisfied: void / withdrawn
```

### sync：和目標分支的同步（D133、D176）

```mermaid
stateDiagram-v2
  [*] --> inSync
  inSync --> inSync: advancedClean
  inSync --> conflicted: conflictFound
  conflicted --> conflicted: advancedClean / conflictFound / resolveSome
  conflicted --> inSync: resolveLast
```

### claim：「自稱已 merge」標記（D216、D218）

```mermaid
stateDiagram-v2
  [*] --> clear
  clear --> claimed: flag
  claimed --> clear: clear
```

### merge：一次 merge（23 §5 第 2、5 點）

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> fetching: start
  idle --> done: detectedOnRemote
  fetching --> syncing: fetched
  fetching --> idle: crashed
  syncing --> checking: syncClean
  syncing --> idle: syncConflict / crashed
  checking --> committing: checksPass
  checking --> idle: checksFail / crashed
  committing --> pushing: committed
  committing --> idle: crashed
  pushing --> done: pushAccepted
  pushing --> fetching: pushRejectedNonFastForward
  pushing --> idle: pushRetryExhausted / pushRejectedPermission
  pushing --> unknown: pushOutcomeUnknown / crashed
  unknown --> repushing: retryPush
  unknown --> done: landed
  unknown --> idle: notLanded
  repushing --> done: pushAccepted
  repushing --> unknown: repushRejected / pushOutcomeUnknown / crashed
  done --> [*]
```

