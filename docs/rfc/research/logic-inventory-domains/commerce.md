# 電商領域（`commerce`）：購物車、折扣、訂單、付款、退款、爭議款

- 日期：2026-12-22。來源都是當天抓取的公開官方文件。
- 分類和代碼照 `inventory/brief.md` 和 `domains/brief.md`。

## 結果

102 條 Rule，其中 99 條是邏輯：

| 分類 | 條數 |
| --- | --- |
| A 現有格式寫得出來 | 68 |
| P 只有一部分寫得出來 | 16 |
| B 是邏輯，主要部分寫不出來 | 15 |
| C 屬於還沒實作的 UI、i18n 模組 | 1 |
| D 不是邏輯（範圍說明） | 2 |

- 邏輯 Rule 裡現有格式寫得出來的是 68／99（69%）。
- 每一條都要先建名詞和操作（訂單、明細、付款、退款等），所以 `needs-nouns` 不逐條標。
- 「寫得出來」最低只保證例子求值，不代表證得出來。

## 缺口

一條可以有好幾個缺口。「只差這一項」是補了它就整條寫得出來。

| 代碼 | 條數 | 只差這一項 | 編號 |
| --- | --- | --- | --- |
| `list-edit` | 7 | 3 | 2、3、6、48、54、93、95 |
| `nested-quant` | 5 | 4 | 12、17、25、50、52 |
| `order` | 4 | 1 | 6、7、23、39 |
| `flow-data` | 4 | 0 | 48、95、96、98 |
| `calendar` | 3 | 3 | 33、35、86 |
| `side-effect` | 3 | 1 | 79、97、98 |
| `null` | 2 | 2 | 9、11 |
| `fold` | 2 | 0 | 23、39 |
| `emit` | 2 | 1 | 50、78 |
| `nested-list` | 1 | 0 | 2 |
| `open-set` | 1 | 1 | 19 |
| `select-best` | 1 | 1 | 20 |
| `case` | 1 | 1 | 26 |
| `text-op` | 1 | 1 | 40 |
| `history` | 1 | 0 | 91 |
| `lookup` | 1 | 0 | 91 |
| `concurrency` | 1 | 1 | 94 |
| `independence` | 1 | 0 | 96 |
| `failure` | 1 | 0 | 97 |

這一批另外加的代碼：

- `fold`：依清單順序逐筆計算，每一筆用上一筆的結果。知道順序還不夠，所以和 `order` 分開。
- `select-best`：從候選裡挑出最好的一個或一組，並拿它的值往下算。

`lookup` 沿用平台規格那次盤點第一批的定義：從清單取出一筆的值。

### 補了之後的推估

照下面的順序累加：

| 累加 | 寫得出來 | 比例 |
| --- | --- | --- |
| 現在 | 68 | 69% |
| ＋清單操作（`list-edit`、`nested-list`） | 72 | 73% |
| ＋關聯查詢（`nested-quant`、`lookup`、`open-set`、`select-best`） | 78 | 79% |
| ＋順序和逐筆累算（`order`、`fold`） | 82 | 83% |
| ＋沒寫和空的（`null`） | 84 | 85% |
| ＋日曆（`calendar`） | 87 | 88% |
| ＋文字（`case`、`text-op`） | 89 | 90% |
| ＋多步、並行和外部動作（`flow-data`、`independence`、`history`、`concurrency`、`failure`、`side-effect`） | 97 | 98% |
| ＋輸出內容（`emit`） | 99 | 100% |

### A 用到的格式

operation 39、lifecycle 19、formula 18、predicate 14、time 13、table 12、ref 6、set 2（可複選）。

## 觀察

- 清單新增、移除有 7 條，是這個領域最常見的缺口。平台自己的規格 784 條裡只有 3 條。
- `nested-quant` 多半是「每種商品加上另一份清單裡同一種商品的合計」，例如回補庫存；也有「兩兩都允許」，例如折扣合併。
- 月份和當地日期真的會遇到：第 33、35、86 條。UTC 的「第 28 個日曆日午夜」（第 60 條）則寫得出來，用 instant 除以 `P1D` 捨去即可。
- 逾時常常會改資料，例如授權到期釋放款項、退款 45 天後失敗。`effect` 只能錨在操作上，環境事件不能改名詞，所以要改寫成「系統發動的操作」。這裡把可以這樣改寫的都算 A；不接受這種寫法時，A 會變少。
- 決策表的輸出不收 duration，授權期限表（第 58 條）要改輸出小時數，再用公式換算。

## 5 條代表例子

### 1. 購物車明細的新增和移除（`list-edit`，第 2、3 條）

- **想檢查什麼**：價格或屬性不同時明細多一筆，其他明細不變；數量設成 0 時那一筆消失，筆數少 1。
- **抓得到的錯**：把不同刻字的兩件商品併成一筆；移除後留下數量 0 的明細，讓「購物車是空的」判斷錯誤。
- **現在硬寫**：用 `map` 把數量改成 0，再加一個「有效」的 boolean 欄位，所有加總都要記得篩掉。新增只能先放好空的明細再改成有效，或只檢查筆數加 1，檢查不到新那一筆的內容。

### 2. 每種商品各自回補庫存（`nested-quant`，第 12、52 條）

- **想檢查什麼**：結帳到期或付款失敗後，每種商品的庫存增加量等於這張單裡同一種商品的數量合計。
- **抓得到的錯**：同一種商品分成兩筆明細時只回補第一筆；把整張單的總數量加到每一種商品。
- **現在硬寫**：`forall(庫存, …)` 裡放 `sum(明細, …)` 會被拒絕（`NESTED_SUM`，已實際確認）。只能改成單一商品的純量 Rule，或限定一種商品最多一筆明細，兩種寫法都抓不到第一個錯。

