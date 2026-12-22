# 狀態模型：資料和流程一起檢查（草案）

[← 索引](../README.md)

- 狀態：〔草案〕，**語意還在修，先不要照這份實作**。獨立複查找到 11 項語意要改，多數會得到假的「成立」或假的反例，下一版修正。
- 起點：owner 2026-12-22 決定「把資料放進狀態模型」（§13）。這是 D496 補格式的第 4 組，其他組在[補格式的整體設計](logic-extension.md)；那一份不需要這一份就能實作。
- 這一份需要那一份的：名詞的形狀（第 1 組）、清單的一筆（第 2 組）、操作的 `returns`、`edit`、`choices`（第 3 組）、證據的層級和背景檢查（第 0 組）。
- 「協作 84」「排程 94」「自家 202」是[盤點](logic-inventory.md)裡的編號。規則的中文說明由 prototype 從 JSON 產生，完整的 JSON 在 §16。

## 0. 摘要

現在的檢查一次只看一個操作。「已接受的人數永遠不超過名額」「出貨失敗之後，最後一定會退款」這種話，要把資料和 Lifecycle 接在一起，從一開始一步一步走，才檢查得到。

- **作者不另外寫模型**：工具從操作、Rule、名詞和 Lifecycle 推出來（§1）。作者寫的是主張 `claims`（§2）和「系統保證會做」`mustRun`（§3）。
- **五種主張**：隨時成立、走得到、都還有路走得到、最後一定會、在那之前一定不會。
- **證據**：小的大小全部走完，寫「幾筆以內全部成立」；走得完、又沒有限定任何東西才是證明（§5）。
- **引擎**：`bedrock/lifecycle` 不改，另外做一個通用的狀態圖分析（§7）。
- **分三個工作項目**：4a 走狀態、4b 最後一定會和時間、4c 取代 guard 抽象（§11）。
- 多 1 條自家、3 條領域的規則寫得出來。主要增加的是抓得到的錯：每一條改資料的 Rule 都能一起走。

## 1. 模型從哪裡來

| 模型的部分 | 來源 |
| --- | --- |
| 一個狀態 | 每份 Lifecycle 的快照，加上會被操作改、或由外面決定的名詞的值 |
| 一開始 | Lifecycle 的初始狀態；名詞的 `initial`（選填，新加的）。沒寫時用例子列操作前的值，都沒有就從空的清單開始，並提醒作者 |
| 往前一步 | 一個操作的每一種結果：條件和決策表選出結果，照 `effect`、`edit`、`choices` 改值，再觸發事件。外部決定的失敗兩種都走 |
| 其他會動的 | 沒有操作觸發的事件（環境事件，照它的條件）、時間、外面改的值（§4） |

Lifecycle 的格式不變，裡面也不寫資料：順序照舊由 Lifecycle 管，條件由 Rule 管（D232）。改變的是檢查時把兩邊接起來。沒有 Lifecycle 的規格也能查，例如只有一份清單的候補名單。

## 2. 能問什麼：`claims`（4a、4b）

寫在 Rule 的 `expression.claims`，和 `properties` 放在一起，不用寫錨點：會影響它的操作由工具從讀到的資料反推，漏掉一個操作的問題就不會發生。

| `kind` | 意思 | 欄位 |
| --- | --- | --- |
| `invariant` | 隨時都要成立 | `assert` |
| `reachability` | 一定走得到 | `assert` |
| `recoverability` | 在這種情況下，都還有路走得到 | `when`、`assert` |
| `eventually` | 一旦這樣，不管怎麼走，最後一定會 | `when`、`assert` |
| `absence` | 這件事之後，到那件事之前，一定不會 | `after`、`until`（可省略）、`never` |

- 前三個和 Lifecycle 的 assertion 同名，意思也相同（§7）。
- 條件照舊用 Predicate，另外多兩種寫法：`{ "state": { "lifecycleId": "payment" }, "in": ["refunded"] }` 是在哪個狀態；`{ "happens": { "operationId": "shipOrder", "outcome": "outOfStock" } }` 是剛做了什麼、結果是什麼。只有 `claims` 能用。
- `for` 列出名詞時，對它的每一個值各問一次，例如每一張訂單。
- `absence` 裡 `until` 發生的那一步不算在「之前」。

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

