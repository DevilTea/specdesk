# 狀態模型：資料和流程一起檢查（草案）

[← 索引](../README.md)

- 狀態：〔草案〕，提案，沒有寫產品程式。owner 已決定做（§14）。上一版（`65e01205`）經獨立複查，找到 11 項語意要改；這一版全部處理，並用另外寫的窮舉驗算對照（§13）。
- 起點：owner 2026-12-22 決定「把資料放進狀態模型」。這是 D496 補格式的第 4 組，其他組在[補格式的整體設計](logic-extension.md)；那一份不需要這一份就能實作。
- 這一份需要那一份的：證據的層級和背景檢查（第 0 組）、名詞的形狀（第 1 組）、清單的一筆（第 2 組）、操作的 `returns`、`edit`、`choices`（第 3 組）。
- 「協作 84」「排程 94」「自家 202」是[盤點](logic-inventory.md)裡的編號。規則的中文說明由 prototype 從 JSON 產生，完整的 JSON 在 §17。
- **§1–§5 是語意的定義**。實作和驗算不一致時，照這幾節判斷哪一邊對；這幾節沒寫清楚就先改這裡。

## 0. 摘要

現在的檢查一次只看一個操作。「已接受的人數永遠不超過名額」「出貨失敗之後，最後一定會退款」這種話，要把資料和 Lifecycle 接在一起，從一開始一步一步走，才檢查得到。

- **作者不另外寫模型**：工具從操作、Rule、名詞和 Lifecycle 推出來（§1）。作者寫的是主張 `claims`（§2）和「系統保證會做」`mustRun`（§3）。
- **五種主張**：隨時成立、走得到、都還有路走得到、最後一定會、在那之前一定不會。
- **不猜**：規格推不出來的地方當成「不知道」。「成立」要在每一種可能之下都成立；擋 merge 的反例要是一串確定做得出來的操作；其他都是「沒有查完」（§1.2、§5）。
- **證據寫明範圍**：清單幾筆、試了哪些數字、設定用哪個值、時間幾分鐘一格。沒有任何限定才是證明。
- **引擎**：`bedrock/lifecycle` 不改，另外做一個通用的狀態圖分析（§8）。
- **分三個工作項目**：4a 走狀態、4b 最後一定會和時間、4c 接手一部分的 guard 抽象（§11）。
- 多 1 條自家、3 條領域的規則寫得出來。主要增加的是抓得到的錯：每一條改資料的 Rule 都能一起走。

## 1. 模型從哪裡來

### 1.1 狀態和下一步

| 模型的部分 | 來源 |
| --- | --- |
| 一個狀態 | 每份 Lifecycle 的快照，加上會被操作改、或由外面決定的名詞的值 |
| 一開始 | Lifecycle 的初始狀態；名詞的 `initial`（選填，新加的） |
| 往前一步 | 呼叫一個操作：任何一組合型別的參數，走到它的一種結果 |
| 其他會動的 | 沒有操作觸發的事件（環境事件，照它的條件）、時間、外面改的值（§4） |

呼叫一個操作時，結果照這個順序決定：

1. **本來的結果**照 D463 (3)：條件不通過的失敗結果裡，取 `outcomes` 順序最前面的；都通過時是決策表選到的，或唯一的成功結果。
2. **外部決定的結果**（`source: "environment"`）不受限（D495 (1)），任何時候呼叫都可能發生，條件不通過時也一樣。
3. 結果的事件有任何一個不可用時，整個換成 `whenUnavailable` 指的結果；好幾個不可用時取順序最前面的，換過去再照同一條規則（D493 (2)）。
4. 照 `choices` 挑值、照 `effect` 和 `edit` 改資料、再觸發事件。

Lifecycle 的格式不變，裡面也不寫資料：順序照舊由 Lifecycle 管，條件由 Rule 管（D232）。改變的是檢查時把兩邊接起來。沒有 Lifecycle 的規格也能查，例如只有一份清單的候補名單。

第 2 點會走出看起來奇怪的反例，例如「還沒出貨就退款失敗」。那是 D495 的意思：規格沒有排除它。要排除時，讓這個結果觸發一個只在對的狀態才可用的事件，並寫 `whenUnavailable`，不對的時候就換成別的結果（退款例子的「缺貨」就是這樣寫）。

### 1.2 推不出來的部分

| 情況 | 當成什麼 |
| --- | --- |
| `changes` 列了名詞，沒有 `effect` | 型別裡的任何一個值，標「不知道」 |
| `external` 的名詞；求不出的值（沒給的值拿去算、並列、除以零） | 同上 |
| 只有文字的條件 | 每一次都可能通過，也可能不通過 |
| 決策表有缺口或矛盾 | 任何一個不是外部決定的結果 |
| 好幾個成功結果，沒有表決定 | 條件都通過時，任何一個成功的結果 |
| 事件不可用，沒有 `whenUnavailable`；換來換去繞圈 | 不知道會變成什麼 |
| 算出的值超出型別範圍、識別值重複；`choices` 的限制互相矛盾，什麼都挑不到 | 不知道會變成什麼。它本身是另一個診斷（C 或 D 級），要先修 |
| 有操作 `creates` 的 Lifecycle | 狀態一律不知道：有好幾個主體，操作沒有說是哪一個。D493 (3) 把這件事留到規格改寫；要查時，先把每個主體的狀態寫成清單的欄位 |

條件的結果有三種：是、否、不知道。`all`、`any` 從左往右看，遇到不知道就是不知道；量詞任何一筆不知道，整個就不知道。

這樣每一步分得出**確定做得到**和**可能做得到**，兩邊各只用保守的那一種：

- **成立**：把可能做得到的都走過，仍然成立。也就是說，推不出來的部分之後不管怎麼補（補成合型別的），都成立。
- **確定的反例**：只用確定做得到的步驟，而且主張確定不成立。不管怎麼補都還是反例。
- 兩邊都不是，就是沒有查完，並列出是哪一步、少了什麼。

## 2. 能問什麼：`claims`（4a、4b）

寫在 Rule 的 `expression.claims`，和 `properties` 放在一起，不用寫錨點：會影響它的操作由工具從讀到的資料反推，漏掉一個操作的問題就不會發生。

一種**走法**是從一開始的一個狀態起，一步接一步，永遠不結束。沒有人做事也算一步：停著不動；有時間時，是時間往前走。

| `kind` | 定義 | 欄位 |
| --- | --- | --- |
| `invariant` | 每一個走得到的狀態，`assert` 都成立 | `assert` |
| `reachability` | 至少一個走得到的狀態，`assert` 成立 | `assert` |
| `recoverability` | 每一個走得到、`when` 成立的狀態，都有一條路走到 `assert` 成立的狀態 | `when`、`assert` |
| `eventually` | 每一種公平的走法（§3），`when` 成立之後（含當下），`assert` 一定會成立一次 | `when`、`assert` |
| `absence` | `after` 成立的那一刻起，到 `until` 成立之前，`never` 不會成立 | `after`、`until`（可省略）、`never` |

- `absence` 的「那一刻」：
  - 看得到那一刻的資料，但 `never` 不看那一步本身做的事。「刪帳號之後不會有登入中的 session」，刪的當下還有 session 就是反例。
  - `until` 成立的那一步已經不在範圍裡；同一步又符合 `after` 時，重新開始算。
  - `after` 是狀態，而且一開始就成立時，從一開始算起。
- 條件照舊用 Predicate，另外多兩種寫法，只有 `claims` 能用：
  - `{ "state": { "lifecycleId": "payment" }, "in": ["refunded"] }`：在哪個狀態。
  - `{ "happens": { "operationId": "shipOrder", "outcome": "outOfStock" } }`：剛做了什麼、結果是什麼。只看最後一步。
- `for` 列出名詞時，對它的每一個值各問一次，例如每一張訂單。列兩個名詞時，相同和不同的都要問。
- 可以讀 `external` 的名詞，但它的值不知道，通常只會得到沒有查完。
- 前三個和 Lifecycle 的 assertion 同名，意思也相同（§8）。

例子：付款之後出貨失敗，最後一定會退款。退款可能失敗，最多試 3 次，之後轉人工。

```text
結果是「已付款」時：
  付了多少 變成：付了多少 ＋ 價格
退款：要成立，否則回「次數用完」：
  退款試了幾次 小於 最多試幾次
轉人工：要成立，否則回「還能再試」：
  不成立：還能再試
結果是「已退款」時：
  退了多少 變成：退了多少 ＋ 價格
結果是「金流失敗」時：
  退款試了幾次 變成：退款試了幾次 ＋ 1
結果是「已人工退款」時：
  退了多少 變成：退了多少 ＋ 價格
系統保證：只要一直可以退款，最後一定會做
系統保證：只要一直可以轉人工，最後一定會做
系統保證：只要一直可以人工退款，最後一定會做
主張「出貨失敗之後會退款」：最後一定會
  一旦：剛出貨，結果是「缺貨」
  最後一定：付款 在 已退款
主張「不會退超過付的」：隨時都要成立
  成立的是：退了多少 小於或等於 付了多少
主張「出貨失敗之後不會再出貨」：一定不會發生
  從這件事之後：剛出貨，結果是「缺貨」
  不會：剛出貨，結果是「已出貨」
主張「一定還走得完」：一定還有路走得到
  在：付款 在 未付款、已付款、待退款、人工處理
  都還走得到：付款 在 已出貨、已退款
```

