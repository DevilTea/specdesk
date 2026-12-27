# 狀態模型（補格式組 4）：工作項目

[← RFC 索引](../rfc/README.md)

- 狀態：**還沒開始實作**。語意在 [17 狀態模型](../rfc/domains/17-state-model.md)，決定是 D501–D503、D553–D562；設計過程和驗算在 [research/state-model](../rfc/research/state-model.md)。
- 排在哪裡：[phase-1.md](phase-1.md)「補格式」的組 4，0.2.0 出版之後先做（D532）。
- §4 的格式細節還沒定，4a (1) 開工前要定完；其他的不用等。
- 遇到 17 章沒寫或寫得不清楚的，先改 17 章再實作（AGENTS.md「權威來源」）。

## 1. 分成哪幾個 PR

| 項目 | 內容 | 要先有 |
| --- | --- | --- |
| 4a (1) 格式和寫法檢查 | 名詞的 `initial`、`per`、`outside: fixed`／`free`；Lifecycle 的 `per`；結果的 `whenExists`；Rule 的 `claims`；`fresh` 照 D556。只有格式、寫法檢查、儲存、MCP、顯示，不走狀態 | §4 定案 |
| 4a (2) 編譯過的求值器 | `bedrock/expression` 多一種編譯過、三值（是、否、不知道）的求值 | — |
| 4a (3) 走狀態 | `bedrock/transitions`、從規格推出「下一步」、四種主張（`invariant`、`reachability`、`recoverability`、`absence`）、反例重放、證據、和驗算 | (1)、(2) |
| 4b 最後一定會和時間 | `eventually`、`mustRun`、`outside: increasing`、`within` | 4a |
| 4c 接手一部分的 guard 抽象 | 17 章 §8.2 | 4a |

- (1) 和 (2) 可以同時做，互不相依。
- (1) merge 之後、(3) merge 之前，`claims` 寫得進去但沒有人檢查。這段時間每一條主張都要列成沒有查完，而且不出版（§4 第 14 列）。
- D503 (3)（操作的條件可以讀不會被它改到的 member）不在這裡，由 #369 做；引用它的規則，不另外寫一份。
- 4b 只加新東西，不改 4a 的結論。4c 是唯一會改變既有結論的一步，所以自己一個 PR。

## 2. 每一項都要符合的

1. 新欄位都是選填。拿 `specdesk-spec` 的唯讀複本跑，**新增 0 個錯誤**，既有的結論不變（4c 除外，見 §3.5）。
2. 驗收的答案來自 17 章和手推的題目，不從實作反推。
3. 改到行為的都有回歸測試；關鍵的規則改壞一處，測試要會紅。
4. `pnpm check` 通過；改到 `packages/` 時加跑 `pnpm packages:check`。
5. 診斷、句子、Workbench 的文案兩個語系都有（`tests/workbench-i18n-guard.test.ts`）。
6. 寬容或還查不到的地方寫進 [strictness.md](strictness.md)。
7. 沒有做完的，在 17 章照舊寫「還沒實作」，做完的標〔實作：#PR〕。`skills/` 和 `authoring.md` 跟著功能一起改，不提早。

## 3. 各項的驗收條件

### 3.1 4a (1) 格式和寫法檢查

- 17 章 §5.4 列的 A 級、B 級、D 級，每一種至少一個會報、一個不會報的測試；訊息寫出在哪裡補什麼。
- `per` 該寫沒寫時的訊息，照 17 章 §1.1 給出兩種寫法。只看主張牽連到的；沒有主張的規格不提醒。
- `whenExists`：合成的檢查把它引用的失敗結果當成有人給（D557 (4)）；例子列照 17 章 §8.5。
- `fresh`（D556）：
  - `operation.fresh_type` 收 enum、`boolean`、上下限都有寫的整數和 `ref`，選填的照舊是 B 級；
  - 原本會通過或擋下的 `choices` 規格重跑一次，列出每一個改變的結論和原因；既有規格的 `fresh` 不能多出錯誤；
  - 「以前挑過的」要走好幾步才看得到，這一項只管一次呼叫，照實寫在證據裡。
- 改名、搬移、移除、軟刪除、複製、衝突合併：引用的 ID 都跟著走（§4 第 9、10 列）。
- 舊版寫的檔案讀得進來，內容不變；新欄位沒寫時，digest 和以前相同。

### 3.2 4a (2) 編譯過的求值器