### 3. 折扣依先後疊加（`order`、`fold`，第 23、39 條）

- **想檢查什麼**：先打八折再減 5 元，和先減 5 元再打八折，要算出不同的正確金額；順序由清單決定。
- **抓得到的錯**：程式一律先減定額再打折。100 元的商品應該是 75 元，卻收 76 元。
- **現在硬寫**：為第一張、第二張折價券各寫一組名詞和 `if` 公式，張數寫死。文件允許 20 張，等於要寫 20 層；例子也看不出順序是從清單來的。

### 4. 折價券持續 4 個月（`calendar`，第 33 條）

- **想檢查什麼**：從第一次使用起 4 個月內的每一張帳單都有折扣，期滿後的帳單沒有。
- **抓得到的錯**：把 4 個月當成 120 天。7 月 1 日開始的優惠應該到 11 月 1 日，卻在 10 月 29 日就結束，10 月 30 日的帳單少了折扣。
- **現在硬寫**：把「優惠結束時間」當成外面給的 instant，只檢查帳單時間有沒有早於它。最容易錯的「加 4 個月」完全沒有檢查到。

### 5. 重複送達和重試只生效一次（`history`、`lookup`、`flow-data`、`list-edit`，第 91、95 條）

- **想檢查什麼**：同一個請求送兩次，資料只改一次，而且第二次拿到第一次的回應；同一個事件送兩次，最後的資料和送一次相同。
- **抓得到的錯**：第一次其實成功但連線斷掉，重試時又建立一筆退款；忘了記下事件 ID，重複出貨。
- **現在硬寫**：加一個「這個鍵處理過」的 boolean 輸入，處理過就走「略過」的結果。這只檢查了略過的分支。沒有任何規則保證第一次執行後它真的變成 true，也比不了兩次回應是否相同。

## 規則表

引用是原文的連續短句，已用腳本對過抓下來的頁面（只去掉連結、粗體和彎引號的差異）。

