# 2026-12-07 訂單付款 spike

- 狀態：**研究紀錄，結論全部是提案〔待討論〕**（D306：具體格式、語法和要不要納入哪個階段，由這個 spike 的結果決定，再由 owner 確認）。這份報告不是 RFC，不改任何既有決定；和既有決定衝突的地方，在 owner 記成新的決定之前照既有決定。
  - 2026-12-07 owner 確認了這份報告的結論，記成 D312–D314，見文末「owner 的決定（2026-12-07）」。下面各節保留 spike 當時的原文（標成〔待討論〕的提案），以 RFC 和 decisions.md 為準。
- 依據：26 §7.3（案例）、§8.1（要回答的衝突問題）、D306、D307、D310、D311；第 6 題是 owner 在 2026-12-07 追加的。
- 用到的套件：`bedrock/expression`（這次新增，實驗性）、`bedrock/decision`、`bedrock/lifecycle`，只用公開 API。組合程式放在這個目錄（D307：組合在 specdesk 這一邊），不放進 bedrock，也沒有接進 specdesk app。

## 重跑

從 repo root：

```bash
pnpm install --frozen-lockfile
pnpm run build:packages
node docs/research/2026-12-07-order-payment-spike/run.mjs > docs/research/2026-12-07-order-payment-spike/output.txt
```

輸出是決定性的（抽樣用固定的 seed `20261208`），這次的結果存在 [output.txt](output.txt)。

## 檔案

| 檔案 | 內容 |
| --- | --- |
| [model/order.expression.json](model/order.expression.json) | 名詞（明細、折價券、付款金額、付款方式）、公式（小計、折扣後金額、運費、總額）和 Predicate（付款金額＝總額、折價券 ≤ 小計） |
| [model/order.decision.json](model/order.decision.json) | 付款決策（First Match：金額不符 → 拒絕；貨到付款且總額 > 20000 → 拒絕；其他 → 接受），以及三條要證明的 assertion |
| [model/order.lifecycle.json](model/order.lifecycle.json) | 付款的狀態轉換（draft → awaitingPayment → paid），以及「已付款不能再付款」和「paid 可達」兩條 assertion |
| [model/examples.json](model/examples.json) | 例子表（12 列邊界值）和 2 個手寫例子；h1 是故意放的矛盾 |
| [compose.mjs](compose.mjs) | 組合層：三層串起來求值、一致性檢查、抽樣、證明 |
| [entity.mjs](entity.mjs) | 第 6 題的實驗：單一訂單、多張訂單、引用外層的寫法、從名詞產生 JSON Schema |
| [run.mjs](run.mjs) | 執行全部並印出報告 |

## 摘要

- **總額只定義一次就夠用。** 小計、折扣後金額、運費、總額各寫一次；付款金額的檢查（Predicate）引用同一個 `total`；decision 的輸入是 expression 算出來的值（`amountMatches` 是 Predicate 的結果，`total` 是公式的值），decision 裡沒有再寫一次總額或金額比對；「已付款不能再付款」由 lifecycle 的模型保證（paid 是 final，沒有可以發動的事件），decision 不寫這條。
- **故意放的矛盾抓到了。** h1「折扣後剛好 1000 也收運費，總額 1080」在 expression、decision、lifecycle 三層都和例子不一致，一致性檢查列出 5 個不一致的值。
- **另外抓到案例本身的缺口。** t8「折價券超過小計」：Predicate `couponWithinSubtotal` 不成立，但 decision 的三條 First Match 規則沒有用到它，所以付款被接受。案例只說了「合規檢查引用同一個總額」，沒有說折價券不合規時要怎麼辦。
- **證據走到的層級**：結構（第 1 層）三個模型都通過；例子（第 2 層）14 個例子裡 12 個一致、1 個已知矛盾、1 個缺口；抽樣（第 3 層）500 筆隨機購物車全部通過，只能標成「抽樣通過」；證明（第 4 層）decision 的 3 條 assertion 由 solver 證明、lifecycle 的 2 條由有限狀態窮舉證明，expression 的性質一律回報「檢查沒有完成」（沒有接 solver）。
- **改免運門檻只要改 1 個地方**，一致性檢查會自動標出和新公式矛盾的 4 個例子；依賴圖列出受影響的公式和 Predicate。
- **第 6 題**：同一個 aggregate（一張訂單）裡，record 的 list 加上 sum、篩選和 Predicate 就寫得出明細和「退款 ≤ 已付款」；跨 aggregate（多張訂單放在一起、用 orderId 關聯）寫不出「每一張訂單都成立」，需要量詞和對外層那一筆的引用，或由組合層逐張切成 aggregate 求值。