「最後一定會」要有人去做。**預設誰都可能停下來**：操作可以永遠沒有人呼叫，環境事件可以永遠不發生。要靠系統做的事，用錨點 `mustRun` 寫成一條 Rule：

| 寫法 | 保證什麼 |
| --- | --- |
| `{ "operationId": "sendRefund", "kind": "mustRun" }` | 只要一直做得到，最後一定會做 |
| 加 `"within": "PT15M"` | 只要一直做得到，15 分鐘內一定會做（要有時間，§4） |
| 加 `"outcome": "refunded"` | 一直試，總有一次是這個結果。只給會遇到外部失敗的操作用 |

- 它是一條需求：實作要有排程或工作佇列去做這件事。交接把用到的每一條列成「要由實作保證」。
- `for` 的那一個值分開算：釋放別張訂單，不算有釋放這一張。
- 做不到的呼叫不算有做。
- 時間一定會往前走，不用寫。
- 反例有兩種，都附整串操作：**停在這裡**，沒有任何一件保證會做的事做得到；或**一直繞圈**，每一件保證的事都有照做，還是到不了。

退款的四個錯都抓得到：

| 寫錯的地方 | 反例 |
| --- | --- |
| 失敗時沒有累計次數 | 付款 → 缺貨 → 退款失敗，一直重複 |
| 沒有寫次數用完一定會轉人工 | 付款 → 缺貨 → 退款失敗 3 次 → 停在這裡 |
| 沒有寫人工處理一定會做 | 付款 → 缺貨 → 退款失敗 3 次 → 轉人工 → 停在這裡 |
| 「試一次退款」和「轉人工」寫成同一個操作 | 次數用完的那一次也可能遇到金流失敗，一直重複 |

最後一個是寫這個例子時真的犯的錯，由 prototype 找到。

## 4. 時間和外面決定的值：`outside`

沒有操作會改、又不是參數的名詞，如果 `claims` 讀得到它，要說清楚它怎麼變。寫了 `initial` 的是設定，照那個值；其他的加 `outside`：

| `outside` | 意思 | 例子 |
| --- | --- | --- |
| `fixed` | 可能是任何一個值，執行中不變 | 會員等級、有沒有開「撤銷過期核准」 |
| `free` | 隨時可能變成任何一個值 | 網路通不通 |
| `increasing` | 只會往前走，只給 `instant` | 現在 |

兩種都沒寫是 B 級。`fixed` 就是現在 guard 抽象的假設，只是改由作者明講。

**時間**：兩個時間點之間切成幾格往前走，格數是「清單最多幾筆加 1」，才分得出誰先到期。「啟用中的 token 都還沒到期」會找到「發 token → 過一小時」這個反例。

## 5. 狀態怎麼控制，證據怎麼標

對作者只有一種主張和一句證據，裡面用五種手段，可以一起用：

| 手段 | 做法 | 會不會影響結論 |
| --- | --- | --- |
| 只放相關的 | 從主張讀到的資料反推，只放會影響它的名詞和操作 | 不會 |
| 名字可以互換 | 人、訂單編號只比相不相等時，換個名字算同一個狀態 | 不會 |
| 數字分組 | 只和固定的數、筆數比大小的整數，每一段取一個代表；計數器超過最大的那個數之後算同一種（比照 guard 抽象的分類） | 不會 |
| 限定大小 | 清單從 1 筆往上加，直到用完預算；分不了組的數字只試幾個值 | 會，要寫出來 |
| 逐一檢查操作 | 對每一個會改到它的操作，用證明檢查「做之前成立，做完還成立」。數字不限、步數不限 | 只用在 `invariant` |

- 前三種不改變結論：20 個對的和錯的主張各關掉一種化簡，79 次結論相同，1 次關掉之後走不完。
- 走狀態用的是真的值，不是抽象的區域，所以**每個反例都是一串真的做得出來的操作**，可以直接存成好幾步的例子（[補格式的整體設計](logic-extension.md) §1）。

| 結果 | 標成 |
| --- | --- |
| 全部走完，沒有限定任何東西 | 證明 |
| 走完，但限定了筆數、數字或時間的格數 | 限定大小，寫出限定了什麼 |
| 逐一檢查操作通過 | 限定大小，寫「數字和步數不限，清單 7 筆以內」；清單的 `maxItems` 在這個筆數以內就是證明 |
| 用完預算 | 前一個走完的大小；連 1 筆都走不完就是「沒有查完」 |