## 3. 「最後一定會」靠什麼：`mustRun`（4b）

「最後一定會」要有人去做。owner 已決定，沒寫誰保證時「當成沒人保證」：操作可以永遠沒有人呼叫，環境事件可以永遠不發生。要靠系統做的事，用錨點 `mustRun` 寫成一條 Rule：

| 寫法 | 保證什麼 |
| --- | --- |
| `{ "operationId": "sendRefund", "kind": "mustRun" }` | 只要一直做得到，最後一定會做 |
| 加 `"within": "PT15M"` | 只要一直做得到，15 分鐘內一定會做一次；做完重新計時 |
| 加 `"outcome": "refunded"` | 只要一直有人去試，總有一次是這個結果。它**不保證有人去試**，所以通常和第一種一起寫 |

**公平的走法**就是滿足這些保證的走法，有時間時還要時間一直往前走。用到的詞：

- **做得到**：用某一組參數呼叫，本來的結果是成功，或是有 `changes`、`events` 的失敗（例如「次數用完，轉人工」）。
- **做了**：在做得到的時候，用做得到的參數呼叫。外部決定的失敗也算做了，因為保證的是有去試。做不到的呼叫不算。
- **哪一筆各自算**：照操作的名字參數（`text`、`ref`）分開。一直出別人的貨，不算有出這一張。數字和選項由呼叫的人決定，用哪個都算做了。
- **一直做得到**：中間斷過就重新算。只在有網路時做得到、網路又隨時會斷，就不能靠這個保證；反例的訊息會指出是哪個條件斷斷續續。

它是一條需求：實作要有排程或工作佇列去做這件事。交接把用到的每一條列成「要由實作保證」。

**`within` 保證的是試過，不是成功**。「15 分鐘內退款」配上可能一直失敗的金流，證不出「30 分鐘內一定退到」。這和其他寫法一致，是不是要改成保證成功，見 §14.3。

**反例**有兩種，都附整串操作：**停在這裡**，沒有任何一件保證會做的事做得到；或**一直繞圈**，每一件保證的事都有照做，還是到不了。退款的四個錯都抓得到：

| 寫錯的地方 | 反例 |
| --- | --- |
| 失敗時沒有累計次數 | 付款 → 缺貨 → 退款失敗，一直重複 |
| 沒有寫次數用完一定會轉人工 | 付款 → 缺貨 → 退款失敗 3 次 → 停在這裡 |
| 沒有寫人工處理一定會做 | 付款 → 缺貨 → 退款失敗 3 次 → 轉人工 → 停在這裡 |
| 「試一次退款」和「轉人工」寫成同一個操作 | 次數用完的那一次也可能遇到金流失敗，一直重複 |

## 4. 時間和外面決定的值：`outside`

沒有操作會改、又不是參數的名詞，如果 `claims` 讀得到它，要說清楚它怎麼變。寫了 `initial` 的是設定，照那個值；其他的加 `outside`：

| `outside` | 意思 | 例子 |
| --- | --- | --- |
| `fixed` | 可能是任何一個值，執行中不變 | 會員等級、有沒有開「撤銷過期核准」 |
| `free` | 隨時可能變成任何一個值 | 網路通不通 |
| `increasing` | 只會往前走，只給 `instant` | 現在 |

- 兩種都沒寫是 B 級，只限新寫的 `claims`。既有的 Lifecycle 主張不受影響（§8）。
- 會被操作改、沒寫 `initial` 的名詞，起點用例子列操作前的值；都沒有時，清單從空的開始，其他的試幾個值。這種起點是猜的，從它走出來的反例是 D 級。
- **設定只查寫的那個值**，證據一定寫出來：「最多試 3 次時」。要查每一種設定，拿掉 `initial`，改寫 `outside: fixed`。
- **時間**：永遠會往前走，不管有沒有人在等。檢查時切成格子，一格是「所有期間的最大公因數 ÷（同時存在的時間點和期限計時的個數＋1）」，這樣每一個時間點都能錯開。沒有證明這樣切對所有規格都夠細，所以有時間的主張一定標出「時間每幾分鐘一格」，不會是證明；靠「走不到」成立的反例也只算 D 級。
- 時間點只能和「現在」（加減一段期間）比，才有辦法把過很久的都當成一樣。互相比先後時，經過多久都算不同的狀態，多半會用完預算。

## 5. 範圍、證據和分級

### 5.1 範圍

檢查時可能限定這些，每一項都寫進證據的句子：

| 限定 | 意思 |
| --- | --- |
| 清單最多 N 筆 | 只看一直留在 N 筆以內的走法 |
| 數字只試了幾個值 | 主張、條件、`effect`、起始值和設定裡的每個數和它的兩側，加上 0、1、2 |
| 設定的值 | 只看現在寫的值 |
| 時間幾分鐘一格 | 事情只發生在格子上 |
| 起點是猜的 | 只看試過的起點 |

名字（人、訂單編號）不用限定：只比相不相等時，準備的個數是「清單裡放名字的欄位 × 筆數＋一次呼叫用到的＋`for`」，怎麼走都不會不夠。名字有拿來比先後、比樣式或和固定的文字比時，只試三個名字，並寫出來。

**「做不到」要真的做不到**。反例靠「沒有路」「沒有下一步」成立時，工具另外問一次：把沒有試完的參數當成不知道，這個操作還可能做得到嗎？可能的話，就不是確定的反例。清單滿了、名字不夠也一樣，算「有事可做，但超出範圍」，不算做不到。

### 5.2 結論

| 結果 | 標成 |
| --- | --- |
| 成立，沒有限定任何東西 | 證明 |
| 成立，有限定 | 限定大小，句子列出每一項：「最多試 3 次時，不限步數全部成立」「清單 3 筆以內、時間每 10 分鐘一格時，全部成立」 |
| 確定的反例 | 不成立，附整串操作 |
| 用完預算，或只剩不確定的反例 | 沒有查完，寫出原因 |

`invariant` 另外做**逐一檢查操作**：對每一個會改到它的操作，用證明檢查「做之前成立，做完還成立」，前提照 D495。它不限步數和數字，但限定筆數；走狀態限定數字和設定。兩者沒有誰比較強，所以兩句都列。例子：協作 84「版本數不超過上限」，走狀態時上限是 500 版，走幾筆碰不到，要寫「這個大小碰不到上限的門檻」；逐一檢查操作把上限當成任意的數，4 版以內全部成立。

### 5.3 反例算哪一級

照 owner 的決定（§14.1），走得到才擋：

| 主張 | C 級，附整串操作 | D 級 |
| --- | --- | --- |
| `invariant`、`absence` | 確定走得到的反例 | 不確定的反例；逐一檢查操作找到反例，但從一開始走不到 |
| `eventually` | 確定的停住或繞圈，而且每一件保證的事都確定做了或做不到 | 靠沒有試完的參數、名字、推不出來的步驟 |
| `recoverability` | 從確定走得到的狀態，可能的路全部看完了還是到不了 | 看過的地方有沒列完的走法，或有時間 |
| `reachability` | 沒有任何限定（設定的值除外），全部走完還是走不到 | 其他走不到的情況 |

- 錨在操作上的 invariant 用同一套，修訂 D464 (2)、D495：找到反例之後，看操作之前的那個狀態確不確定走得到。它以後只留給比較操作前後兩個值的主張。
- 反例的每一步用的都是真的值，可以直接存成好幾步的例子。
- 「新造成的」怎麼比，照[補格式的整體設計](logic-extension.md) §1.5：把反例拿到目標分支的定義重放。

其他問題的分級，照 D472，沒有新增級別：

- A 級：`kind` 和欄位對不上。
- B 級：`claims` 讀到不知道怎麼變的名詞、`happens` 或 `state` 指錯、`mustRun` 的 `outcome` 是外部決定的結果。
- D 級：沒有查完、主張讀到的名詞沒寫起始值、只寫了 `outcome` 的 `mustRun`（沒有人保證會去試）。

## 6. 化簡

對作者只有一種主張。裡面用這些手段減少狀態，都不改變結論：

| 手段 | 做法 | 什麼時候不能用 |
| --- | --- | --- |
| 只放相關的 | 從主張讀到的資料反推，只放會影響它的名詞和操作。相關的操作會改、而且可能超出型別範圍的名詞也要放，因為那一步可能做不出來 | — |
| 名字可以互換 | 換個名字算同一個狀態 | `eventually` 不用：保證要分得出是哪一筆，換了名字會認錯。只剩「新名字取編號最小的」這一小部分 |
| 數字分組 | 只和固定的數、筆數比大小的整數，每一段取一個代表；計數器超過最大的那個數之後算同一種。型別的上下限也算固定的數 | 互相加減、比大小的數；有上限的計數器（要走到上限，才看得出會不會超過） |
| 沒有人讀的欄位 | 只在改它自己時才讀的欄位，不分狀態 | 有上限的整數、時間點 |
| 過很久的都一樣 | 時間點過了最長的那段期間之後，算同一個狀態 | 時間點互相比先後 |