## 案例和模型

案例照 26 §7.3。具體數值是這次 spike 定的：

- 小計＝明細單價 × 數量的加總；折扣後金額＝max(0, 小計 − 折價券)；運費：折扣後金額 ≥ 1000 免運，否則 80；總額＝折扣後金額＋運費。金額是 TWD、沒有小數。
- 合規檢查：付款金額＝總額；折價券 ≤ 小計。
- decision（First Match）：金額不符 → 拒絕（`amountMismatch`）；貨到付款且總額 > 20000 → 拒絕（`cashOnDeliveryLimit`）；其他 → 接受。
- lifecycle：draft → awaitingPayment（`submit`）；awaitingPayment → paid（`paymentAccepted`）或留在 awaitingPayment（`paymentRejected`）。兩個付款事件是條件事件，條件在 decision；組合層依決策結果發動其中一個。

## 每一層的證據實際走到哪

| 層級 | expression | decision | lifecycle | 組合 |
| --- | --- | --- | --- | --- |
| 1. 結構正確 | `defineExpression` 通過：形狀、引用、循環、型別和幣別、scale | `defineDecision` 通過（含必要的語意驗證） | `defineLifecycle` 通過，0 個診斷 | 引用都解得開（名詞、公式、Predicate、decision 的輸入、lifecycle 的事件） |
| 2. 例子求值一致 | 14 個例子的公式和 Predicate 都算得出值 | 用 expression 的值求值 | 依決策結果走轉換 | 12 個一致、h1 已知矛盾、t8 缺口 |
| 3. 抽樣 | 500 筆隨機購物車 | 同左 | 同左 | 5 條性質全部「抽樣通過」 |
| 4. 證明 | **檢查沒有完成**（`PROOF_UNSUPPORTED`，沒有 solver） | 3 條 assertion `satisfied`（solver） | 2 條 assertion `pass`（有限狀態窮舉） | 跨層的性質（例如「付款金額＝總額時一定允許，除非貨到付款超過 20000」）只有抽樣，沒有證明 |

第 4 層的界線很清楚：decision 能證明的是「給定輸入值時的選擇規則」，lifecycle 能證明的是「不含資料的轉換順序」（D263 的假設），兩者都不碰公式本身的運算。公式的性質（例如「總額 ≥ 80 或折扣後 ≥ 1000」）和跨層的性質需要能處理加總和非線性運算的 solver，這次沒有，照 D306 回報未完成、不放寬。

## 是否真的少寫重複的規則

- **沒有重複的部分**：總額、折扣後金額、運費各寫一次；付款金額的比對寫一次（Predicate），decision 用它的結果，不再寫一次比對；「已付款不能再付款」只在 lifecycle；貨到付款的上限只在 decision。
- **還是有銜接的成本**：decision 的輸入是 `number`，expression 的 `money` 要在組合層轉成 decision 的數值常值（`{ type: 'number', value: total }`），幣別和 scale 在這一步掉了。decision 的 enum（付款方式）和 expression 的 enum 各宣告一次，名稱一樣但沒有被檢查一致。
- **對照純文字 Rule**：同一個案例用文字寫，總額的算法會出現在 Rule 的 statement、每個帶數字的 Scenario，以及決策表的條件說明裡；改門檻時要靠人找出這些地方。結構化之後，門檻的權威只有一處，例子靠一致性檢查標出來。

## 撰寫成本：免運門檻從 1000 改成 1500

`run.mjs` 第 6 節實際做了這個修改：