- **和現在的求值器相同**：每一種運算和型別都比，包括求不出值的原因（沒給的值、並列、除以零）；隨機的運算式加固定的題目，不同是 0。
- **三值照 17 章 §1.5**：`all`、`any` 從左往右，已經決定的不看後面；`isPresent`、`if`、量詞、決策表的一列也是。現在的求值器讀到任何一個不知道的值，整個就是不知道，`checks/subjects.mjs` 因此有 1 題不同；做完之後 26 題都要符合。
- **時間**：四個例子用它各在 10 秒 CPU 內（同一台機器上，現在的求值器有兩項過不了）：候補 5 人 `invariant`、訂單 3 張 `invariant`、候補 4 人 `eventually`、訂單 2 張 `eventually`。產品的引擎還沒有，先用 [prototype](../research/2026-12-23-state-model-spike/README.md) 接上去量。
- 遇到它不會的運算，退回現在的求值器，或照實說不會；不能默默給別的答案。

### 3.3 4a (3) 走狀態

**驗算**（D553 (3)）：

- 窮舉的驗算放進產品的測試，**不和產品共用**求值、公平性、化簡和「哪些算相關」的程式。改它的人不看產品的引擎，只看 17 章。可以從 [oracle](../research/2026-12-23-state-model-spike/README.md) 改，照它重寫也可以。
- **114 種放回的錯**逐一放回產品的引擎，每一種都要有測試會紅。單獨放回抓不到的 82，和 103 一起放回要抓得到。產品裡沒有對應寫法的，逐一寫明為什麼不適用。
- 隨機對照：沒有用過的種子，**結論相反 0 份**，其他不同的逐份找到原因。種子和兩邊的 commit 在跑之前先寫下來並 commit；有一份相反，修好之後換一批。看過的編號列在 prototype 的 README。
- 對照的工具每一種「沒有問」「沒有印」都印出份數。先前寫的「第三批通過」不成立，就是因為工具默默略過一種。
- CI 跑固定的題目和一小段隨機的；大批的手動跑，結果檔進版控。

**固定的題目**：

- 第三次複查的八份小規格（prototype 的 `checks/rd/`），和 `checks/` 的其他題目。規則換過、檔案裡答案還是舊的那幾題，先改成照 17 章的答案。
- **38 條真實的主張結論不變**：全部寫明時，五章的 31 條是成立 28、不成立 3，另外 7 條成立。D558 還沒放開的寫法，另外用測試的開關照引擎的結論比；放開之前，產品要說沒有查完。
- 不讀資料的主張和 `bedrock/lifecycle` 比，1,218 條全部相同。
- 單步和產品的例子列比，全部相同。

**沒有對照過的寫法**（D558）：

- 用到清單以外的寫法時是沒有查完，寫出是哪一種、在哪裡。拿每一種沒有對照過的寫法各試一次；另外加一種測試裡假造的新運算，也要是沒有查完。
- 這個 PR 把驗算補到**合成的 Lifecycle** 和 **UUID 編號**，對照過才放開。產品現在沒有 `uuid` 型別，編號寫成 `text`，通常加 `pattern`，所以補的是帶 `pattern`、`maxLength` 的 `text`；`unit` 不影響值，也一起補。合成的 Lifecycle 至少包括：`member`、一個公開事件送到好幾個 member、`dispatch` 發出的 signal 經 `routes` 再送到、`final` 閘門、操作的條件讀不會被改到的 member。
- 盤點 `specdesk-spec` 改寫後的主張還卡在哪些寫法，列出每一種各擋住幾條，照數量排下一個。
- 操作的 invariant 降級（D561）和逐一檢查每一種步驟（17 章 §5.5）要各自和驗算比過才打開；沒比過就關著，merge 時寫明。

**D559**：prototype 和驗算都還沒有照它改。至少要有這些題目：各自遞增的兩種編號「永遠不同」是成立、限定大小；同一題改成文字編號是證明；「走得到兩個編號相同」是沒有查完；值會從一個流到另一個的不算；決策表和 `with` 比的也算。

**時間和狀態數的上限**：

- 一個主張預設最多 10 秒 CPU、300,000 個狀態，用完是沒有查完，寫出是哪一種用完；記憶體的上限實作時量。在背景的 worker 算，不擋寫入（D499）。
- 狀態數不多於 prototype：候補的 `invariant` 5 人 300 個、9 人 7,136 個，`absence` 8 人 29,297 個。CPU 時間：候補 5 人 `invariant` 在 10 秒內。
- 38 條主張每一條都在預設的上限內做完；prototype 最長的一條是 3.5 秒 CPU。
- 「成立」的主張，把每份清單各加一筆再跑一次，報告有幾條會變。會變的多，就比照時間，兩種大小都成立才寫成立；這要先改 17 章。

**證據和反例**：

- 輸出反例之前重放（17 章 §5.3）；對不上時不輸出，記成工具的錯誤。
- 「新造成的」照 17 章 §5.4 的表：只補 `per`、照出本來就有的問題，不算新造成的；拿掉條件、讓反例變成走得到，算。
- 每一項限定都出現在句子裡；沒有任何限定才標證明。