`eventually` 不用名字互換，是這一版降級的：保證依「哪一筆」各自計算之後，換名字需要另外記住誰換成誰，寫錯會得到假的「成立」。代價是候補這種參數是人的例子，`eventually` 走得完的筆數少得多：同樣的上限，`invariant` 走到 9 人還有剩，`eventually` 只到 5 人。

## 7. 量測

三個例子，每個主張各自計算，上限是 60 秒 CPU 或 300,000 個狀態（條件見 §16）：

| 例子和主張 | 2 筆 | 3 筆 | 4 筆 | 5 筆 | 走得完的最大 |
| --- | --- | --- | --- | --- | --- |
| 候補：正取不超過名額（`invariant`） | 17，0.01 秒 | 50，0.06 秒 | 127，0.09 秒 | 300，0.37 秒 | 9 人：7,136，9.2 秒 |
| 候補：取消之後，重新報名之前不會在名單上（`absence`） | 56，0.05 秒 | 207，0.21 秒 | 639，0.92 秒 | 1,788，1.4 秒 | 8 人：29,297，39.5 秒 |
| 候補：空出名額最後一定有人遞補（`eventually`） | 31，0.04 秒 | 256，0.33 秒 | 2,505，3.4 秒 | 29,026，20.1 秒 | 5 人：29,026，20.1 秒 |
| 訂單：保留量不超過庫存（`invariant`） | 341，0.51 秒 | 2,061，3.0 秒 | 8,029，9.6 秒 | 23,596，24.4 秒 | 5 張：23,596，24.4 秒 |
| 訂單：保留最後一定會出貨或釋放（`eventually`） | 1,012，1.4 秒 | 8,524，8.8 秒 | 46,849，41.0 秒 | 沒走完（81,640 個） | 4 張：46,849，41.0 秒 |
| 訂單：15 分鐘內一定釋放（`within`） | 3,750，4.4 秒 | 76,649，53.7 秒 | — | — | 3 張：76,649，53.7 秒 |

- 每一格是「狀態數，CPU 時間」；「—」是前一個筆數就用完上限，或沒有試。訂單的庫存是 3 件，數量試 1 到 4。
- 退款沒有清單，不限步數全部走完：最多重試 3 次是 32，0.03 秒；10,000 次是 60,014，10.2 秒。

**各種化簡的效果**：

| 化簡 | 沒有做時 | 做了 |
| --- | --- | --- |
| 名字可以互換，候補 4 人（`invariant`） | 2,505，2.4 秒 | 127，0.09 秒 |
| 名字可以互換，候補 5 人（`invariant`） | 29,026，15.4 秒 | 300，0.37 秒 |
| 名字可以互換，訂單 3 張（`invariant`） | 2,672，3.4 秒 | 2,061，3.0 秒 |
| 只放相關的，候補 3 人和退款在同一份規格 | 8,192，7.9 秒 | 32，0.02 秒 |
| 時間的格數切細一倍，訂單 2 張（`eventually`） | 1,984，1.8 秒 | 1,012，1.4 秒，結論相同 |
| 逐一檢查操作（名額的例子） | 走狀態只到固定的人數 | 7 人以內、名額任意、步數不限，1.7 秒（[補格式的整體設計](logic-extension.md) §1.4） |

**多大會查不完**：

- 每多一筆，狀態數變成幾倍：候補的 `invariant` 是 2 到 3 倍，`eventually` 是 8 到 12 倍；訂單的 `invariant` 是 3 到 6 倍，`eventually` 是 6 到 8 倍，加上期限大約 20 倍。
- 產品一個主張的預算如果是 10 秒 CPU，會看到的多半是：`invariant` 和 `absence` 4 到 9 筆以內，`eventually` 3 到 4 筆以內，加上期限 2 筆以內。
- 互相沒有關係的資料會相乘，所以只放相關的很重要；主張真的要看兩份清單時就避不掉。
- **一直變大、又不是只和固定的數比大小的數**永遠走不完，例如版本號、流水號、累計金額。讀到它的 `invariant` 靠逐一檢查操作；讀到它的 `eventually` 只能寫「沒有查完」。
- 超出範圍的走法沒有看。「3 張以內全部成立」不表示第 4 張也成立。

## 8. 和 `bedrock/lifecycle`、guard 抽象的關係

**要不要改引擎**：

| 做法 | 好處 | 代價 |
| --- | --- | --- |
| 改 `bedrock/lifecycle`，讓快照帶資料 | 只有一個引擎 | 每一種分析（因式分解、折疊、路徑、計數）都要重新定義帶資料時的意思，很難保證既有結果不變（D310）；沒有 Lifecycle 的規格也得先造一份 |
| **另外做一個通用的狀態圖分析**（建議） | `bedrock/lifecycle` 一行都不用改，既有的結果不變 | 多一個模組；同一份 Lifecycle 有兩個地方在走 |

建議的分工，照 D344：

- 新的 `bedrock/transitions`：輸入是起始狀態、「下一步」的函式和狀態的 key，每一步標確定或可能，每個狀態列出哪些保證做得到。它回答五種主張、反例和預算，不認得操作、Rule 或 Lifecycle。
- specdesk 的整合層：從規格推出「下一步」。Lifecycle 的部分呼叫 `bedrock/lifecycle` 既有的 `transition()`，不自己解讀狀態圖。
- 逐一檢查操作用 `bedrock/expression` 的證明。

**既有的 assertion 能不能直接延伸成讀資料**：

| Lifecycle 的 assertion | 延伸 |
| --- | --- |
| `invariant`、`reachability`、`recoverability` | 可以，名稱和意思都相同 |
| `transition`（某個事件之後要成立） | 由操作觸發的事件，寫成 `invariant` 加 `happens`；其他留在 Lifecycle |
| `response`（一定會在幾步內走到） | **不能直接用**，所以新的叫 `eventually`。`response` 必填步數，而且假設「只要還有事做得到，就一定會有下一步」。有資料時別人隨時可以做別的事，數步數沒有意義，這個假設也會蓋掉「沒有人負責做」的錯 |

兩種「最後會」的預設因此不同：Lifecycle 的 `response` 假設會有下一步，`eventually` 沒寫保證就當成沒人做。畫面上兩種主張各自寫出自己的假設。

Lifecycle 裡的 assertion 照舊寫、照舊算，留給只看順序的主張；要讀資料的寫在 Rule。

### 8.1 guard 抽象：4c 只接手一部分

guard 抽象（`guard-abstraction.ts`）把決策表的變數分類取代表值、在整條路徑上固定，再重跑分析。狀態模型裡 `fixed` 的名詞就是這件事，但它另外做的事狀態模型答不了。所以 4c 只接手能完整延伸的，其他保留：

| 現在做的 | 4c 之後由誰做 |
| --- | --- |
| guard 之下的 `invariant`、`reachability`、`recoverability` | 狀態模型，條件見下面 |
| guard 之下的 `response`、`transition` | guard 抽象，照舊 |
| `enabled`、`deadEnd` 照 guard 判斷（D429） | guard 抽象，照舊 |
| 標出加上 guard 之後走不到的狀態（`lifecycle.state_unreachable_under_guards`）、走不完的衍生路徑 | guard 抽象，照舊 |
| 只有文字的錨點當成整條路徑不變的是或否 | guard 抽象照舊；狀態模型裡每一次都可能不同（§1.2） |
| 決策表沒有決定時保留那條邊 | guard 抽象照舊；狀態模型裡算不確定的走法 |
| 公式、Predicate、另一份 Lifecycle 的狀態各當成一個不變的值 | guard 抽象照舊；狀態模型追到它們讀的名詞和真的狀態 |
| 提醒「guard 讀的值會被操作改」（`lifecycle.guard_value_changed_by_operation`） | 留給 guard 抽象答的主張；狀態模型接手的不用提醒 |
| 組合和工作量的上限（D415） | 照舊；狀態模型用自己的預算 |

**既有主張什麼時候換過去**，要同時符合：

- 種類是前三種，謂詞只有 `state` 和 `all`、`any`、`not`、`implies`。
- guard 讀到的名詞都寫了 `initial` 或 `outside`，或是操作的參數。沒寫的不報錯，照舊用 guard 抽象，所以既有的規格不會因此擋 merge。
- 狀態模型得到成立或確定的反例。沒有查完時，照舊用 guard 抽象的結論和它的假設。