- 公式裡要改 1 個字面值（`shipping` 的條件）。
- 一致性檢查自動標出和新公式矛盾的例子：t2、t3、t4、t9。這 4 個例子要跟著改。原本矛盾的 h1 反而變成一致（門檻 1500 時，「1000 也收運費」剛好成立）。這說明一致性檢查是「規格和例子之間」的檢查，不知道哪一邊才是對的。
- 依賴圖列出受影響的：`total`、`amountMatchesTotal`，Impact 可以用它找到引用這兩個名稱的 Rule 和 Scenario。
- 沒有自動標出的：t1、t5（999 仍然低於門檻，照樣一致），但它們原本的用意是「門檻下緣」，現在已經不是邊界了。邊界值要不要跟著移動，一致性檢查看不出來，要靠例子表標示「這一列測的是哪個邊界」。

和純文字 Rule 比較（以這次的例子表估計，沒有實際寫一份文字版）：文字的修改點是 Rule 的 statement 加上每個帶數字的 Scenario（照這次的例子表至少 5 個：門檻上下、剛好、折價券折到門檻上下），而且沒有任何檢查會發現漏改的。結構化的代價是撰寫時要寫 JSON：`order.expression.json` 有 35 行，同樣的內容用文字是 4 句話。這次沒有量測人寫和審查的時間，只能說「修改點少、漏改會被抓到」，撰寫本身比較長。

## decision 能不能改用 expression 的型別（D307 的待決問題）

- **形狀上可以共用**：decision 的 Predicate 和 expression 的 Predicate 是同一種形狀（比較、`in`、`all`、`any`、`not`），expression 的 Predicate 直接沿用了它。
- **型別上還不行**：decision 的數值只有 `integer`、`number`，沒有幣別、scale 和捨入；它的 Expression 沒有算術（只有輸入、binding、呼叫、record 和欄位），所以總額不能在 decision 裡算，只能由 expression 算好再傳進去。decision 的 solver 能證明的片段也是建立在「沒有算術」上。
- **建議〔待討論〕**：分工維持「expression 算值、decision 選結果」；先讓 decision 的輸入值域能引用 expression 的名詞型別（至少能宣告幣別和 scale，組合層轉換時檢查一致），而不是把算術搬進 decision。把 decision 的 Expression 換成 expression 的 Expression，要等 solver 能處理算術的片段之後再評估，否則 decision 會失去現在能證明的範圍（違反 26 §7.1「不放寬 Verdifold 現有的驗證契約」）。

## 26 §8.1 要 spike 回答的衝突，和第 6 題

### 1. 例子表和 Gherkin 的限制（11 §2、D250 不支援表格和 Outline）

- **證據**：一致性檢查要的是結構化的值（14 列 × 每列 5 到 7 個值）。這次的例子表是 JSON，每一列綁到名詞（`items`、`coupon`、`paymentAmount`、`paymentMethod`）和預期的結果（公式、Predicate、決策、狀態）。如果例子寫在 Gherkin 的文字步驟裡，要先從文字解析出數值，才能拿去求值。
- **建議〔待討論〕**：例子表存成結構化的內容（綁到名詞，不是 Gherkin 文字），權威在結構；匯出 Gherkin 時把每一列展開成一個 Scenario，維持 D250「不支援表格和 Outline」。如果之後 Gherkin 的讀者需要表格，再考慮只在匯出時產生 Scenario Outline，儲存格式不變。手寫的例子（h1、h2）也用同一種結構，只是標明來源。

### 2. 數值區間和 D235 的有限 domain、11 §8 的笛卡兒積上限

- **證據**：這次的決策條件用了數值比較（總額 > 20000），decision 的輸入值域是無限的 `number`。decision 的 solver 照樣證明了 3 條 assertion（包括上限邊界的 `cashOnDeliveryAtLimitIsAllowed`），不需要列舉組合。運費門檻在 expression 裡是 `if` 的條件，不是決策表。
- **建議〔待討論〕**：決策表的數值條件寫成區間時，完整性、重疊和缺口不靠笛卡兒積列舉，改成兩種做法之一：（a）區間的掃描檢查（每個輸入的區間排序後找缺口和重疊，成本是線性的），只適用每個條件獨立的區間；（b）交給 decision 的 solver（它已經能處理無限的數值輸入），適用有多個輸入互相組合的情況。D235 的有限 domain 和笛卡兒積上限照舊適用沒有數值條件的表。