`invariant` 兩種都做，取比較強的那一句。例子：協作 84「版本數不超過上限」走狀態時上限是 500 版，走幾筆碰不到，要寫「這個大小碰不到上限的門檻」（[補格式的整體設計](logic-extension.md) §1.3）；逐一檢查操作把上限當成任意的數，4 版以內全部成立。

**反例算哪一級**，照 owner 的決定（§13），走得到才擋：

| 主張 | C 級，附整串操作 | D 級 |
| --- | --- | --- |
| `invariant` | 走得到的反例 | 逐一檢查操作找到反例，但從一開始走不到：可能還缺一條限制，或只是參數沒試到 |
| `absence`、`eventually` | 走得到的反例；`eventually` 是停住或繞圈 | — |
| `recoverability` | 從走得到的狀態，每一條路都看完了還是到不了 | 有的路超出限定的大小 |
| `reachability` | 全部走完還是走不到 | 限定的大小裡走不到 |

錨在操作上的 invariant 用同一套，修訂 D464 (2)、D495：找到反例之後，看操作之前的那個狀態走不走得到。它以後只留給比較操作前後兩個值的主張。

## 6. 量測

三個例子，每個主張各自計算，上限是 60 秒 CPU 或 300,000 個狀態（條件見 §15）：

| 例子和主張 | 2 筆 | 3 筆 | 4 筆 | 5 筆 | 走得完的最大 |
| --- | --- | --- | --- | --- | --- |
| 候補：正取不超過名額（`invariant`） | 17，0.04 秒 | 50，0.21 秒 | 127，0.32 秒 | 300，0.72 秒 | 9 人：7,136，13.8 秒 |
| 候補：空出名額最後一定有人遞補（`eventually`） | 17，0.02 秒 | 50，0.03 秒 | 127，0.07 秒 | 300，0.20 秒 | 9 人：7,136，12.6 秒 |
| 候補：取消之後，重新報名之前不會在名單上（`absence`） | 56，0.08 秒 | 207，0.25 秒 | 639，0.67 秒 | 1,788，1.8 秒 | 8 人：29,297，42.1 秒 |
| 訂單：保留量不超過庫存（`invariant`） | 261，0.26 秒 | 1,504，1.9 秒 | 5,078，5.2 秒 | 12,744，16.0 秒 | 5 張：12,744，16.0 秒 |
| 訂單：保留最後一定會出貨或釋放（`eventually`） | 744，0.70 秒 | 5,355，4.8 秒 | 20,962，18.2 秒 | 沒走完（54,108 個狀態） | 4 張：20,962，18.2 秒 |
| 訂單：15 分鐘內一定釋放（`within`） | 1,521，1.1 秒 | 20,024，24.6 秒 | — | — | 3 張：20,024，24.6 秒 |

- 每一格是「狀態數，CPU 時間」。候補試到 9 人，`absence` 的 9 人沒走完；訂單試到 5 張，期限只試到 3 張（「—」）。訂單的庫存是 3 件，每張訂 1 或 2 件。
- 退款沒有清單，**全部走得完，是證明**：最多重試 3 次是 13，0.01 秒；重試 10,000 次是 20,007，2.4 秒。
- 退款改成不限次數、也不轉人工時，要加「一直試，總有一次成功」才成立；只寫「最後一定會做」不成立，因為可以一直失敗。

**各種化簡的效果**：

| 化簡 | 沒有做時 | 做了 |
| --- | --- | --- |
| 名字可以互換，候補 4 人 | 9,495，5.9 秒 | 127，0.07 秒 |
| 名字可以互換，候補 5 人 | 沒走完（130,008 個狀態） | 300，0.20 秒 |
| 名字可以互換，訂單 3 張 | 28,439，19.4 秒 | 5,355，4.8 秒 |
| 數字分組，候補 6 人（沒有做時名額只試 1–8） | 807，1.4 秒 | 681，0.62 秒，而且包含所有名額 |
| 數字分組，退款寫錯的版本（次數用完那一次也可能失敗，次數一直加） | 走到 40,000 個狀態還沒走完 | 16 個狀態，找到反例 |
| 只放相關的，候補 3 人和退款在同一份規格 | 650，1.3 秒 | 13，不到 0.01 秒 |
| 逐一檢查操作（名額的例子） | 走狀態只到固定的名額和人數 | 7 人以內、名額任意、步數不限，1.7 秒（§1.4） |
| 時間的格數切細一倍，訂單 3 張 | 15,391，8.7 秒 | 5,355，4.8 秒，結論相同 |