| 編號 | 主題 | 面向 | Rule | 來源 | 原文短句 | 分類 | 代碼 | 理由 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 購物車 | 清單 | 加入的商品和車上某一筆的商品、價格、屬性、方案都相同時，那一筆的數量變成合併後的數量 | [H4](https://shopify.dev/docs/api/ajax/reference/cart) | If an item is already in the cart, then quantity is equal to the new quantity | A | operation,ref | 明細帶一個代表「商品、價格、屬性、方案」的識別文字時，`exists` 找得到、`map` 改得了數量；識別文字怎麼組成不檢查 |
| 2 | 購物車 | 清單 | 同一個商品的價格、屬性或方案不同時，拆成另外一筆明細 | [H4](https://shopify.dev/docs/api/ajax/reference/cart) | they'll be split into their own line items | B | list-edit,nested-list | 效果是新增一筆；每筆的屬性又是一組鍵和值 |
| 3 | 購物車 | 清單 | 把明細的數量設成 0，就把那一筆從購物車移除 | [H4](https://shopify.dev/docs/api/ajax/reference/cart) | You can remove items from the cart by setting the quantity to 0 | B | list-edit | `map` 只能把數量改成 0，不能讓那一筆消失 |
| 4 | 購物車 | 計算 | 要加的數量超過庫存時，改成加入最大可用數量 | [H4](https://shopify.dev/docs/api/ajax/reference/cart) | the cart will instead add the maximum available quantity | A | formula | `min(要加的數量, 可用數量)` |
| 5 | 購物車 | 例外 | 商品沒有賣完、但庫存已經全部在車上時，再加入就回報錯誤 | [H4](https://shopify.dev/docs/api/ajax/reference/cart) | not sold out, but all of its stock is in the cart | A | operation,predicate | 比較庫存和車上數量，不成立就是失敗結果 |
| 6 | 購物車 | 清單 | 用 `update.js` 給的商品不在車上時新增一筆；對到好幾筆時只改第一筆 | [H4](https://shopify.dev/docs/api/ajax/reference/cart) | the first matching line item is updated | B | list-edit,order | 新增一筆和「第一筆」都寫不出來 |
| 7 | 購物車 | 清單 | 用陣列更新數量時，陣列長度要等於明細筆數，第 n 個數字給第 n 筆 | [H4](https://shopify.dev/docs/api/ajax/reference/cart) | Each number in the array sets the quantity for the corresponding line item | P | order | 長度相等可以用兩個 `count` 比；依位置配對寫不出來 |
| 8 | 購物車 | 條件 | 一次請求最多加入 250 筆明細 | [H5](https://shopify.dev/docs/api/storefront/latest/mutations/cartLinesAdd) | You can add up to 250 lines in a single request | A | operation,formula | `count` 和上限比較 |
| 9 | 購物車 | 例外 | 加入明細時沒有給數量，就當成 1 | [H5](https://shopify.dev/docs/api/storefront/latest/mutations/cartLinesAdd) | Quantity defaults to 1 if not provided | P | null | 取值寫得出來；「沒給」要另外造一個 boolean 名詞代替 |
| 10 | 購物車 | 時間 | 結帳階段的到期時間要在建立後 30 分鐘到 24 小時之間 | [S13](https://docs.stripe.com/payments/checkout/managing-limited-inventory?ui=full-page) | The value must be between 30 minutes and 24 hours after the current time | A | operation,time | instant 加 duration 的上下界 |
| 11 | 購物車 | 例外 | 沒有指定到期時間時，預設是建立後 24 小時 | [S13](https://docs.stripe.com/payments/checkout/managing-limited-inventory?ui=full-page) | the default value is 24 hours after the current time | P | null | 時間計算寫得出來；「沒有指定」沒有值可以表示 |
| 12 | 購物車 | 多步驟 | 結帳階段到期後，把它保留的每一種商品加回庫存 | [S13](https://docs.stripe.com/payments/checkout/managing-limited-inventory?ui=full-page) | return to inventory any items reserved in the expired session | P | nested-quant | 到期是狀態轉移；每種庫存要加上「這種商品的保留量加總」，是逐筆裡再 `sum` |
| 13 | 折扣 | 計算 | 折扣依序套用：先商品折扣，再訂單折扣，最後運費折扣；訂單折扣用商品折扣之後的小計算 | [H1](https://help.shopify.com/en/manual/discounts/discount-combinations) | Order discounts apply to the revised subtotal after product discounts | A | formula | 三個公式依序引用，每類的金額先加總 |
| 14 | 折扣 | 計算 | 同一張訂單有好幾個百分比訂單折扣時，每個百分比都用原本的小計算（10% 加 20% 是 30%） | [H1](https://help.shopify.com/en/manual/discounts/discount-combinations) | both percentages are calculated on the original subtotal | A | formula | 百分比加總後乘小計；文件的例子 100 變 70 已實際求值 |
| 15 | 折扣 | 條件 | 一張訂單最多用 5 個商品或訂單折扣碼，加上 1 個運費折扣碼 | [H1](https://help.shopify.com/en/manual/discounts/discount-combinations) | a maximum of 5 product or order discount codes | A | operation,predicate | 兩個帶 `where` 的 `count` |
| 16 | 折扣 | 條件 | 商店最多有 25 個啟用中的自動折扣 | [H1](https://help.shopify.com/en/manual/discounts/discount-combinations) | maximum of 25 active automatic discounts | A | operation,predicate | 啟用時比較筆數 |
| 17 | 折扣 | 條件 | 好幾個折扣要一起套用，每一個的設定都要允許和其他幾個合併 | [H1](https://help.shopify.com/en/manual/discounts/discount-combinations) | only when the setting on each discount allows the combination | P | nested-quant | 兩個折扣之間用 `subset` 寫得出來；整張清單要兩兩比對 |
| 18 | 折扣 | 條件 | 一個折扣包含好幾種類別時，對方要允許其中全部的類別才能合併 | [H1](https://help.shopify.com/en/manual/discounts/discount-combinations) | allow combinations with all of the included classes | A | set,predicate | 類別是 enum，用 `subset`；文件的例子已實際求值 |
| 19 | 折扣 | 條件 | Shopify Plus 商店的兩個商品折扣要疊在同一筆明細，雙方的標籤設定要互相指到對方 | [H1](https://help.shopify.com/en/manual/discounts/discount-combinations) | their tag setup must be reciprocal | B | open-set | 標籤是商家自己取的字串，不是 enum，放不進 `set` |
| 20 | 折扣 | 計算 | 套用了好幾個不能合併的折扣時，選對顧客最有利的那一個或那一組 | [H1](https://help.shopify.com/en/manual/discounts/discount-combinations) | the best discount for the customer's cart is always applied | P | select-best | 單選可以用 `forall` 檢查「沒有更省的」，但算不出選了哪一個；從各種可行的組合裡選則寫不出來 |
| 21 | 折扣 | 條件 | 人工加的自訂折扣一定套用，不看其他折扣的合併設定 | [H1](https://help.shopify.com/en/manual/discounts/discount-combinations) | always apply, regardless of any combination settings | A | predicate | 要不要套用等於「自訂，或允許合併」 |
| 22 | 折扣 | 條件 | 買 X 送 Y 的商品能不能再疊其他商品折扣，看商店方案和它是「要買的」還是「送的」 | [H1](https://help.shopify.com/en/manual/discounts/discount-combinations) | The customer-gets product in a Buy X get Y discount is eligible | A | table | 方案和角色的有限組合 |
| 23 | 折扣 | 計算 | 折扣有先後：先打八折再減 5 元，和先減 5 元再打八折，結果不同 | [S10](https://docs.stripe.com/billing/subscriptions/coupons) | The order of the discounts is important | B | order,fold | 要照清單順序逐筆用上一步的結果往下算 |
| 24 | 折扣 | 條件 | 一個訂閱、訂閱項目或帳單最多套用 20 個折扣，折價券和促銷代碼合併計算 | [S10](https://docs.stripe.com/billing/subscriptions/coupons) | You can apply up to 20 discounts | A | operation,predicate | `count` 和上限比較 |
| 25 | 折扣 | 條件 | 同一次提交的折扣不能重複；折價券和由它產生的促銷代碼不能一起給 | [S10](https://docs.stripe.com/billing/subscriptions/coupons) | Each entry in discounts has to be unique | B | nested-quant | 同一份輸入裡兩兩比對；宣告 `identity` 會讓違反的例子根本造不出來 |
| 26 | 折扣 | 條件 | 任何人都能用的啟用中代碼不能重複，而且不分大小寫 | [S10](https://docs.stripe.com/billing/subscriptions/coupons) | is case-insensitive and unique across active promotion codes | P | case | 用 `exists` 找重複寫得出來；`text` 比較分大小寫 |
| 27 | 折扣 | 時間 | 促銷代碼的到期時間不能晚於它的折價券 | [S10](https://docs.stripe.com/billing/subscriptions/coupons) | expiration date can’t be later than the coupon’s | A | operation,time | 兩個 instant 比較 |
| 28 | 折扣 | 計算 | 直接套用折價券和兌換促銷代碼，都算進折價券的同一個使用次數上限 | [S10](https://docs.stripe.com/billing/subscriptions/coupons) | Both actions count toward the same max_redemptions limit | A | operation,formula | 兩個操作的 `effect` 都把同一個次數加 1 |
| 29 | 折扣 | 時間 | 永久折價券過了到期日，新顧客不能再用，已經套用的顧客繼續有折扣 | [S10](https://docs.stripe.com/billing/subscriptions/coupons) | New customers can’t apply the coupon after the expiration date | A | operation,time | 條件只放在「套用」；到期不改已套用的折扣 |
| 30 | 折扣 | 多步驟 | 刪除折價券之後不能再套用，已經有折扣的訂閱和帳單不變 | [S10](https://docs.stripe.com/billing/subscriptions/coupons) | it doesn’t remove the discount from any subscription | A | operation,lifecycle | 刪除的 `changes` 不列已套用的折扣 |
| 31 | 折扣 | 條件 | 首次購買限定的代碼，只要顧客曾經開始過付款就不能用，付款沒完成也算 | [S10](https://docs.stripe.com/billing/subscriptions/coupons) | Initiated a PaymentIntent, even if the payment never completed | A | operation,ref | 付款紀錄是清單，用 `exists` 找這位顧客的紀錄 |
| 32 | 折扣 | 狀態 | 促銷代碼用完次數、到期或折價券失效後永久停用，不能重新啟用 | [S10](https://docs.stripe.com/billing/subscriptions/coupons) | These promotion codes can’t be reactivated | A | lifecycle | 停用成為終止狀態 |
| 33 | 折扣 | 時間 | 「重複 4 個月」的折價券，套用在從第一次使用起 4 個月內的所有帳單 | [S10](https://docs.stripe.com/billing/subscriptions/coupons) | applies to all invoices in the 4-month period | B | calendar | 加 4 個月沒有寫法，duration 不收月 |
| 34 | 折扣 | 例外 | 升級方案時付款失敗，價格沒有變更，但一起送出的促銷代碼仍然套用 | [S10](https://docs.stripe.com/billing/subscriptions/coupons) | the promotion code included with the price upgrade succeeds | A | operation | 失敗的結果也可以有 `effect`，只列促銷代碼 |
| 35 | 折扣 | 時間 | 折價券在設定的到期日當天就不能用 | [W2](https://woocommerce.com/document/coupon-management/) | Coupons expire/cannot be used on the date that is set | P | calendar | 比較寫得出來；日期從商店時區的哪一刻開始寫不出來 |
| 36 | 折扣 | 計算 | 百分比、整車定額、單品定額三種折價券各自的折扣金額 | [W2](https://woocommerce.com/document/coupon-management/) | A fixed total discount for the entire cart | A | table,formula | 類型選公式，三個例子都有金額 |
| 37 | 折扣 | 條件 | 購物車小計要在折價券的最低和最高消費之間，而且最低不能大於最高 | [W2](https://woocommerce.com/document/coupon-management/) | the minimum must be less than or equal to the maximum | A | operation,predicate | 兩個比較 |
| 38 | 折扣 | 計算 | 折價券可以限制最多幾件符合資格的商品打折，不限制整車定額折扣 | [W2](https://woocommerce.com/document/coupon-management/) | maximum number of qualifying items that can receive | A | predicate | 打折件數加總和上限比較；文件沒寫挑哪幾件，所以不算缺口 |
| 39 | 折扣 | 計算 | 啟用逐張計算時，優先順序和件數上限都相同的折價券，照顧客輸入的順序套用 | [W2](https://woocommerce.com/document/coupon-management/) | uses the order customers entered their coupons to break a tie | B | order,fold | 先排序、再逐張累算 |
| 40 | 折扣 | 條件 | 折價券可以限定付款人的 email，用星號當萬用字元 | [W2](https://woocommerce.com/document/coupon-management/) | matches entries literally, except for the asterisk | P | text-op | 完全相同用 `exists` 寫得出來；萬用字元比對寫不出來 |
| 41 | 折扣 | 計算 | 折價券不影響運費；商品全額折抵時，10 元運費照收 | [W2](https://woocommerce.com/document/coupon-management/) | they will still need to pay the $10 shipping fee | A | formula | 總額等於折扣後商品金額加運費 |
| 42 | 訂單 | 條件 | 訂單沒有取消過、沒有待處理的授權、沒有進行中的退貨、沒有不能取消的出貨，才能取消 | [H2](https://shopify.dev/docs/api/admin-graphql/latest/mutations/orderCancel) | The order has no active returns in progress | A | operation,ref,lifecycle | 每一項是一個狀態或 `exists` |
| 43 | 訂單 | 權限 | 呼叫端要有寫入訂單的權限範圍之一，才能取消訂單 | [H2](https://shopify.dev/docs/api/admin-graphql/latest/mutations/orderCancel) | Requires write_orders access scope | A | operation,set | 權限範圍是 enum 的集合 |
| 44 | 訂單 | 狀態 | 取消訂單不能復原 | [H2](https://shopify.dev/docs/api/admin-graphql/latest/mutations/orderCancel) | Order cancellation is irreversible | A | lifecycle | 取消是終止狀態 |
| 45 | 訂單 | 例外 | 出貨地點已停用時：已付款又要回補庫存就取消失敗；未付款就取消成功但不回補 | [H2](https://shopify.dev/docs/api/admin-graphql/latest/mutations/orderCancel) | Cancellation will fail with an error if restocking is enabled | A | operation,table | 付款狀態和回補選項的有限組合 |
| 46 | 訂單 | 多步驟 | 取消訂單時，只授權、沒請款的款項自動釋放，就算選擇不退其他款項 | [H2](https://shopify.dev/docs/api/admin-graphql/latest/mutations/orderCancel) | that hold will be automatically released when the order is cancelled | A | operation | `effect` 用 `map` 把授權中的付款改成釋放 |
| 47 | 訂單 | 條件 | 訂單只能修改還沒出貨的明細 | [H3](https://shopify.dev/docs/apps/build/orders-fulfillment/order-management-apps/edit-orders) | You can edit only unfulfilled line items | A | operation,predicate | 目標明細的已出貨數量 |
| 48 | 訂單 | 多步驟 | 修改先累積在草稿，提交時才一次套用到訂單 | [H3](https://shopify.dev/docs/apps/build/orders-fulfillment/order-management-apps/edit-orders) | commits the changes tracked by the CalculatedOrder object to the order | B | list-edit,flow-data | 提交後的訂單明細等於草稿累積的結果：要整份換掉清單，也要看前面好幾步 |
| 49 | 訂單 | 例外 | 任何商品已出貨、出貨正在處理，或這次修改已經有其他變更時，不能改收件地址 | [H3](https://shopify.dev/docs/apps/build/orders-fulfillment/order-management-apps/edit-orders) | Any item on the order is fulfilled or partially fulfilled | A | operation,ref | 三個條件都用 `exists` 或 boolean |
| 50 | 訂單 | 清單 | 修改完成的通知只列出每筆明細增加和減少的數量，不列訂單的新內容 | [H3](https://shopify.dev/docs/apps/build/orders-fulfillment/order-management-apps/edit-orders) | The payload reports what the edit changed, not the order's new state | B | emit,nested-quant | 輸出是兩份清單的差，要逐筆對到另一份清單 |
| 51 | 訂單 | 狀態 | 訂單裡每件商品都是虛擬而且可下載時，付款後直接完成，不經過處理中 | [W1](https://woocommerce.com/document/managing-orders/order-statuses/) | This can happen when every product is both virtual and downloadable | A | operation,ref,table | `forall` 決定付款後走哪一個結果 |
| 52 | 訂單 | 例外 | 付款失敗時，之前扣過庫存的訂單要把庫存加回去 | [W1](https://woocommerce.com/document/managing-orders/order-statuses/) | If stock was previously reduced for the order | P | nested-quant | 「扣過」可以存成 boolean；每種商品加回各自的數量，是逐筆裡再 `sum` |
| 53 | 訂單 | 時間 | 待付款訂單超過保留庫存的時間上限時自動取消 | [W1](https://woocommerce.com/document/managing-orders/order-statuses/) | automatically cancels eligible Pending payment orders | A | time,lifecycle | 到期是環境事件，條件是 instant 比較 |
| 54 | 訂單 | 清單 | 每天自動刪除不再使用的草稿訂單 | [W1](https://woocommerce.com/document/managing-orders/order-statuses/) | automatically deletes all draft orders that are no longer active | B | list-edit | 從清單移除符合條件的每一筆 |
| 55 | 付款 | 條件 | 付款在哪些狀態可以取消；處理中只有特定付款方式可以取消 | [S1](https://docs.stripe.com/refunds) | A PaymentIntent can’t be canceled after it has succeeded | A | operation,table,lifecycle | 狀態和付款方式的有限組合 |
| 56 | 付款 | 狀態 | 付款取消後，對它做的任何操作都失敗 | [S1](https://docs.stripe.com/refunds) | fails with an error | A | lifecycle,operation | 終止狀態加 `whenUnavailable` |
| 57 | 付款 | 狀態 | 付款嘗試失敗時，回到「需要付款方式」，可以再試 | [S7](https://docs.stripe.com/payments/paymentintents/lifecycle) | status returns to requires_payment_method so that the payment can be retried | A | lifecycle | 一條轉移 |
| 58 | 付款 | 時間 | 授權有效多久，看卡別和是商家還是顧客發起（Visa 商家發起是 4 天 18 小時） | [S8](https://docs.stripe.com/payments/place-a-hold-on-a-payment-method) | The exact authorization window is 4 days and 18 hours | A | table,time | 表的輸出不收 duration，改輸出小時數再乘 `PT1H`；邊界已實際求值 |
| 59 | 付款 | 時間 | 授權到期前沒有請款，款項釋放，付款變成已取消 | [S8](https://docs.stripe.com/payments/place-a-hold-on-a-payment-method) | the funds are released and the payment status changes to canceled | A | time,lifecycle | 到期事件加 instant 條件 |
| 60 | 付款 | 時間 | Klarna 要在請求後第 28 個日曆日的 UTC 午夜之前請款 | [S8](https://docs.stripe.com/payments/place-a-hold-on-a-payment-method) | by midnight of the 28th calendar day after the charge request | A | time,formula | 用 instant 除以 `P1D` 捨去算出 UTC 午夜；文件的例子已實際求值。換成當地時區就寫不出來 |
| 61 | 付款 | 多步驟 | 部分請款之後，剩下的授權自動釋放，不能再請第二次 | [S8](https://docs.stripe.com/payments/place-a-hold-on-a-payment-method) | A partial capture automatically releases the remaining amount | A | operation,lifecycle | `effect` 把可請款金額歸零，並進到終止狀態 |
| 62 | 付款 | 條件 | 支援多次請款時，最多 50 次非最後請款，再加 1 次最後請款 | [S9](https://docs.stripe.com/payments/multicapture?platform=web&ui=elements) | Stripe allows up to 50 non-final captures | A | operation,formula | 次數名詞和上限 |
| 63 | 付款 | 時間 | 授權期限比設定的延後時間短時，改在授權到期前請款 | [S8](https://docs.stripe.com/payments/place-a-hold-on-a-payment-method) | we capture the PaymentIntent before expiration, ignoring the delay period | A | formula,time | `min` 兩個 instant |
| 64 | 付款 | 計算 | 金額用幣別的最小單位傳：10 美元傳 1000，10 日圓傳 10 | [S12](https://docs.stripe.com/currencies) | All API requests expect amount values in the currency’s minor unit | A | table,formula | 幣別對倍數是一張表；金額要用不帶幣別的數值 |
| 65 | 付款 | 計算 | 烏干達先令的帳單金額捨入到能被 100 整除，差額記在顧客餘額 | [S12](https://docs.stripe.com/currencies) | We credit or debit any difference from rounding to the customer balance | A | formula,operation | 除以 100 取整再乘回；差額是另一個公式 |
| 66 | 付款 | 條件 | 每種結算幣別有最低收款金額，訂閱可以是 0 元 | [S12](https://docs.stripe.com/currencies) | any non-zero amount is still subject to the applicable minimum | A | table,predicate | 幣別對下限，加上等於 0 的例外 |
| 67 | 退款 | 條件 | 同一筆付款可以退好幾次，合計不能超過原本的金額 | [S1](https://docs.stripe.com/refunds) | you can’t refund a total greater than the original charge amount | A | operation,formula | 條件加退款後的 `invariant` |
| 68 | 退款 | 條件 | 爭議款也會用掉可退的餘額：退款加爭議款不能超過請款金額 | [A1](https://docs.adyen.com/online-payments/refund) | requested refund amount is more than the balance on the payment | A | operation,table | 餘額是公式，五種拒絕原因是有限組合 |
| 69 | 退款 | 條件 | 退款幣別要和授權時相同 | [A1](https://docs.adyen.com/online-payments/refund) | The currency must match the currency used in the authorization | A | operation,predicate | 兩個 enum 比較 |
| 70 | 退款 | 權限 | 沒有參照原付款的退款，要先取得核准才能做 | [A1](https://docs.adyen.com/online-payments/refund) | To get approval to make unreferenced refunds | A | operation,predicate | 核准是 boolean 參數 |
| 71 | 退款 | 時間 | 餘額不足的退款先等待，建立 45 天後仍然不足就失敗 | [S1](https://docs.stripe.com/refunds) | If your balance is still insufficient 45 days after you create the refund | A | time,lifecycle | 逾時事件的條件是時間和餘額 |
| 72 | 退款 | 時間 | 卡片退款只能在建立後 30 分鐘內取消 | [S1](https://docs.stripe.com/refunds) | within 30 minutes of creation, but not after that window | A | operation,time | instant 比較 |
| 73 | 退款 | 狀態 | 需要顧客提供帳戶的退款：提供後處理，銀行退回就再要求提供，逾期沒回就失敗 | [S1](https://docs.stripe.com/refunds) | the refund transitions back to requires_action | A | lifecycle | 文件本身就是一張轉移表 |
| 74 | 退款 | 條件 | 退款只能退回原本的付款方式 | [S1](https://docs.stripe.com/refunds) | Refunds can only be sent back to the original payment method | A | operation,predicate | 兩個識別值相等 |
| 75 | 退款 | 計算 | 全額退款時退全部的平台手續費；部分退款時按比例退 | [S14](https://docs.stripe.com/api/refunds/create) | refunded in an amount proportional to the amount of the charge refunded | A | formula | 比例公式；捨入方式文件沒寫 |
| 76 | 退款 | 狀態 | 退款送出成功之後，仍然可能被卡組織拒絕而失敗 | [A1](https://docs.adyen.com/online-payments/refund) | a refund can fail after you received a REFUND webhook with success: true | A | lifecycle | 送出成功不能是終止狀態 |
| 77 | 退款 | 狀態 | 退完全額，訂單才變成已退款；只退一部分時狀態不變 | [W3](https://woocommerce.com/document/woocommerce-refunds/) | If the full order value is not refunded | A | operation,lifecycle | 累計退款和訂單金額比較，分成兩個成功結果 |
| 78 | 退款 | 例外 | 通知信要寫明是部分退款還是全額退款 | [W3](https://woocommerce.com/document/woocommerce-refunds/) | the email sent to the shopper will refer to a | P | emit | 選哪一種寫得出來；信裡要出現的內容寫不出來 |
| 79 | 退款 | 條件 | 顧客存在、有 email、商家開了通知，三項都成立才寄退款通知信 | [S1](https://docs.stripe.com/refunds) | If all of the following conditions apply, Stripe sends an email | P | side-effect | 條件寫得出來；「寄出」只能是文字的 `effect` |
| 80 | 爭議款 | 多步驟 | 爭議成立時，從餘額扣掉爭議金額和手續費，期間不能另外退款 | [S2](https://docs.stripe.com/disputes/how-disputes-work) | While the dispute is open, you can’t issue a separate refund | A | operation,lifecycle | `effect` 改餘額；退款的條件讀爭議狀態。外部發起的爭議要寫成系統操作 |
| 81 | 爭議款 | 時間 | 期限內沒有回應就自動敗訴 | [S4](https://docs.stripe.com/disputes/responding) | If no response is sent by the deadline, you automatically lose the dispute | A | time,lifecycle | 逾時事件 |
| 82 | 爭議款 | 條件 | 證據只能送出一次，期限過後不能送 | [S3](https://docs.stripe.com/disputes/withdrawing) | You can submit evidence for a dispute just one time | A | operation,time,lifecycle | 送出後離開可送的狀態 |
| 83 | 爭議款 | 狀態 | 接受爭議後結案，不能反悔，也不能再送證據 | [S4](https://docs.stripe.com/disputes/responding) | You can’t undo this action or send evidence afterward | A | lifecycle | 終止狀態 |
| 84 | 爭議款 | 狀態 | 敗訴之後，少數情況仍會改判勝訴，金額退回餘額 | [S2](https://docs.stripe.com/disputes/how-disputes-work) | changes the outcome from lost to won | A | lifecycle,operation | 敗訴要留一條轉移，不能是終止狀態 |
| 85 | 爭議款 | 計算 | 反駁手續費勝訴時退還；收件手續費原則上不退；墨西哥和日本不收反駁手續費 | [S2](https://docs.stripe.com/disputes/how-disputes-work) | Stripe returns this fee if you win | A | table,formula | 結果和國家的有限組合 |
| 86 | 爭議款 | 計算 | Mastercard 的爭議率是本月爭議筆數除以上個月請款筆數 | [S5](https://docs.stripe.com/disputes/monitoring-programs) | the total number of captured payments from the preceding month | P | calendar | 除法和篩選寫得出來；「上個月」的起訖要由外面給 |
| 87 | 爭議款 | 條件 | 爭議筆數和爭議率都達到門檻才列入計畫 | [S5](https://docs.stripe.com/disputes/monitoring-programs) | meet or exceed the monthly thresholds for both | A | table,predicate | 兩個數值區間 |
| 88 | 爭議款 | 時間 | 連續 3 個月低於門檻才移出計畫 | [S5](https://docs.stripe.com/disputes/monitoring-programs) | drop below the program threshold for 3 consecutive months | A | operation,formula | 每月結算用 `effect` 累計或歸零連續月數 |
| 89 | 爭議款 | 計算 | 罰款看超標的月數，第 4 個月起超過 300 筆的部分每筆再加 5 美元 | [S5](https://docs.stripe.com/disputes/monitoring-programs) | an additional 5 USD per chargeback fee for each chargeback over 300 | A | table,formula | 月數查表再加公式；文件的例子 5,500 美元已實際求值 |
| 90 | 爭議款 | 計算 | 同一筆交易同時出現在詐欺和爭議兩份報告時，算兩次 | [S5](https://docs.stripe.com/disputes/monitoring-programs) | will be counted twice for the VAMP count | A | formula | 兩個 `count` 相加 |
| 91 | 重試和通知 | 例外 | 同一個冪等鍵重試時，回傳第一次存下的狀態碼和內容，500 錯誤也一樣 | [S6](https://docs.stripe.com/api/idempotent_requests) | Retries with the same key return the saved response | B | history,lookup | 要取出第一次的結果當這次的結果；`exists` 只能問有沒有 |
| 92 | 重試和通知 | 例外 | 同一個冪等鍵、參數不同時回報錯誤 | [S6](https://docs.stripe.com/api/idempotent_requests) | errors if they’re not the same to prevent accidental misuse | A | operation,ref | `exists` 找到鍵相同、參數摘要不同的紀錄 |
| 93 | 重試和通知 | 時間 | 冪等鍵至少保留 24 小時，移除之後同一個鍵當成新的請求 | [S6](https://docs.stripe.com/api/idempotent_requests) | If you reuse a key after Stripe removes it, Stripe treats the request as new | P | list-edit | 期限比較寫得出來；移除紀錄寫不出來 |
| 94 | 重試和通知 | 例外 | 請求和另一個正在執行的請求衝突時，不存結果，可以再試 | [S6](https://docs.stripe.com/api/idempotent_requests) | the request conflicts with another request that’s executing concurrently | B | concurrency | 兩個操作同時進行沒有寫法 |
| 95 | 重試和通知 | 多步驟 | 同一個事件重複送達時，只處理一次 | [S11](https://docs.stripe.com/webhooks) | then not processing already-logged events | P | list-edit,flow-data | 「處理過就略過」用 `exists` 寫得出來；記下事件 ID 和「送兩次等於送一次」寫不出來 |
| 96 | 重試和通知 | 多步驟 | 不保證依發生順序送達，所以處理結果不能依賴送達的順序 | [S11](https://docs.stripe.com/webhooks) | isn’t dependent on receiving events in a specific order | B | independence,flow-data | 要比較同一批事件不同順序的最後結果 |
| 97 | 重試和通知 | 例外 | 送達失敗時，用逐次拉長的間隔重試，最多 3 天 | [S11](https://docs.stripe.com/webhooks) | for up to three days with an exponential back off | P | failure,side-effect | 3 天的期限寫得出來；間隔遞增和重送寫不出來 |
| 98 | 重試和通知 | 多步驟 | 收到通知要先回傳成功，再做可能逾時的處理 | [S11](https://docs.stripe.com/webhooks) | before any complex logic that could cause a timeout | B | side-effect,flow-data | 操作內部先後的對外動作沒有寫法 |
| 99 | 重試和通知 | 時間 | 通知的時間戳和現在相差超過容許值（預設 5 分鐘）就拒絕 | [S11](https://docs.stripe.com/webhooks) | default tolerance of 5 minutes between the timestamp and the current time | A | operation,time | 兩個 instant 的差和 duration 比較 |
| 100 | 折扣 | 例外 | 折扣碼不能和現有折扣合併時，顯示指定的訊息 | [H1](https://help.shopify.com/en/manual/discounts/discount-combinations) | Discount couldn't be used with your existing discounts | C | i18n,ui | 什麼時候失敗由合併的 Rule 決定；這一條只剩文案 |
| 101 | 爭議款 | 時間 | 顧客通常在付款後 120 天內提出爭議 | [S2](https://docs.stripe.com/disputes/how-disputes-work) | Usually within 120 days of payment | D | 範圍說明 | 說明常見的時程，文件寫明各卡組織可以更久 |
| 102 | 爭議款 | 條件 | 爭議金額可能高於或低於原本的付款金額 | [S2](https://docs.stripe.com/disputes/how-disputes-work) | A disputed amount might be lower or higher | D | 範圍說明 | 沒有排除任何情況；只提醒不能假設兩者相等 |

各面向的條數：條件 27、計算 17、時間 17、例外 13、狀態 10、多步驟 9、清單 7、權限 2。

## 來源

| 代號 | 文件 | 引用的 Rule 數 |
| --- | --- | --- |
| S1 | [Stripe：退款和取消付款](https://docs.stripe.com/refunds) | 8 |
| S2 | [Stripe：爭議款的流程](https://docs.stripe.com/disputes/how-disputes-work) | 5 |
| S3 | [Stripe：撤回爭議款](https://docs.stripe.com/disputes/withdrawing) | 1 |
| S4 | [Stripe：回應爭議款](https://docs.stripe.com/disputes/responding) | 2 |
| S5 | [Stripe：監控計畫（Visa、Mastercard）](https://docs.stripe.com/disputes/monitoring-programs) | 5 |
| S6 | [Stripe：冪等請求](https://docs.stripe.com/api/idempotent_requests) | 4 |
| S7 | [Stripe：PaymentIntent 的狀態](https://docs.stripe.com/payments/paymentintents/lifecycle) | 1 |
| S8 | [Stripe：先授權、後請款](https://docs.stripe.com/payments/place-a-hold-on-a-payment-method) | 5 |
| S9 | [Stripe：多次請款](https://docs.stripe.com/payments/multicapture?platform=web&ui=elements) | 1 |
| S10 | [Stripe：折價券和促銷代碼](https://docs.stripe.com/billing/subscriptions/coupons) | 12 |
| S11 | [Stripe：webhook](https://docs.stripe.com/webhooks) | 5 |
| S12 | [Stripe：幣別和金額](https://docs.stripe.com/currencies) | 3 |
| S13 | [Stripe：限量商品的結帳期限](https://docs.stripe.com/payments/checkout/managing-limited-inventory?ui=full-page) | 3 |
| S14 | [Stripe API：建立退款](https://docs.stripe.com/api/refunds/create) | 1 |
| H1 | [Shopify：折扣合併](https://help.shopify.com/en/manual/discounts/discount-combinations) | 11 |
| H2 | [Shopify API：取消訂單](https://shopify.dev/docs/api/admin-graphql/latest/mutations/orderCancel) | 5 |
| H3 | [Shopify：修改既有訂單](https://shopify.dev/docs/apps/build/orders-fulfillment/order-management-apps/edit-orders) | 4 |
| H4 | [Shopify：Cart API](https://shopify.dev/docs/api/ajax/reference/cart) | 7 |
| H5 | [Shopify API：購物車加入明細](https://shopify.dev/docs/api/storefront/latest/mutations/cartLinesAdd) | 2 |
| W1 | [WooCommerce：訂單狀態](https://woocommerce.com/document/managing-orders/order-statuses/) | 4 |
| W2 | [WooCommerce：折價券](https://woocommerce.com/document/coupon-management/) | 7 |
| W3 | [WooCommerce：退款](https://woocommerce.com/document/woocommerce-refunds/) | 2 |
| A1 | [Adyen：退款](https://docs.adyen.com/online-payments/refund) | 4 |

## 限制

- **判讀**：由一個 agent 讀文件後分類，沒有獨立複核。
- **實際跑過的部分**：只用 repo 的 `bedrock/expression` 求值 8 個寫法，結果都符合預期：第 14、15、18、20、58、60、65、89 條（其中第 20 條只驗單選）。另外確認了巢狀量詞、文字集合會被拒絕，`text` 比較分大小寫。操作、決策表、Lifecycle 的部分沒有寫成節點來跑。
- **來源偏向 Stripe**：56 條來自 Stripe，其餘來自 Shopify、WooCommerce、Adyen。各家規則不同，這張表不是同一個系統的規格。
- **挑選方式影響比例**：我挑的是業務規則，沒有收 API 的欄位定義，所以沒有 `shape` 不代表這個領域不需要。比例也不能當成電商規則的統計。
- **沒抓到的頁面**：Shopify 說明中心的取消、退款、修改訂單、折扣碼、買 X 送 Y、爭議款頁面回 403，沒有再試，改用 Shopify 開發者文件和其他平台。Adyen 的爭議款流程頁是 404。
- **文件沒寫清楚的地方**：折扣分攤和手續費比例的捨入、限制件數時挑哪幾件，都沒有補規則。
- **`null` 的判法**：「沒給就用預設」都標 P。接受用 boolean 名詞代替「有沒有給」的話，這 2 條會變成 A。