換過去的主張結論可能不同，原因不只一種：值會被操作改、公式拆到名詞、兩份 Lifecycle 只看真的走得到的組合、只有文字的條件每次可以不同。驗收時每一個不同都要歸到其中一種。兩套會並存一段時間，每一筆結果寫出是哪一套、附哪些假設。

**固定的假設說明**（D263、D418）：不含資料的分析照舊附那幾句，那些話對它仍然成立。狀態模型的結果不附，改列這一次真的用到的：哪些 `mustRun`、哪些值由外面決定、§5.1 的每一項限定。

**次數**（D416、D419）：次數寫成名詞就好，像退款試了幾次；計數器 member 照舊能用。專用的計數器語法不需要了。

## 9. 和性質、同時做的關係

- **性質的 `steps`**（[補格式的整體設計](logic-extension.md) §8.1）：每一步就是狀態模型往前走的那一步，用同一段程式。差別是性質從「符合前提的任何資料」開始，主張從「一開始」開始。這份做了之後，性質找到反例時也看得出起點確不確定走得到；不確定時不擋，算未完成（§14.2）。
- **同時做**（[補格式的整體設計](logic-extension.md) §8.3）：起點換成確定走得到的狀態，反例就附得出從一開始怎麼走到那裡，也照 §5.3 分級。從任意資料開始證明時，最難的一對只到 2 筆、要 2.7 秒；換成走得到的狀態，5 個人、648 對呼叫是 0.4 秒。代價是角色只試得到操作給得出來的那幾種。
- **好幾步的例子**：`claims` 的反例可以存成帶例子表的 Scenario。
- **中途當機**：把每一段寫成一個操作。沒有人保證下一個操作會發生，所以走狀態時本來就包含「做到一半停下來」。協作 75「先寫暫存檔再換上去」寫成「收一塊」和「換上去」，主張是「目的檔永遠完整」（§17）。

## 10. 和既有模型怎麼接、怎麼呈現

| 既有的東西 | 怎麼接 |
| --- | --- |
| 依賴圖、Impact | 多這些邊：`claims` 和會影響它的操作、`mustRun` 和靠它的 `eventually`。`initial` 改了只影響讀它的主張 |
| digest | `initial`、`outside` 算進名詞的 digest；`claims` 和性質一樣算進 Rule 的 digest |
| 覆蓋 | 每一條 `claims` 是一個主張目標，標層級 |
| 交接 | 附上靠哪些 `mustRun`（要由實作保證）、哪些值由外面決定、每一項限定。以操作或 Feature 為範圍時，會被它影響的 `claims` 一起列參照 |
| 背景檢查 | 照[補格式的整體設計](logic-extension.md) §1.5。一個主張可能要十幾秒 CPU，不在寫入時算 |

`invariant` 列出每一個會改到它的操作；其他主張畫成一條時間線。反例的每一步標出誰做的、結果是什麼、哪些值變了；繞圈的部分框起來寫「一直重複」，停住的寫「停在這裡：沒有任何保證會做的事」。

```text
主張：出貨失敗之後，最後一定會退款                      ✘ 不成立

  付款 ─▶ 出貨：缺貨 ─▶ 退款：金流失敗 ×3 ─▶ 停在這裡
                                              次數用完，沒有人保證會轉人工
                                              → 加一條「系統保證會轉人工」
```

加上那一條之後：

```text
主張：出貨失敗之後，最後一定會退款                      ✔ 成立
  最多試 3 次時（現在的設定），不限步數全部走完
  靠這些保證：退款、轉人工、人工退款最後都會做（要由實作保證）
```

沒有查完的寫出下一步：

```text
主張：庫存不會是負的                                    ⚠ 沒有查完
  「盤點」會改庫存，但沒有寫改成多少（少一個 effect）
```

## 11. 工作項目

| 工作項目 | 要先有 | 自家：檢查得到 | 領域 | 主要風險 |
| --- | --- | --- | --- | --- |
| 4 的技術驗證 | 第 0 組 | — | — | 不 merge 產品程式 |
| 4a 走狀態 | 第 0、3 組 | +1 | 協作 +1 | 狀態數長得快；化簡寫錯會漏掉反例 |
| 4b 最後一定會和時間 | 4a | 0 | 排程 +1；日曆做了之後協作 +1 | 保證和假設要讓人看得懂；時間切得夠不夠細 |
| 4c 接手一部分的 guard 抽象 | 4a | 0 | 0 | 既有 Lifecycle 主張的結論會變；兩套並存 |

- **4a 走狀態**：`invariant`、`reachability`、`recoverability`、`absence`，名詞的 `initial` 和 `outside: fixed`、`free`，三種結果的求值，逐一檢查操作，操作的 invariant 改成走得到才擋。新的 `bedrock/transitions` 在這裡。
- **4b 最後一定會和時間**：`eventually`、`mustRun`、`outside: increasing`、`within`。只加新東西，不改 4a 的結果。
- **4c 接手一部分的 guard 抽象**：範圍見 §8.1。這是唯一會改變既有結論的一步，所以自己一個 PR。

每一個都帶著 §13 的驗算一起 merge：窮舉的驗算放進測試，不和產品程式共用求值、公平性和化簡的程式。

**要提前做技術驗證**，在第 0 組之後。其他組不用等它的結果，因為它們的格式不依賴這份設計。純量名詞、`effect` 和 Lifecycle 現在都有，所以不用等新格式：

- 退款的例子和 `specdesk-spec` 裡現有的操作、Lifecycle，接上產品的求值器和 `transition()`。候補和訂單要新增、移除一筆，用驗證完就丟的程式補上。
- 量四件事：每秒走幾個轉換、實際的規格一個主張會牽連幾個操作、推出來的模型和現有的例子列是不是相符、有多少主張因為 §1.2 的情況只能是沒有查完。
- 通過的標準：候補 5 人、訂單 3 張在一份預算內走完；不含資料的主張和 `bedrock/lifecycle` 的結果全部相同。不通過時，先回來改這份文件。

## 12. 不做的

| 不做 | 理由 | 代價 |
| --- | --- | --- |
| 在 Lifecycle 的檔案裡寫資料 | 狀態模型由工具推出來；順序和條件各寫在一個地方（D232） | — |
| 限定大小以外的「最後一定會」 | 要作者另外寫一個會一直變小的量來證明，格式和說明都變難 | 只到「幾筆以內」 |
| 一份 Lifecycle 有好幾個主體 | 操作沒有說是哪一個主體（D493 (3)） | 讀到它的主張沒有查完；要查就把狀態寫成清單的欄位 |
| 環境事件的保證 | 環境事件是外面決定的。系統會做的事寫成操作 | — |

## 13. 獨立的驗算

上一版的對照和實作共用名字的個數、參數的候選和時間的格數，錯了看不出來。這一版另外寫了一個窮舉的驗算，和 prototype 分開寫、不共用任何程式：

| | prototype | 驗算 |
| --- | --- | --- |
| 推不出來的部分 | 標成不知道 | 隨機補成 3 種完整的規格，各跑一次 |
| 名字、參數 | 可以互換、分組、只試代表值 | 全部展開，數字試到更大的範圍 |
| 時間 | 照 §4 切格 | 同樣的格，另外再多切一格各跑一次 |
| 狀態 | 用 §6 的化簡 | 不化簡，操作和名詞全部放進去 |
| 「最後一定會」 | 找強連通的子圖 | 反覆刪掉走不下去的狀態，直到不再變 |

**怎麼比**：隨機產生小規格（2–3 個操作、條件、決策表和缺口、事件、`mustRun`、時間、`choices`、清單、環境事件），每一份問一條主張。

- prototype 說成立：驗算在同一個範圍找不到反例，也沒有走到做不出來的一步。
- prototype 說不成立：驗算照同一串操作重放，每一步都合法，最後主張確實不成立；繞圈的部分連走三圈，每一件保證的事都做了或做不到。有洞的規格，3 種補法都要重放得出來。
- 沒有查完：只記比例，和驗算找不找得到答案。

**結果**：3,500 份（其中 200 份專門放好幾個名字互相比較的主張），不一致 0 份。

| 主張 | 成立 | 不成立 | 沒有查完 | 不一致 |
| --- | --- | --- | --- | --- |
| `invariant` | 149 | 482 | 69 | 0 |
| `reachability` | 448 | 113 | 139 | 0 |
| `recoverability` | 272 | 96 | 332 | 0 |
| `eventually` | 236 | 267 | 197 | 0 |
| `absence` | 232 | 304 | 164 | 0 |

- 成立的，驗算走完整個範圍 1,650 次；296 次狀態太多，只走了一部分。不成立和走得到的，重放了 2,619 次。
- 沒有查完占 25%。裡面 234 份驗算找得到答案，186 份在驗算的範圍裡全部成立，其他驗算也沒有定論。這些隨機規格有三成故意留了推不出來的地方，比例不代表真實的規格。
- 各種寫法都有成立和不成立（成立／不成立的份數）：保證做得到 771／721、期限 91／64、一直試總有一次 402／420、時間 222／138、決策表 646／614、外部失敗 739／734、挑值 664／631、清單 147／110、for 350／331、Lifecycle 246／232、有推不出來的部分 354／391。