### 3. 名詞和資料，和 D267、D280、D270

- **證據**：名詞被公式、Predicate、例子表和 decision 的輸入同時引用，引用的是名稱和型別（幣別、scale、範圍、enum 的值）。文字寫成的定義類 Rule（D267、D280）沒有機器讀得懂的型別，一致性檢查用不了。
- **建議〔待討論〕**：不新增資源類型（維持 D270 的資源模型），改成讓定義類 Rule（`definition: true`）可以帶結構化的內文「名詞」，比照決策表當 Rule 的結構化內文（D235、D261：結構化內容是權威，statement 是摘要）。名詞的名稱在同一個 Feature（D267 的「集中在一個 Feature」）裡不重複，公式和 Predicate 也比照放在 Rule 的結構化內文。專用的定義資源仍照 D267 在 dogfood 之後決定。

### 4. invariant 寫成 Predicate，和 D261、D279

- **證據**：這次有兩種 invariant。「已付款不能再付款」是轉換順序的性質，寫成 lifecycle 的 assertion，由有限狀態窮舉證明（第 4 層）。「退款總額 ≤ 已付款」（第 6 題的 A）是資料的性質，寫成 expression 的 Predicate，只能在例子和抽樣上檢查（第 2、3 層），證明一律未完成。
- **建議〔待討論〕**：invariant 錨點可以連到一個 Predicate；這時 D279 的「Lifecycle 的檢查有完成」換成「Predicate 在例子表上都成立，而且沒有已知矛盾」，顯示時照 D265 寫明實際的層級（例子一致或抽樣通過），不寫「經過檢查」。和 lifecycle assertion 的直接連結仍照 D261 延到 dogfood 之後。

### 5. 一致性檢查和四層證據，和 D264、D265、D276

- **證據**：這次一致性檢查產生了三種結果：例子和模型不一致（h1，5 個值）、公式求不出值（這次的例子沒有發生；`evaluateExpression` 會把除以 0、超出範圍、超過上限的公式標成 `failed`）、跨層的缺口（t8：合規 Predicate 不成立、決策卻允許）。證明有兩種結果：證明了（decision、lifecycle）和檢查沒有完成（expression）。
- **建議〔待討論〕**：
  - 例子和公式、決策表、Lifecycle 不一致 → **已知矛盾**（D276 加一項；照 D265 擋 G2、不擋 merge，可以用 Decision 豁免）。h1 這種「手寫例子和模型打架」和 D276 已經列的「手寫 Scenario 的 `eventPath` 走不通」是同一類（兩份權威不一致，D261）。
  - 公式求不出值 → **未完成**（D306 的分類）。輸入缺漏是作者沒寫完；但「結果超出宣告的範圍」比較像規格自己打架，要不要歸到已知矛盾要再討論。
  - solver 不支援的證明 → **檢查沒有完成**。
  - 跨層的缺口（t8 這種「合規 Predicate 不成立、決策沒有規則處理」）→ **未完成**（作者還沒決定這種情況要怎麼辦，類似決策表的缺口）。
  - 「抽樣通過」是新的顯示類別，不是 D264 的驗證依據種類；要算驗證依據，照 D264 由人在 review 接受（「其他、人接受」）。
  - 證據層級要和 D264 的依據種類分開標示：同一條 Rule 可以同時有「例子一致」和「決策表通過檢查器」兩種依據。

### 6. 名詞和資料需不需要實體、關係和 aggregate 邊界？和 OpenAPI schema、範例資料 schema 怎麼共用？

這題是 owner 在 2026-12-07 追加的。實驗在 [entity.mjs](entity.mjs)，結果在 `output.txt` 第 7 節。