**多大會查不完**：

- 每多一筆，候補的狀態數變成 2 到 4 倍；訂單要記每一張的到期時間，變成 4 到 18 倍。產品一個主張的預算如果是 10 秒 CPU，會看到的多半是「3 到 5 筆以內全部成立」。
- 互相沒有關係的資料會相乘：候補 2 人（17 個狀態）和退款（13 個）放在一起是 221 個。所以只放相關的很重要，但主張真的要看兩份清單時就避不掉。
- **一直變大、又不是只和固定的數比大小的數**永遠走不完，例如版本號、流水號、累計金額。讀到它的 `invariant` 靠逐一檢查操作；讀到它的 `eventually` 只能寫「沒有查完」。協作 26 的版本號就是這樣，主張只要不讀它就沒事。
- 超出限定大小的走法沒有看。「3 張以內全部成立」不表示第 4 張也成立。

## 7. 和 `bedrock/lifecycle` 的關係

**要不要改引擎**：

| 做法 | 好處 | 代價 |
| --- | --- | --- |
| 改 `bedrock/lifecycle`，讓快照帶資料 | 只有一個引擎 | 每一種分析（因式分解、折疊、路徑、計數）都要重新定義帶資料時的意思，很難保證既有結果不變（D310）；沒有 Lifecycle 的規格也得先造一份 |
| **另外做一個通用的狀態圖分析**（建議） | `bedrock/lifecycle` 一行都不用改，既有的結果不變 | 多一個模組；同一份 Lifecycle 有兩個地方在走 |

建議的分工，照 D344：

- 新的 `bedrock/transitions`：輸入是起始狀態、「下一步」的函式和狀態的 key，回答五種主張、反例和預算。它不認得操作、Rule 或 Lifecycle。
- specdesk 的整合層：從規格推出「下一步」。Lifecycle 的部分呼叫 `bedrock/lifecycle` 既有的 `transition()`，不自己解讀狀態圖。
- 逐一檢查操作用 `bedrock/expression` 的證明。

owner 選的選項寫「要改底層引擎」。量過之後不用改它，能回答的問題相同。

**既有的 assertion 能不能直接延伸成讀資料**：

| Lifecycle 的 assertion | 延伸 |
| --- | --- |
| `invariant`、`reachability`、`recoverability` | 可以，名稱和意思都相同。用 600 份隨機的模型對照，1,800 個結論全部相同 |
| `transition`（某個事件之後要成立） | 不用新的種類，寫成 `invariant` 加 `happens` |
| `response`（一定會在幾步內走到） | **不能直接用**，所以另外叫 `eventually`。`response` 必填步數，而且假設「只要還有事做得到，就一定會有下一步」。有資料時別人隨時可以做別的事，數步數沒有意義，這個假設也會蓋掉「沒有人負責做」的錯 |

Lifecycle 裡的 assertion 照舊寫、照舊算，留給只看順序的主張；要讀資料的寫在 Rule。

**guard 抽象不用再獨立存在**（4c）。它現在做的是：把決策表的變數分類取代表值，在整條路徑上固定，再重跑一次分析。這就是狀態模型裡 `fixed` 的名詞，分類的程式搬過去用（上面 1,800 個對照比的就是這個）。換過去之後：

- 會被操作改的值跟著操作變，不再假設整條路徑不變。所以有些 assertion 的結論會變：原本因為值固定而走不到的，可能變成走得到，反過來也有。
- 照舊先跑不含資料的分析，再跑含資料的。原本不成立、含資料之後走不到的，照舊列成資訊；含資料之後才不成立的，照舊是已知矛盾（D405 (1)、(2)）。
- `lifecycle.guard_value_changed_by_operation` 拿掉，兩個 guard 上限的設定併進新的預算。
- 換過去以前，guard 抽象照舊，兩套不會同時算同一份 Lifecycle。

**固定的假設說明**（D263、D418）：不含資料的分析照舊附那幾句，那些話對它仍然成立。狀態模型的結果不附，改列這一次真的用到的：哪些 `mustRun`、哪些值由外面決定、時間切幾格、限定了什麼、設定用哪個值。