**抓不抓得到錯**：把複查找到的和這一輪自己犯的 16 種錯，一次一種放回 prototype，跑到抓到為止，最多 500 份：

| 放回的錯 | 隨機的規格，在第幾份抓到 | 41 個固定的檢查，幾個變成不符 |
| --- | --- | --- |
| 期限做完不歸零 | 第 333 份 | 2 |
| 名字只有兩個 | 一般的 500 份沒抓到；多名字的那一組第 44 份 | 6 |
| 外部失敗只在會成功時發生 | 第 5 份 | 1 |
| 算出範圍的那一步悄悄丟掉 | 第 5 份 | 1 |
| 決策表有缺口時選第一個 | 第 459 份 | 1 |
| 沒有 effect 當成不變 | 第 134 份 | 1 |
| 不看相關的操作會不會算出範圍 | 第 30 份 | — |
| 數字分組不看型別的上限 | 第 319 份 | — |
| 只試了幾個值也當成做不到 | 500 份都沒抓到 | 2 |
| 做不到的呼叫也算做過 | 第 298 份 | 1 |
| 失敗但有改東西的結果不算做得到 | 第 188 份 | 2 |
| 保證不分是哪一筆 | 第 48 份 | — |
| until 那一步也算在窗口裡 | 第 4 份 | — |
| 事件不可用時照原本的結果 | 第 3 份 | 6 |
| 時間只看到到期點 | 500 份都沒抓到 | 1 |
| 不確定的走法當成確定 | 第 21 份 | 1 |

兩邊互補：每一種錯至少一邊抓得到，但單靠隨機的規格會漏掉兩種。所以固定的檢查和隨機的驗算都要留在測試裡。

驗算在寫這份設計時就找到這些錯，都已經改掉，第一個還改了上面的定義：

- `mustRun` 原本依全部的參數各自保證，金額 3 和 4 變成兩件要做的事，數字分組也不再正確。改成依名字參數（§3）。
- 相關的操作改了不相關的名詞、那個名詞又超出範圍時，那一步其實做不出來，原本照樣走過去（§6）。
- 數字分組沒有把型別的上下限算進去，漏掉「數量太大，超出範圍」。
- 「沒有人做事」也是一步，那一步之後「剛做了什麼」要清掉。原本漏了這種走法，讀 `happens` 的主張會得到假的成立。
- 還沒出現過的人，在不同的狀態代號不同，被當成保證斷斷續續，得到假的反例。

固定的檢查有 41 個：複查的反例 38 個，加上自己補的 3 個（要付的金額不在試過的值裡、一直用做不到的參數試）。全部符合。

**驗算自己的限制**：規格很小（清單 1–2 筆、數字到個位數）；要在哪個範圍找、哪些操作和主張有關，用的是 prototype 說的；驗算每份最多走 2,500 個狀態，走不完的只能算「走過的部分沒有反例」；沒有包含 `creates`、`collect`、排序、`ref` 的跟隨和兩份以上的 Lifecycle。

## 14. 決定

### 14.1 已決定

owner 2026-12-22 的回答，引號裡是原話或選項的原文：

| 題目 | 回答 |
| --- | --- |
| 流程加資料 | 「把資料放進狀態模型」。這不是當時建議的選項，選項寫明的代價是「要改底層引擎，狀態數很快超過上限，大多會顯示沒查完」 |
| 「隨時成立」的反例走不到 | 「不擋，算未完成」 |
| 操作的 invariant 和「隨時成立」用同一套標準 | 「都改成走得到才擋」 |
| 「最後一定會」沒寫誰保證 | 「當成沒人保證」（報不成立，要作者補一條「系統保證會執行」，沒寫就擋 merge） |

流程加資料那一題，實際做下來和選項寫的代價有兩點不同：底層引擎不用改（§8）；小的大小走得完，看到的會是「幾筆以內全部成立」。規格裡有推不出來的地方時，照舊會是沒有查完。

「當成沒人保證」和 Lifecycle 既有的 `response` 預設不同，見 §8。

### 14.2 推得的

owner 沒有直接回答：

- 不改 `bedrock/lifecycle`，另外做 `bedrock/transitions`。
- 性質用 `steps` 時，起點不確定走得到的反例不擋：和「都改成走得到才擋」同一個理由。
- 推不出來的部分一律當成不知道，不替作者選一個。代價是沒寫完的規格會看到很多「沒有查完」。
- guard 抽象只交出能完整延伸的三種主張，其他留著（§8.1）。代價是兩套並存一段時間。

### 14.3 還要 owner 決定的

**`within` 保證的是「期限內試過」還是「期限內成功」？**
例：「缺貨之後 15 分鐘內退款」，但金流可能一直失敗。

- (a) **期限內試過**（建議，這份照這個寫）。和 `mustRun` 的其他寫法一致，實作真的做得到。代價是「30 分鐘內一定退到」證不出來，要寫成「30 分鐘內退到，或轉人工」這種做得到的主張。
- (b) 期限內成功。主張好寫，也證得出來；代價是把「金流不會連續失敗 15 分鐘」當成事實，交接要另外標出這個假設，真的發生時規格沒有說怎麼辦。

## 15. 要修訂的決定和章節

| 決定 | 改什麼 |
| --- | --- |
| D263 | 「不做 data-aware 的 model checking」改成做；固定的假設說明只附在不含資料的分析，狀態模型的結果列實際用到的假設 |
| D282 | 兩份 Lifecycle 一起在狀態模型裡時，用真的走得到的組合；沒有放進同一個模型的照舊用直積 |
| D313 | 名詞加 `initial`、`outside` |
| D396 | guard 抽象照舊存在，4c 之後三種主張在符合 §8.1 的條件時改由狀態模型回答 |
| D405 | (3) 「值在整條路徑上不變」只附在 guard 抽象回答的主張；(5) 改寫成「Lifecycle 的格式不含資料，檢查時由工具把資料接上」。(1)、(2)、(4) 不變 |
| D416 | 次數預設寫成名詞，具名事件和計數器 member 照舊能用 |
| D418 | 固定說明的文字不動，只附在不含資料的分析 |
| D419 | 「會看資料的 model checking 照舊不做」改成做；專用的計數器語法不需要了 |
| D464 (2) | invariant 的反例確定走得到才是已知矛盾，其他是未完成 |
| D489 (1) | 錨點加 `mustRun` |
| D495 (1) | 比對的前提不變，包括外部決定的結果不受限；反例的分級多看走不走得到 |

**補充**：D232（原則不變，檢查時把順序和條件接起來）、D310（引擎不改的理由）、D344（狀態圖分析放 `bedrock/transitions`）、D415（狀態模型用自己的預算，同樣不看時間）、D421（走狀態的預算）、D472、D491、D493（(2) 換結果的規則照用；(3) 有 `creates` 的 Lifecycle 當成不知道）。

**章節**：RFC 11 §2、§6、§7.4（跨模型檢查、guard 抽象，和「時間仍用事件表示，不做 timed automata」那一條）、§7.5；18 §2.1；19 §4；21 §4；`skills/specdesk-semantic-spec/authoring.md` 的 §3、§7。

## 16. 量測條件和限制

- **環境**：2026-12-22，Node 24.18.0，4 核的開發機，同時有別的工作（load average 4–16）。用 CPU 時間，看級數就好；機器忙的時候，同一項兩次量的時間最多差到將近兩倍，狀態數每次相同。
- prototype 把運算式編譯成 JavaScript 再走，Lifecycle 的部分呼叫 `packages/bedrock` 的 `transition()`。上一版的數字作廢：那時名字的個數和時間的格數不夠，外部決定的失敗也只在條件通過時發生。
- `fixed` 的名詞和 guard 抽象的做法（每一組值用 `allowTransition` 重跑引擎）對照：600 份隨機的模型、三種主張，1,800 個結論全部相同。沒有直接對照產品的 `guard-abstraction.ts`，也只有單一 FSM 和整數門檻。
- 逐一檢查操作、同時做的數字沿用前兩版，沒有重量。
- **沒有試過的**：用例子列的值當起點；`walk` 和日曆放進走狀態；多份清單互相用 `ref`；`choices` 挑一份清單；合成的 Lifecycle（只試了單一 FSM）。
- **沒有量的**：`specdesk-spec` 真實的規格。它的條件大多還只有文字，能得到多少確定的結論要等技術驗證。

## 17. 附錄

### 17.1 完整的例子

四個都寫成 JSON 跑過：主張成立，改錯一處抓得到。

| 規則 | 內容 | 說明在 | 工作項目 | 寫錯哪裡會被抓到 |
| --- | --- | --- | --- | --- |
| 例子：退款 | 出貨失敗之後，最後一定會退款 | §2 | 4b | 沒有寫「次數用完要轉人工」 |
| 排程 94 | 雇主可以拒絕某個時間，但不能讓員工一直休不到 | 下面 | 4b | 沒有限制最多拒絕幾次 |
| 協作 54 | 開了「撤銷過期核准」時，PR 的差異一變，原本的核准就作廢 | 下面 | 4a | 推新的 commit 時沒有清掉核准 |
| 協作 75 | 同步時不直接寫目的檔，先寫暫存檔再換上去 | 下面 | 4a | 換上去之前沒有看是不是收完了 |