- **證據 A（同一個 aggregate）**：一張訂單底下的明細、付款、退款都寫成 record 的 list。「小計」用 sum，「已付款」用帶篩選的 sum（只算 `captured`），「退款總額 ≤ 已付款」是一條 Predicate。退款剛好等於已付款時成立，超過時不成立。明細屬於哪張訂單由「它在這張訂單的 list 裡」表達，不需要身分。
- **證據 B（跨 aggregate）**：多張訂單放在同一份資料裡，退款用 `orderId` 指向訂單。現在的 Expression 只能寫成「全部退款 ≤ 全部已付款」，這和「每一張訂單都成立」不等價：訂單 1 退了 1200、只付 1000，整體 1200 ≤ 2000 卻通過。由組合層逐張切成一張訂單的 aggregate、各自求值，就能抓到訂單 1 違反。
- **證據 C（引用外層）**：在訂單的 sum 裡再對退款做 sum、用外層的 `orderId` 篩選，`defineExpression` 拒絕（`NESTED_SUM`）。Expression 沒有辦法引用外層那一筆，也沒有量詞。
- **證據 D（JSON Schema）**：從名詞產生 JSON Schema 可行：list 變成 array of object，數值變成十進位字串加 pattern；幣別、scale、範圍放不進標準關鍵字，只能用 `x-bedrock-*` 擴充欄位保留。
- **哪裡不夠**：
  - **身分**：只有跨 aggregate 引用時才需要（B 的 `orderId`）；而且「orderId 不重複」寫不出來（沒有 distinct 或 unique）。
  - **關係和數量**：「一張訂單有 1 到 100 筆明細」只寫得出上限（`maxItems`），下限沒有；跨 aggregate 的關係（退款指向訂單）只是一個整數欄位，沒有被檢查指向的訂單存在。
  - **aggregate 邊界**：B 顯示「哪些 invariant 要在同一次操作裡成立」決定了要怎麼切資料；現在這個邊界只存在於組合層的程式裡，規格裡沒有寫。
- **最小的表示法（示意，沒有實作）**：
  - 一份 Expression definition 就是一個 aggregate 的邊界；同一份裡的 list 是被包含的子實體，不需要身分。
  - 跨 aggregate 只用 key 引用（像 merifold 的事件只用名稱引用契約，D307），例如名詞型別 `{ type: 'ref', aggregate: 'order', key: 'orderId' }`；檢查「指向的 aggregate 存在」由組合層做。
  - 如果真的要在一份資料裡寫「每一筆都成立」，加一個量詞 Predicate：`{ op: 'forall', list: 'orders', as: 'order', predicate: … }`，裡面用 `{ item: 'order', field: 'paid' }` 引用外層。這會讓依賴追蹤細到欄位、求值變成巢狀迴圈（work 上限要按乘積算），而且帶量詞和加總的性質幾乎一定超出 solver 能處理的片段，第 4 層只會是「檢查沒有完成」。
- **和 OpenAPI schema（16 章）、範例資料 schema（19 §4）共用**：
  - （a）名詞是唯一來源，產生 OpenAPI 的 component schema 和範例資料的 schema：證據 D 顯示可行，不重複；風險是 OpenAPI 需要的其他細節（例如欄位的序列化方式、nullable、API 專用的欄位）要另外加，加在哪裡會漂移。
  - （b）OpenAPI 是來源，名詞從它讀：幣別、scale、範圍要靠 `x-` 擴充欄位，被 API 工具改寫時容易掉，漂移風險高。
  - （c）三份各自寫，用一致性檢查比對：重複最多，但每份可以照自己的用途寫。
  - 建議〔待討論〕：（a），而且只產生「資料形狀」的部分（欄位、型別、範圍），API 和範例資料各自的額外設定放在引用名詞的那一層。
- **建議〔待討論〕**：現在不擴充 Expression 的實體和關係支援，這次也沒有實作。同一個 aggregate 裡 record list 加上 sum、篩選和 Predicate 夠用；跨 aggregate 的檢查由組合層切 aggregate 求值。等 dogfood 或下一個案例出現「跨 aggregate、又必須在規格裡寫明」的 invariant 時，再加上 `ref` 和 `forall`。
- **會推翻「需要擴充」的證據**：dogfood 的規格裡所有資料 invariant 都在單一 aggregate 內（像 A）。反過來，如果常常需要像 B 這種「每一筆都成立」的跨實體 invariant，而且要在交接時寫明，就表示組合層的切法應該寫進規格，需要擴充。