**次數**（D416、D419）：次數寫成名詞就好，像退款試了幾次；計數器 member 照舊能用。專用的計數器語法不需要了。

## 8. 和性質、同時做的關係

- **性質的 `steps`**（[補格式的整體設計](logic-extension.md) §8.1）：每一步就是狀態模型往前走的那一步，用同一段程式。差別是性質從「符合前提的任何資料」開始，主張從「一開始」開始。這份做了之後，性質找到反例時也看得出起點走不走得到；走不到時不擋，算未完成（§13）。
- **同時做**（[補格式的整體設計](logic-extension.md) §8.3）：起點換成走得到的狀態，反例就附得出從一開始怎麼走到那裡，也照 §5 分級。從任意資料開始證明時，最難的一對只到 2 筆、要 2.7 秒；換成走得到的狀態，5 個人、648 對呼叫是 0.4 秒。代價是角色只試得到操作給得出來的那幾種。
- **好幾步的例子**：`claims` 的反例可以存成帶例子表的 Scenario。
- **中途當機**：把每一段寫成一個操作。沒有人保證下一個操作會發生，所以走狀態時本來就包含「做到一半停下來」。協作 75「先寫暫存檔再換上去」寫成「收一塊」和「換上去」，主張是「目的檔永遠完整」（§16）。

## 9. 和既有模型怎麼接、怎麼呈現

| 既有的東西 | 怎麼接 |
| --- | --- |
| 依賴圖、Impact | 多這些邊：`claims` 和會影響它的操作、`mustRun` 和靠它的 `eventually`。`initial` 改了只影響讀它的主張 |
| digest | `initial`、`outside` 算進名詞的 digest；`claims` 和性質一樣算進 Rule 的 digest |
| 覆蓋 | 每一條 `claims` 是一個主張目標，標層級 |
| 交接 | 附上靠哪些 `mustRun`（要由實作保證）、哪些值由外面決定、限定了什麼。以操作或 Feature 為範圍時，會被它影響的 `claims` 一起列參照 |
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
主張：出貨失敗之後，最後一定會退款                      ✔ 證明
  不限步數，13 個狀態全部走完
  靠這些保證：退款、轉人工、人工退款最後都會做（要由實作保證）