### 3.4 4b 最後一定會和時間

- 4a (3) 的驗算、放回的錯、隨機對照照樣做，範圍加上 `eventually`、`mustRun`、時間。放回的錯裡只和時間、保證有關的，在這裡抓到就可以。
- 訂單 3 張 `invariant`（有時間）、候補 4 人和訂單 2 張 `eventually`，各在 10 秒 CPU 內。
- 有時間的主張永遠不標證明；「走不到」「沒有路」一律是沒有查完（17 章 §5.2）。
- 4a 的結論一條都不變。
- 交接把每一條用到的 `mustRun` 列成「要由實作保證」；保證成功的另外列成假設（D502 (1)）。
- 有期限、主張不讀時間的規格要有專門的一組隨機對照：5063 就是這一種，被工具略過才漏掉。

### 3.5 4c 接手一部分的 guard 抽象

- 不讀資料的主張，兩邊結論相同。
- 讀資料而結論改變的，每一個都歸到 17 章 §8.2 列的四種原因之一；歸不到的是錯。
- 狀態模型沒有查完時，結論和假設說明與 merge 之前逐字相同。
- 先和產品的 `guard-abstraction.ts` 直接對照：`fixed` 的名詞、多台 member、整數以外的門檻。之前只對照過 prototype 自己寫的 guard 做法（單一狀態圖、整數門檻，1,800 個結論相同），而且是第二版跑的，之後沒有重跑。
- 真實規格的唯讀複本，列出每一條換過去的主張、換之前和換之後的結論。

## 4. 4a (1) 還沒定的格式細節

〔待定〕：下面是建議，還沒有定案；定了之後記進 [decisions.md](../rfc/decisions.md)，17 章 §9 一起改。