- 退款的例子有一個寫法要注意：出貨的外部失敗「缺貨」會觸發事件，外部失敗又任何時候都可能發生，所以要寫 `whenUnavailable`，不然還沒付款就缺貨時推不出來會怎樣。
- 協作 54 原本就寫得出來（`effect` 清掉核准）。加的是主張：不管之後怎麼走，重新核准之前都不能合併。
- 排程 94 的「不能讓員工一直休不到」是主張，不是哪一個操作的條件。寫法是最多拒絕幾次；拿掉這個限制，反例是「申請 → 不准」一直重複。
- 協作 84「版本數不超過上限」的規則在[補格式的整體設計](logic-extension.md) §4.2，加上的主張是 `{ "kind": "invariant", "assert": { "predicate": "versionsWithinLimit" } }`。

<details><summary>例子：退款：出貨失敗之後，最後一定會退款</summary>

```json
{ "kind": "lifecycle", "data": { "key": "payment", "initial": "unpaid", "states": { "unpaid": { "on": { "pay": "paid" } }, "paid": { "on": { "ship": "shipped",
    "shipFail": "refundOwed" } }, "shipped": { "type": "final" }, "refundOwed": { "on": { "refund": "refunded", "escalate": "manualReview" } },
    "manualReview": { "on": { "resolve": "refunded" } }, "refunded": { "type": "final" } } } }
{ "kind": "noun", "data": { "key": "price", "type": { "type": "integer", "min": "1" }, "initial": "100" } }
{ "kind": "noun", "data": { "key": "paidTotal", "type": { "type": "integer", "min": "0" }, "initial": "0" } }
{ "kind": "noun", "data": { "key": "refundedTotal", "type": { "type": "integer", "min": "0" }, "initial": "0" } }
{ "kind": "noun", "data": { "key": "refundAttempts", "type": { "type": "integer", "min": "0" }, "initial": "0" } }
{ "kind": "noun", "data": { "key": "maxAttempts", "type": { "type": "integer", "min": "1" }, "initial": "3" } }
{ "kind": "operation", "data": { "key": "pay", "outcomes": [{ "key": "notPayable", "kind": "failure", "changes": [] }, { "key": "declined", "kind": "failure",
    "changes": [], "source": "environment" }, { "key": "paid", "kind": "success", "changes": ["paidTotal"], "events": [{ "lifecycleId": "payment", "event": "pay",
    "whenUnavailable": "notPayable" }] }] } }
{ "kind": "operation", "data": { "key": "shipOrder", "outcomes": [{ "key": "notShippable", "kind": "failure", "changes": [] }, { "key": "outOfStock", "kind": "failure",
    "changes": [], "source": "environment", "events": [{ "lifecycleId": "payment", "event": "shipFail", "whenUnavailable": "notShippable" }] }, { "key": "shipped",
    "kind": "success", "changes": [], "events": [{ "lifecycleId": "payment", "event": "ship", "whenUnavailable": "notShippable" }] }] } }
{ "kind": "operation", "data": { "key": "sendRefund", "outcomes": [{ "key": "notOwed", "kind": "failure", "changes": [] }, { "key": "attemptsUsedUp", "kind": "failure",
    "changes": [] }, { "key": "gatewayError", "kind": "failure", "changes": ["refundAttempts"], "source": "environment" }, { "key": "refunded", "kind": "success",
    "changes": ["refundedTotal"], "events": [{ "lifecycleId": "payment", "event": "refund", "whenUnavailable": "notOwed" }] }] } }
{ "kind": "operation", "data": { "key": "handOver", "outcomes": [{ "key": "notOwed", "kind": "failure", "changes": [] }, { "key": "attemptsRemain", "kind": "failure",
    "changes": [] }, { "key": "handedOver", "kind": "success", "changes": [], "events": [{ "lifecycleId": "payment", "event": "escalate",
    "whenUnavailable": "notOwed" }] }] } }
{ "kind": "operation", "data": { "key": "resolveByHand", "outcomes": [{ "key": "nothingToResolve", "kind": "failure", "changes": [] }, { "key": "resolved",
    "kind": "success", "changes": ["refundedTotal"], "events": [{ "lifecycleId": "payment", "event": "resolve", "whenUnavailable": "nothingToResolve" }] }] } }
{ "kind": "rule", "data": { "anchors": [{ "operationId": "pay", "kind": "effect", "outcome": "paid" }], "expression": { "effects": [{ "outcome": "paid",
    "set": { "paidTotal": { "op": "add", "args": [{ "noun": "paidTotal" }, { "noun": "price" }] } } }] } } }
{ "kind": "rule", "data": { "anchors": [{ "operationId": "sendRefund", "kind": "condition", "outcome": "attemptsUsedUp", "predicate": "attemptsLeft" },
    { "operationId": "handOver", "kind": "condition", "outcome": "attemptsRemain", "predicate": "noAttemptsLeft" }],
    "expression": { "predicates": { "attemptsLeft": { "predicate": { "op": "lt", "args": [{ "noun": "refundAttempts" }, { "noun": "maxAttempts" }] } },
    "noAttemptsLeft": { "predicate": { "op": "not", "args": [{ "predicate": "attemptsLeft" }] } } } } } }
{ "kind": "rule", "data": { "anchors": [{ "operationId": "sendRefund", "kind": "effect", "outcome": "refunded" }, { "operationId": "sendRefund", "kind": "effect",
    "outcome": "gatewayError" }, { "operationId": "resolveByHand", "kind": "effect", "outcome": "resolved" }], "expression": { "effects": [{ "outcome": "refunded",
    "set": { "refundedTotal": { "op": "add", "args": [{ "noun": "refundedTotal" }, { "noun": "price" }] } } }, { "outcome": "gatewayError",
    "set": { "refundAttempts": { "op": "add", "args": [{ "noun": "refundAttempts" }, { "literal": { "type": "integer", "value": "1" } }] } } }, { "outcome": "resolved",
    "set": { "refundedTotal": { "op": "add", "args": [{ "noun": "refundedTotal" }, { "noun": "price" }] } } }] } } }
{ "kind": "rule", "data": { "anchors": [{ "operationId": "sendRefund", "kind": "mustRun" }, { "operationId": "handOver", "kind": "mustRun" }] } }
{ "kind": "rule", "data": { "anchors": [{ "operationId": "resolveByHand", "kind": "mustRun" }] } }
{ "kind": "rule", "data": { "expression": { "claims": { "failedShipmentIsRefunded": { "kind": "eventually", "when": { "happens": { "operationId": "shipOrder",
    "outcome": "outOfStock" } }, "assert": { "state": { "lifecycleId": "payment" }, "in": ["refunded"] } }, "neverRefundMoreThanPaid": { "kind": "invariant",
    "assert": { "op": "lte", "args": [{ "noun": "refundedTotal" }, { "noun": "paidTotal" }] } }, "failedNeverShips": { "kind": "absence",
    "after": { "happens": { "operationId": "shipOrder", "outcome": "outOfStock" } }, "never": { "happens": { "operationId": "shipOrder", "outcome": "shipped" } } },
    "canAlwaysFinish": { "kind": "recoverability", "when": { "state": { "lifecycleId": "payment" }, "in": ["unpaid", "paid", "refundOwed", "manualReview"] },
    "assert": { "state": { "lifecycleId": "payment" }, "in": ["shipped", "refunded"] } } } } } }
```

</details>

<details><summary>排程 94：雇主可以拒絕某個時間，但不能讓員工一直休不到</summary>

```text
雇用：要成立，否則回「已經雇用」：
  沒有任何一筆「員工」 w 符合：
    w 的 編號 是 這位員工
結果是「已雇用」時：
  「員工」新增一筆：編號 這位員工、休假 沒申請、被拒絕幾次 0
申請休假：要成立，否則回「不用申請」：
  有一筆「員工」 w：
    w 的 編號 是 這位員工
    w 的 休假 是 沒申請
結果是「已申請」時：
  「員工」改符合下面條件的每一筆 w
    w 的 編號 是 這位員工
    休假 變成：申請中
答覆休假：要成立，否則回「沒有申請」：
  有一筆「員工」 w：
    w 的 編號 是 這位員工
    w 的 休假 是 申請中
結果是「准假」時：
  「員工」改符合下面條件的每一筆 w
    w 的 編號 是 這位員工
    休假 變成：已准
結果是「已拒絕」時：
  「員工」改符合下面條件的每一筆 w
    w 的 編號 是 這位員工
    休假 變成：沒申請
    被拒絕幾次 變成：w 的 被拒絕幾次 ＋ 1
雇主的決定 是 准 → 「准假」
雇主的決定 是 不准 → 「已拒絕」
答覆休假：要成立，否則回「拒絕太多次」：
  以下至少一項：
    雇主的決定 是 准
    有一筆「員工」 w：
      w 的 編號 是 這位員工
      w 的 被拒絕幾次 小於 最多拒絕幾次
系統保證：只要一直可以申請休假，最後一定會做
系統保證：只要一直可以答覆休假，最後一定會做
休到假了：
  有一筆「員工」 w：
    w 的 編號 是 這位員工
    w 的 休假 是 已准
主張「員工最後休得到假」：對「這位員工」的每一個值，最後一定會
  一旦：
    有一筆「員工」 w：
      w 的 編號 是 這位員工
  最後一定：休到假了
```