```

## 10. 分級

照 D472，沒有新增級別。反例的分級見 §5 的表，其他：

- A 級：`kind` 和欄位對不上。
- B 級：`claims` 讀到不知道怎麼變的名詞、`happens` 或 `state` 指錯。
- D 級：沒有查完、主張讀到的名詞沒寫起始值。
- 走狀態找到的反例不用亂數，同樣的設定一定得到同樣的結果，所以新造成的擋 merge；抽樣找到的照舊只擋 G2（D472）。

## 11. 工作項目

| 工作項目 | 要先有 | 自家：檢查得到 | 領域 | 主要風險 |
| --- | --- | --- | --- | --- |
| 4 的技術驗證 | 第 0 組 | — | — | 不 merge 產品程式 |
| 4a 走狀態 | 第 0、3 組 | +1 | 協作 +1 | 狀態數長得快；化簡寫錯會漏掉反例 |
| 4b 最後一定會和時間 | 4a | 0 | 排程 +1；日曆做了之後協作 +1 | 保證和假設要讓人看得懂；時間切得夠不夠細 |
| 4c 取代 guard 抽象 | 4a | 0 | 0 | 既有 Lifecycle 的主張結論會變 |

**狀態模型拆成三個**，每一個 merge 之後都有用：

- **4a 走狀態**：`invariant`、`reachability`、`recoverability`、`absence`，名詞的 `initial` 和 `outside: fixed`、`free`，逐一檢查操作，操作的 invariant 改成走得到才擋。新的 `bedrock/transitions` 在這裡。
- **4b 最後一定會和時間**：`eventually`、`mustRun`、`outside: increasing`、`within`。只加新東西，不改 4a 的結果。
- **4c 取代 guard 抽象**：既有的 Lifecycle 主張改用狀態模型。這是唯一會改變既有結論的一步，所以自己一個 PR；驗收是現有 guard 抽象的測試逐一對照，每一個不同都要說得出原因（會被操作改的值）。

**要提前做技術驗證**，在第 0 組之後。其他組不用等它的結果，因為它們的格式不依賴這份設計。純量名詞、`effect` 和 Lifecycle 現在都有，所以不用等新格式：

- 退款的例子和 `specdesk-spec` 裡現有的操作、Lifecycle，接上產品的求值器和 `transition()`。候補和訂單要新增、移除一筆，用驗證完就丟的程式補上。
- 量三件事：每秒走幾個轉換、實際的規格一個主張會牽連幾個操作、推出來的模型和現有的例子列是不是相符。
- 通過的標準：候補 5 人、訂單 3 張在一份預算內走完；不含資料的主張和 `bedrock/lifecycle` 的結果全部相同。不通過時，先回來改這份文件。

## 12. 不做的

| 不做 | 理由 | 代價 |
| --- | --- | --- |
| 在 Lifecycle 的檔案裡寫資料 | 狀態模型由工具推出來；順序和條件各寫在一個地方（D232） | — |
| 限定大小以外的「最後一定會」 | 要作者另外寫一個會一直變小的量來證明，格式和說明都變難 | 只到「幾筆以內」 |

## 13. 已決定

owner 2026-12-22 的回答，引號裡是原話或選項的原文：

| 題目 | 回答 |
| --- | --- |
| 流程加資料 | 「把資料放進狀態模型」。這不是當時建議的選項，選項寫明的代價是「要改底層引擎，狀態數很快超過上限，大多會顯示沒查完」 |
| 「隨時成立」的反例走不到 | 「不擋，算未完成」 |
| 操作的 invariant 和「隨時成立」用同一套標準 | 「都改成走得到才擋」 |
| 「最後一定會」沒寫誰保證 | 「當成沒人保證」（報不成立，要作者補一條「系統保證會執行」，沒寫就擋 merge） |

流程加資料那一題，實際做下來和選項寫的代價有兩點不同：底層引擎不用改（§7）；小的大小走得完，看到的會是「幾筆以內全部成立」，不是「沒查完」（§6）。

**推得的**，owner 沒有直接回答：

- 不改 `bedrock/lifecycle`，另外做 `bedrock/transitions`。
- 性質用 `steps` 時，起點走不到的反例不擋：和「都改成走得到才擋」同一個理由。
- 4a 之後 guard 抽象併進來：不然同一份 Lifecycle 會有兩套對值的假設，一套說不變、一套說會變。

## 14. 要修訂的決定和章節

| 決定 | 改什麼 |
| --- | --- |
| D263 | 「不做 data-aware 的 model checking」改成做；固定的假設說明只附在不含資料的分析，狀態模型的結果列實際用到的假設 |
| D282 | 兩份 Lifecycle 一起在狀態模型裡時，用真的走得到的組合；沒有放進同一個模型的照舊用直積 |
| D313 | 名詞加 `initial`、`outside` |
| D396 | guard 抽象不再是另外一層，4c 併進狀態模型；在那之前照舊 |
| D405 | (1)、(2) 的分級照舊，改由狀態模型判斷；(3) 「值在整條路徑上不變」只對 `fixed` 的名詞成立；(4) 改用新的預算；(5) 改寫成「Lifecycle 的格式不含資料，檢查時由工具把資料接上」 |
| D415 | guard 的兩個上限設定併進狀態模型的預算；「不看時間」照舊 |
| D416 | 次數預設寫成名詞，具名事件和計數器 member 照舊能用 |
| D418 | 固定說明的文字不動，只附在不含資料的分析 |
| D419 | 「會看資料的 model checking 照舊不做」改成做；專用的計數器語法不需要了 |
| D464 (2) | invariant 的反例走得到才是已知矛盾，走不到是未完成 |
| D489 (1) | 錨點加 `mustRun` |
| D495 (1) | 比對的前提不變，反例多看走不走得到 |

**補充**：D232（原則不變，檢查時把順序和條件接起來）、D310（引擎不改的理由）、D344（狀態圖分析放 `bedrock/transitions`）、D421（走狀態的預算）、D472、D491、D493。

**章節**：RFC 11 §2、§6、§7.4（跨模型檢查、guard 抽象，和「時間仍用事件表示，不做 timed automata」那一條）、§7.5；18 §2.1；19 §4；21 §4；`skills/specdesk-semantic-spec/authoring.md` 的 §3、§7。

## 15. 量測條件和限制

- **環境**：2026-12-22，Node 24.18.0，4 核的開發機，同時有別的工作（load average 4–15）。用 CPU 時間，看級數就好。
- prototype 把運算式編譯成 JavaScript 再走，Lifecycle 的部分呼叫 `packages/bedrock` 的 `transition()`。每個主張上限 60 秒 CPU 或 300,000 個狀態。機器忙的時候，同一項兩次量的 CPU 時間最多差到將近兩倍，狀態數每次相同。對照了這些：
  - 編譯版和原本的求值器：隨機做 20,910 次操作，17 種結果和操作後的值全部相同。
  - 「最後一定會」的演算法：20,000 張隨機小圖，和逐一列舉每一種繞圈的方法全部相同。
  - 四種化簡各自關掉：79 次結論相同，1 次走不完，沒有不同的。
  - `fixed` 的名詞和 guard 抽象的做法（每一組值用 `allowTransition` 重跑引擎）：600 份隨機的模型，1,800 個結論全部相同。沒有直接對照產品的 `guard-abstraction.ts`。
  - 時間的格數切細一倍，三個大小的結論不變。沒有證明對所有規格都夠細，所以有時間的主張最高只到限定大小。
- **沒有試過的**：`choices` 挑一份清單、`walk` 和日曆放進走狀態；多份清單互相用 `ref`；`mustRun` 用在環境事件；逐一檢查操作和走狀態合併成一句證據（兩邊分開量的）。

## 16. 附錄

### 16.1 完整的例子

四個都寫成 JSON 跑過：主張成立，改錯一處抓得到。

| 規則 | 內容 | 說明在 | 組 | 寫錯哪裡會被抓到 |
| --- | --- | --- | --- | --- |
| 例子：退款 | 出貨失敗之後，最後一定會退款 | §2 | 4b | 沒有寫「次數用完要轉人工」 |
| 排程 94 | 雇主可以拒絕某個時間，但不能讓員工一直休不到 | 下面 | 4b | 沒有限制最多拒絕幾次 |
| 協作 54 | 開了「撤銷過期核准」時，PR 的差異一變，原本的核准就作廢 | 下面 | 4a | 推新的 commit 時沒有清掉核准 |
| 協作 75 | 同步時不直接寫目的檔，先寫暫存檔再換上去 | 下面 | 4a | 換上去之前沒有看是不是收完了 |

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
    "changes": [], "source": "environment", "events": [{ "lifecycleId": "payment", "event": "shipFail" }] }, { "key": "shipped", "kind": "success", "changes": [],
    "events": [{ "lifecycleId": "payment", "event": "ship", "whenUnavailable": "notShippable" }] }] } }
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

### 16.2 檢查過的錯

16 個檢查都通過：§3 的四個退款錯誤、候補三個、訂單兩個，token 會過期、期限兩個、值會不會變兩個、環境事件一個，和兩個新名字。後面幾個來自我自己寫 prototype 時犯的錯，產品也容易犯：

| 錯 | 後果 |
| --- | --- |
| 時間走到到期點就停 | 沒有人保證，也報「到期 30 分鐘內一定釋放」成立 |
| 一個操作有兩個名字參數時，只試兩個都是同一個新名字 | 走得到的說成走不到 |
| 等了多久沒有放進狀態 | 把還能等 5 分鐘和還能等 15 分鐘當成同一個狀態 |
| 沒有操作觸發的事件沒有放進來 | Lifecycle 留著「轉人工」的事件，操作卻刪掉了，沒有人發現 |

### 16.3 這份做了才寫得出來的規則

| 編號 | 規則 | 怎麼寫 |
| --- | --- | --- |
| 排程 94 | 不能讓員工一直休不到 | `eventually`，寫了完整的 JSON（§16.1） |
| 協作 75 | 先寫暫存檔再換上去 | 兩個操作加 `invariant`，寫了完整的 JSON |
| 自家 202 | 寫到一半當機，復原之後不會留下一半 | 和協作 75 同一種寫法，多一個「復原」操作；沒有另外寫 JSON |
| 協作 109 | 超過 3 個月的通知取消 Saved 後，一天內消失 | 3 個月用日曆（第 8 組），「一天內」用清理操作的 `mustRun` 加 `within`；沒有另外寫 JSON |