| # | 題目 | 建議 | 理由 | 代價，或另一個選擇 |
| --- | --- | --- | --- | --- |
| 1 | `per` 的形狀 | 名詞：`{ lifecycleId }`、`{ nounId }` 或 `"system"`；Lifecycle：同三種。存 ID，MCP 寫 `key`，欄名照既有引用的寫法 | 和錨點、`events` 一致，改名不用改引用 | 另一個選擇是一律物件（`{ system: true }`）：形狀一致，但是最常寫的那一種變長 |
| 2 | `initial` 的形狀 | 和例子列、`literal` 的值同一種寫法；「沒有值」寫 `null`，只限選填的名詞；清單整份寫 | 不多一套寫值的規則 | 省略是「不知道」，`null` 是「沒有」，要在訊息和 MCP 說明寫清楚 |
| 3 | `initial` 不合型別 | 自己的型別看得出來的是 A 級（`semantic.noun_initial_invalid`）；沿用別的名詞、或 `ref` 指不到的是 B 級（`noun.initial_type`、`noun.initial_ref_missing`） | D551 (1)：自己看得出來的寫入時拒絕 | 一律 B 級比較簡單，但是明顯寫錯的也存得下來 |
| 4 | `outside` 的值 | 4a 只收 `fixed`、`free`；寫 `increasing` 是 A 級，訊息說還沒做 | 收了卻不檢查，作者會以為有用 | 4b 之前寫不進去；另一個選擇是先收、標沒有查完 |
| 5 | `outside` 的組合不合（`fixed` 加 `initial`、有操作會改 `fixed`、寫在 `definedBy` 的名詞上） | 同一個名詞看得出來的是 A 級（`semantic.noun_outside_conflict`）；要看操作才知道的是 B 級（`noun.outside_changed`） | 同上。17 章 §5.4 現在寫「組合不合是 B 級」，要跟著改 | 照 17 章全部 B 級：不用改文字，但是和 D551 (1) 不一致 |
| 6 | `claims` 放在哪裡、元素的形狀 | `expression.claims`，是元素：`{ id, key, title, kind, for?, assume?, when?, assert?, after?, until?, never? }`，和 `properties` 相同；`key` 進名稱空間的方式也比照 | 已經有的寫法 | Rule 的檔案變長 |
| 7 | `claims` 的種類和欄位對不上 | A 級，`semantic.claim_invalid`。`eventually` 在 4b 之前也是 A 級，訊息說還沒做 | 同第 4 列 | 同第 4 列 |
| 8 | 主張讀錯東西的錯誤碼 | B 級，一種原因一個碼：`claim.reads_unknown_noun`、`claim.for_stored`、`claim.for_ref`、`claim.assume_changes`、`claim.happens_missing`、`claim.with_not_param`。`{ state }`、`{ happens }` 寫在別的地方是 A 級 | 訊息和修法都不同，Workbench 也好分組 | 碼比較多；另一個選擇是一個 `claim.invalid` 加原因 |
| 9 | 改名 | 存 ID，所以 `per`、`whenExists`、`claims` 都不用改；改名紀錄照既有的 | D323 | — |
| 10 | 移除和軟刪除 | 指到已刪除的名詞、Lifecycle、操作：B 級，和既有的「引用已刪除」同一種（`noun.per_deleted`、`lifecycle.per_deleted`、`operation.when_exists_missing`、`claim.*_deleted`）。刪掉 `whenExists` 引用的結果時，不自動清掉 | 自動清掉會默默改變意思 | 刪一個結果要改兩個地方，訊息要指到兩邊 |
| 11 | `whenExists` 的錯誤碼 | A 級：不存在的、不是失敗的結果（`semantic.operation_when_exists`）。B 級：`operation.when_exists_effects`、`operation.when_exists_unused`、`operation.creates_unnamed`。D 級：可能已經有了而沒寫（`operation.exists_unhandled`），只在有主張牽連到時報 | 和 `semantic.operation_when_unavailable`、`operation.event_unavailable_unhandled` 對稱 | D 級不看主張、一律報的話，既有的規格會多出很多提醒 |
| 12 | digest | `initial`、`outside`、`per` 算進名詞，Lifecycle 的 `per` 算進 Lifecycle，`whenExists` 算進操作，`claims` 算進 Rule；沒寫時和以前相同 | 改了會影響結論 | 補 `per` 會讓核准過的內容變成改過，要重新核准 |
| 13 | Impact 和依賴圖 | `claims` 連到會影響它的操作、名詞、Lifecycle（17 章 §6「哪些算相關」）；`initial` 改了只影響讀它的主張 | 主張沒有寫錨點，不連的話看不到誰會影響它 | 主張可能連到十幾個操作，畫面要能收起來；另一個選擇是只連直接讀到的，比較短，但是會漏 |
| 14 | (1) merge 之後、(3) 之前，`claims` 怎麼顯示 | 每一條都是 D 級 `claim.not_checked`，寫「還不會檢查」；兩個 PR 之間不出版 | 不報，作者會以為成立 | 兩個 PR 綁在同一版 |
| 15 | 主張的結論用什麼碼 | C 級 `claim.counterexample`；D 級 `claim.check_incomplete`（原因放在欄位裡：預算、推不出來、範圍不夠、沒對照過的寫法、沒寫 `per`）、`claim.vacuous` | 比照 `property.*` | 原因不分碼，豁免和篩選要看欄位 |
| 16 | 沒寫 `per` | D 級，掛在主張上，同一個名詞另外在名詞上報一次（`noun.per_missing`）；同一個名詞只報一筆，列出被卡住的主張 | 要改的是名詞，看的是主張 | 兩邊都看得到，筆數會多一點 |
| 17 | 確定走得到的不合型別（17 章 §5.4） | C 級 `claim.out_of_range_reached`，掛在讓值超出的那個結果；已經有 `example.effect_out_of_range` 或 `effect.result_out_of_range` 指到同一個結果和名詞時，只留既有的，把走法附上去 | 同一個錯不報兩次。會不會重複，技術驗證沒有確認 | 要比對兩種診斷的位置 |
| 18 | Workbench | 名詞頁、Lifecycle 頁顯示「屬於誰」「一開始」「自己怎麼變」；操作的結果顯示「已經有了時回…」；Rule 頁用中文句子顯示主張，和性質排在一起，反例畫成時間線（[research/state-model](../rfc/research/state-model.md) §10 的草稿）。(1) 只做欄位和句子，時間線跟 (3) | 人審得懂（D474） | 編輯照舊只能用 MCP；時間線要另外看過畫面 |
| 19 | MCP | 寫：`create`、`update` 收新欄位，`key` 換 ID；讀：照 `{ id, key }`。工具說明各加一小段，長的例子放 skill。寫 `per` 不收簡寫 | 工具說明已經很長 | 簡寫（直接寫 Lifecycle 的 `key`）比較短，但是和名詞的 `key` 分不出來 |
| 20 | 交接 | 名詞、Lifecycle、操作帶新欄位；以操作或 Feature 為範圍時，會被它影響的 `claims` 列參照，附結論、每一項限定和沒有查完的原因 | 實作的人要看得到「成立」有哪些前提 | 交接變長；只列參照，不展開全文 |
| 21 | 覆蓋 | 每一條 `claims` 是一個主張目標，標層級（證明、限定大小、沒有查完） | 比照性質 | — |
| 22 | 格式版本 | `schemaVersion` 維持 1（D112），都是選填 | 舊的檔案不用轉 | 舊版的 specdesk 讀到新欄位會拒絕，降版要先拿掉；升級說明要寫 |

除了第 5 列，上面都沒有和 17 章衝突。第 5 列照建議定案時，17 章 §5.4 的 B 級清單要跟著改。