```json
{ "kind": "noun", "data": { "key": "leaveStatus", "type": { "type": "enum", "values": ["NONE", "ASKED", "GRANTED"] } } }
{ "kind": "noun", "data": { "key": "leaveDecision", "type": { "type": "enum", "values": ["GRANT", "REFUSE"] } } }
{ "kind": "noun", "data": { "key": "workers", "type": { "type": "list", "identity": "id", "fields": { "id": { "type": "text" }, "leave": { "noun": "leaveStatus" },
    "refusals": { "type": "integer", "min": "0" } } }, "initial": [] } }
{ "kind": "noun", "data": { "key": "refusalLimit", "type": { "type": "integer", "min": "1" }, "initial": "2" } }
{ "kind": "noun", "data": { "key": "worker", "type": { "type": "text" } } }
{ "kind": "operation", "data": { "key": "hireWorker", "params": ["worker"], "outcomes": [{ "key": "alreadyHired", "kind": "failure", "changes": [] }, { "key": "hired",
    "kind": "success", "changes": ["workers"] }] } }
{ "kind": "operation", "data": { "key": "askLeave", "params": ["worker"], "outcomes": [{ "key": "notNeeded", "kind": "failure", "changes": [] }, { "key": "asked",
    "kind": "success", "changes": ["workers"] }] } }
{ "kind": "operation", "data": { "key": "answerLeave", "params": ["worker", "leaveDecision"], "outcomes": [{ "key": "nothingAsked", "kind": "failure", "changes": [] },
    { "key": "refusedTooOften", "kind": "failure", "changes": [] }, { "key": "leaveApproved", "kind": "success", "changes": ["workers"] }, { "key": "refused",
    "kind": "success", "changes": ["workers"] }] } }
{ "kind": "rule", "data": { "anchors": [{ "operationId": "hireWorker", "kind": "condition", "outcome": "alreadyHired", "predicate": "workerIsNew" },
    { "operationId": "hireWorker", "kind": "effect", "outcome": "hired" }], "expression": { "predicates": { "workerIsNew": { "predicate": { "op": "not",
    "args": [{ "op": "exists", "list": "workers", "as": "w", "holds": { "op": "all", "args": [{ "op": "eq", "args": [{ "field": "id", "of": "w" },
    { "noun": "worker" }] }] } }] } } }, "effects": [{ "outcome": "hired", "set": { "workers": { "edit": { "add": [{ "record": { "id": { "noun": "worker" },
    "leave": { "literal": { "type": "enum", "value": "NONE" } }, "refusals": { "literal": { "type": "integer", "value": "0" } } } }] } } } }] } } }
{ "kind": "rule", "data": { "anchors": [{ "operationId": "askLeave", "kind": "condition", "outcome": "notNeeded", "predicate": "leaveNotAsked" },
    { "operationId": "askLeave", "kind": "effect", "outcome": "asked" }], "expression": { "predicates": { "leaveNotAsked": { "predicate": { "op": "exists",
    "list": "workers", "as": "w", "holds": { "op": "all", "args": [{ "op": "eq", "args": [{ "field": "id", "of": "w" }, { "noun": "worker" }] }, { "op": "eq",
    "args": [{ "field": "leave", "of": "w" }, { "literal": { "type": "enum", "value": "NONE" } }] }] } } } }, "effects": [{ "outcome": "asked",
    "set": { "workers": { "edit": { "change": { "as": "w", "where": { "op": "eq", "args": [{ "field": "id", "of": "w" }, { "noun": "worker" }] },
    "set": { "leave": { "literal": { "type": "enum", "value": "ASKED" } } } } } } } }] } } }
{ "kind": "rule", "data": { "anchors": [{ "operationId": "answerLeave", "kind": "condition", "outcome": "nothingAsked", "predicate": "leaveAsked" },
    { "operationId": "answerLeave", "kind": "effect", "outcome": "leaveApproved" }, { "operationId": "answerLeave", "kind": "effect", "outcome": "refused" }],
    "expression": { "predicates": { "leaveAsked": { "predicate": { "op": "exists", "list": "workers", "as": "w", "holds": { "op": "all", "args": [{ "op": "eq",
    "args": [{ "field": "id", "of": "w" }, { "noun": "worker" }] }, { "op": "eq", "args": [{ "field": "leave", "of": "w" }, { "literal": { "type": "enum",
    "value": "ASKED" } }] }] } } } }, "effects": [{ "outcome": "leaveApproved", "set": { "workers": { "edit": { "change": { "as": "w", "where": { "op": "eq",
    "args": [{ "field": "id", "of": "w" }, { "noun": "worker" }] }, "set": { "leave": { "literal": { "type": "enum", "value": "GRANTED" } } } } } } } },
    { "outcome": "refused", "set": { "workers": { "edit": { "change": { "as": "w", "where": { "op": "eq", "args": [{ "field": "id", "of": "w" }, { "noun": "worker" }] },
    "set": { "leave": { "literal": { "type": "enum", "value": "NONE" } }, "refusals": { "op": "add", "args": [{ "field": "refusals", "of": "w" },
    { "literal": { "type": "integer", "value": "1" } }] } } } } } } }] } } }
{ "kind": "rule", "data": { "anchors": [{ "operationId": "answerLeave", "kind": "condition" }], "decisionTable": { "key": "answer", "inputs": ["leaveDecision"],
    "outputs": [{ "key": "result", "type": { "outcome": true } }], "hitPolicy": "unique", "rules": [{ "key": "grant", "when": { "leaveDecision": "GRANT" },
    "then": { "result": "leaveApproved" } }, { "key": "refuse", "when": { "leaveDecision": "REFUSE" }, "then": { "result": "refused" } }] } } }
{ "kind": "rule", "data": { "anchors": [{ "operationId": "answerLeave", "kind": "condition", "outcome": "refusedTooOften", "predicate": "mayRefuse" }],
    "expression": { "predicates": { "mayRefuse": { "predicate": { "op": "any", "args": [{ "op": "eq", "args": [{ "noun": "leaveDecision" }, { "literal": { "type": "enum",
    "value": "GRANT" } }] }, { "op": "exists", "list": "workers", "as": "w", "holds": { "op": "all", "args": [{ "op": "eq", "args": [{ "field": "id", "of": "w" },
    { "noun": "worker" }] }, { "op": "lt", "args": [{ "field": "refusals", "of": "w" }, { "noun": "refusalLimit" }] }] } }] } } } } } }
{ "kind": "rule", "data": { "anchors": [{ "operationId": "askLeave", "kind": "mustRun" }] } }
{ "kind": "rule", "data": { "anchors": [{ "operationId": "answerLeave", "kind": "mustRun" }] } }
{ "kind": "rule", "data": { "expression": { "predicates": { "leaveGranted": { "predicate": { "op": "exists", "list": "workers", "as": "w", "holds": { "op": "all",
    "args": [{ "op": "eq", "args": [{ "field": "id", "of": "w" }, { "noun": "worker" }] }, { "op": "eq", "args": [{ "field": "leave", "of": "w" },
    { "literal": { "type": "enum", "value": "GRANTED" } }] }] } } } }, "claims": { "leaveIsGrantedEventually": { "kind": "eventually", "for": ["worker"],
    "when": { "op": "exists", "list": "workers", "as": "w", "holds": { "op": "all", "args": [{ "op": "eq", "args": [{ "field": "id", "of": "w" },
    { "noun": "worker" }] }] } }, "assert": { "predicate": "leaveGranted" } } } } } }
```

</details>

<details><summary>協作 54：開了「撤銷過期核准」時，PR 的差異一變，原本的核准就作廢</summary>

```text
核准：要成立，否則回「核准過了」：
  沒有任何一筆「核准」 a 符合：
    a 的 人 是 審查的人
結果是「已核准」時：
  「核准」新增一筆：人 審查的人
合併：要成立，否則回「沒有核准」：
  有一筆「核准」 a
結果是「已推上去」時：
  「核准」移除符合下面條件的每一筆 a
    撤銷過期核准
主張「不會用過期的核准合併」：一定不會發生
  從這件事之後：剛推 commit，結果是「已推上去」，而且 撤銷過期核准
  到這件事之前：剛核准，結果是「已核准」
  不會：剛合併，結果是「已合併」
```