## 建議的格式〔待討論〕

- **名詞、公式、Predicate**：放在 Rule 的結構化內文。名詞放在定義類 Rule（`definition: true`），公式和 Predicate 放在一般 Rule。statement 是摘要，結構化內容是權威（D261）。名稱在同一個 Feature 裡不重複，跨 Feature 用 `{{ref}}` 的方式引用。
- **例子表**：結構化的內容，綁到名詞。每一列有輸入、預期結果和「測的是哪個邊界」的標示；匯出 Gherkin 時展開成 Scenario。
- **決策表的數值條件**：區間；完整性用區間掃描或 decision 的 solver 檢查。
- **一致性檢查的結果**：照上面第 5 題的對應歸到 D265 的四種診斷；證據帶層級（結構、例子一致、抽樣通過、證明）。
- **版本**：格式本身要有版本號；改變等於 Workspace 的 schema 改變，比照 D250（26 §8.2）。

## 這次沒有回答的

- 撰寫和審查的實際時間（沒有量測）。
- Operation Contract（26 §7.2）：案例裡的付款前後條件用 Predicate 和 decision 表達，沒有試「同一份契約給 FSM 和 pure function 共用」。
- 26 §7.4 的 D263 界線：這次 decision 的 guard 只用 expression 算好的值，沒有在 lifecycle 的可達快照上評估資料條件。
- `bedrock/expression` 的上限數值、錯誤訊息的寫法、money 換算（不同幣別）都只是暫定。

## owner 的決定（2026-12-07）

owner 在 2026-12-07 確認了這份報告的結論。下面是報告的提案和決定的對照；權威是 [decisions.md](../../rfc/decisions.md) 和 RFC 的 26 §8.1、11 章，這裡只是索引。

| 報告的提案 | 決定 |
| --- | --- |
| 第 1 題：例子表結構化，匯出時每一列展開成 Scenario | 採用（D312） |
| 第 2 題：數值區間用區間掃描或 decision 的 solver 檢查 | 採用（D312）。SpecDesk 的決策表之後要能使用 `bedrock/decision` 的 solver；格式要不要整個改用 decision 的 wire 格式仍待討論 |
| 第 3 題：名詞放在定義類 Rule，公式和 Predicate 放在一般 Rule，不新增資源類型 | 採用（D312） |
| 第 4 題：invariant 錨點可以連到 Predicate | 採用（D312） |
| 第 5 題：一致性檢查的診斷歸類，「抽樣通過」不是依據種類 | 採用（D312）。報告留下的「結果超出宣告的範圍要不要歸到已知矛盾」：輸入都在範圍內、公式卻算出超出範圍的結果，算已知矛盾；輸入本身超出範圍是例子寫錯，在寫入或驗證時拒絕（D314） |
| 第 6 題：現在不擴充實體和關係；名詞產生 OpenAPI 和範例資料的資料形狀 | 採用（D313） |
| 建議的格式：格式本身要有版本號 | 採用（D312） |

- 同一天另外決定：`bedrock/decision` 的 mutation gate 改成條件式的工作，決策表接上 `bedrock/decision` 之前，不算 timeout 的分數也要 ≥ 90%（D315）。
- 實作還沒授權，列在 [docs/plan/phase-1.md](../../plan/phase-1.md) 的「之後的工作」。

### t8 的缺口：結帳時就擋下

- owner 決定：折價券超過小計（`couponWithinSubtotal` 不成立）時，結帳時就擋下，不讓訂單進到付款。
- 寫法：一條錨定在 `submit` 事件（draft → awaitingPayment，範例 lifecycle 裡的結帳步驟）上的 data Rule，不合規就到不了付款。順序歸 Lifecycle、條件歸 Rule（D232）。
- 這是 spike 完成之後的決定，範例沒有更新：`model/` 的 JSON、`run.mjs` 和 [output.txt](output.txt) 維持 spike 當時的內容，t8 在輸出裡照樣列成缺口。owner 說的「結帳時就擋下」，照範例的模型對應到 `submit`；範例的 lifecycle 沒有叫做 `checkout` 的事件。