```json
{ "kind": "lifecycle", "data": { "key": "pullRequest", "initial": "open", "states": { "open": { "on": { "push": "open", "merge": "merged" } },
    "merged": { "type": "final" } } } }
{ "kind": "noun", "data": { "key": "approvals", "type": { "type": "list", "identity": "user", "fields": { "user": { "type": "text" } } }, "initial": [] } }
{ "kind": "noun", "data": { "key": "dismissStale", "type": { "type": "boolean" }, "outside": "fixed" } }
{ "kind": "noun", "data": { "key": "reviewer", "type": { "type": "text" } } }
{ "kind": "operation", "data": { "key": "approve", "params": ["reviewer"], "outcomes": [{ "key": "alreadyApproved", "kind": "failure", "changes": [] },
    { "key": "approved", "kind": "success", "changes": ["approvals"] }] } }
{ "kind": "operation", "data": { "key": "pushCommit", "params": [], "outcomes": [{ "key": "closed", "kind": "failure", "changes": [] }, { "key": "pushed",
    "kind": "success", "changes": ["approvals"], "events": [{ "lifecycleId": "pullRequest", "event": "push", "whenUnavailable": "closed" }] }] } }
{ "kind": "operation", "data": { "key": "mergePullRequest", "params": [], "outcomes": [{ "key": "closed", "kind": "failure", "changes": [] }, { "key": "approvalMissing",
    "kind": "failure", "changes": [] }, { "key": "merged", "kind": "success", "changes": [], "events": [{ "lifecycleId": "pullRequest", "event": "merge",
    "whenUnavailable": "closed" }] }] } }
{ "kind": "rule", "data": { "anchors": [{ "operationId": "approve", "kind": "condition", "outcome": "alreadyApproved", "predicate": "reviewerIsNew" },
    { "operationId": "approve", "kind": "effect", "outcome": "approved" }], "expression": { "predicates": { "reviewerIsNew": { "predicate": { "op": "not",
    "args": [{ "op": "exists", "list": "approvals", "as": "a", "holds": { "op": "eq", "args": [{ "field": "user", "of": "a" }, { "noun": "reviewer" }] } }] } } },
    "effects": [{ "outcome": "approved", "set": { "approvals": { "edit": { "add": [{ "record": { "user": { "noun": "reviewer" } } }] } } } }] } } }
{ "kind": "rule", "data": { "anchors": [{ "operationId": "mergePullRequest", "kind": "condition", "outcome": "approvalMissing", "predicate": "someoneApproved" }],
    "expression": { "predicates": { "someoneApproved": { "predicate": { "op": "exists", "list": "approvals", "as": "a" } } } } } }
{ "kind": "rule", "data": { "anchors": [{ "operationId": "pushCommit", "kind": "effect", "outcome": "pushed" }], "expression": { "effects": [{ "outcome": "pushed",
    "set": { "approvals": { "edit": { "remove": { "as": "a", "where": { "noun": "dismissStale" } } } } } }], "claims": { "noMergeOnStaleApproval": { "kind": "absence",
    "after": { "op": "all", "args": [{ "happens": { "operationId": "pushCommit", "outcome": "pushed" } }, { "noun": "dismissStale" }] },
    "until": { "happens": { "operationId": "approve", "outcome": "approved" } }, "never": { "happens": { "operationId": "mergePullRequest",
    "outcome": "merged" } } } } } } }
```

</details>

<details><summary>協作 75：同步時不直接寫目的檔，先寫暫存檔再換上去</summary>

```text
收一塊：要成立，否則回「都收到了」：
  暫存檔收到幾塊 小於 總共幾塊
結果是「收到」時：
  暫存檔收到幾塊 變成：暫存檔收到幾塊 ＋ 1
換上去：要成立，否則回「還沒收完」：
  暫存檔收到幾塊 是 總共幾塊
結果是「已換上去」時：
  目的檔有幾塊 變成：暫存檔收到幾塊
  暫存檔收到幾塊 變成：0
主張「目的檔永遠完整」：隨時都要成立
  成立的是：目的檔有幾塊 是 總共幾塊
```

```json
{ "kind": "noun", "data": { "key": "blockCount", "type": { "type": "integer", "min": "1" }, "initial": "3" } }
{ "kind": "noun", "data": { "key": "tempBlocks", "type": { "type": "integer", "min": "0" }, "initial": "0" } }
{ "kind": "noun", "data": { "key": "targetBlocks", "type": { "type": "integer", "min": "0" }, "initial": "3" } }
{ "kind": "operation", "data": { "key": "receiveBlock", "params": [], "outcomes": [{ "key": "allReceived", "kind": "failure", "changes": [] }, { "key": "received",
    "kind": "success", "changes": ["tempBlocks"] }] } }
{ "kind": "operation", "data": { "key": "replaceTarget", "params": [], "outcomes": [{ "key": "incomplete", "kind": "failure", "changes": [] }, { "key": "replaced",
    "kind": "success", "changes": ["targetBlocks", "tempBlocks"] }] } }
{ "kind": "rule", "data": { "anchors": [{ "operationId": "receiveBlock", "kind": "condition", "outcome": "allReceived", "predicate": "blocksMissing" },
    { "operationId": "receiveBlock", "kind": "effect", "outcome": "received" }], "expression": { "predicates": { "blocksMissing": { "predicate": { "op": "lt",
    "args": [{ "noun": "tempBlocks" }, { "noun": "blockCount" }] } } }, "effects": [{ "outcome": "received", "set": { "tempBlocks": { "op": "add",
    "args": [{ "noun": "tempBlocks" }, { "literal": { "type": "integer", "value": "1" } }] } } }] } } }
{ "kind": "rule", "data": { "anchors": [{ "operationId": "replaceTarget", "kind": "condition", "outcome": "incomplete", "predicate": "tempIsComplete" },
    { "operationId": "replaceTarget", "kind": "effect", "outcome": "replaced" }], "expression": { "predicates": { "tempIsComplete": { "predicate": { "op": "eq",
    "args": [{ "noun": "tempBlocks" }, { "noun": "blockCount" }] } } }, "effects": [{ "outcome": "replaced", "set": { "targetBlocks": { "noun": "tempBlocks" },
    "tempBlocks": { "literal": { "type": "integer", "value": "0" } } } }] } } }
{ "kind": "rule", "data": { "expression": { "claims": { "targetAlwaysComplete": { "kind": "invariant", "assert": { "op": "eq", "args": [{ "noun": "targetBlocks" },
    { "noun": "blockCount" }] } } } } } }
```

</details>

### 17.2 複查的 11 項怎麼處理

| 項 | 處理 |
| --- | --- |
| 1 `within` 做完不歸零，時間停住 | 做完重新計時；保證的是試過（§3） |
| 2 試過的範圍裡做不到，被當成做不到 | 沒試完的參數當成不知道，再問一次；清單滿了算有事可做（§5.1） |
| 3 有保證但其實走不出去，被當成成立 | 超出範圍、挑不到時，當成不知道會變成什麼（§1.2） |
| 4 推不出來的部分沒寫 | §1.2 的表；`creates` 的 Lifecycle 不知道 |
| 5 `mustRun` 的意思 | 定義做得到、做了、哪一筆；帶 `outcome` 的不保證有人去試（§3） |
| 6 名字不夠多，`for` 兩個名字固定成同一個 | 個數照欄位算；相同和不同的都問（§5.1、§2） |
| 7 時間 | 格數照時間點和計時的個數；時間一直往前走；期間寫死的也算（§4） |
| 8 證據誇大 | 設定、起點、每一項限定都進句子；猜的起點只到 D 級（§5） |
| 9 外部失敗和 D495 不一致 | 照 D495，不受限（§1.1） |
| 10 guard 抽象會少掉東西 | 4c 只接手三種主張，逐項寫明由誰做；缺 `initial` 不報錯（§8.1） |
| 11 參數候選沒帶進新的模型 | 帶進主張、條件、`effect`、起始值和設定的數（§5.1） |

複查的建議也處理了：名字拿來比大小時不互換（§6）、`absence` 的定義（§2）、斷斷續續的條件（§3）、`invariant` 兩句都列（§5.2）、`external`（§2）。

### 17.3 這份做了才寫得出來的規則

| 編號 | 規則 | 怎麼寫 |
| --- | --- | --- |
| 排程 94 | 不能讓員工一直休不到 | `eventually`，寫了完整的 JSON（§17.1） |
| 協作 75 | 先寫暫存檔再換上去 | 兩個操作加 `invariant`，寫了完整的 JSON |
| 自家 202 | 寫到一半當機，復原之後不會留下一半 | 和協作 75 同一種寫法，多一個「復原」操作；沒有另外寫 JSON |
| 協作 109 | 超過 3 個月的通知取消 Saved 後，一天內消失 | 3 個月用日曆（第 8 組），「一天內」用清理操作的 `mustRun` 加 `within`；沒有另外寫 JSON。清理不會失敗，所以「試過」就是清掉了 |
