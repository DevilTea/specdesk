# 預約和排程的規則，現有格式寫不寫得出來（`scheduling`）

2026-12-22 盤點。範圍：預約、行事曆、重複事件、時區、訂閱計費週期、請假和工作日。

## 結果

97 條規則，全部是邏輯：

| 分類 | 條數 | 比例 |
| --- | --- | --- |
| A 寫得出來 | 55 | 57% |
| P 只有一部分寫得出來 | 22 | 23% |
| B 主要部分寫不出來 | 20 | 21% |

沒有 C、D、U：收集時只挑業務規則，畫面和說明文字沒有收，所以沒有這三類不代表文件裡沒有。A 都要先建這個領域的名詞和操作（等於全部 `needs-nouns`），表裡不逐條標。

| 主題 | A | P | B |
| --- | --- | --- | --- |
| 重複事件 | 10 | 4 | 4 |
| 時區和日曆事件 | 3 | 1 | 3 |
| 可不可以預約 | 16 | 6 | 3 |
| 名額、分派和預約之後 | 9 | 5 | 7 |
| 訂閱計費 | 12 | 4 | 2 |
| 請假和工作日 | 5 | 2 | 1 |

A 用到的格式（可複選）：`operation` 29、`time` 25、`formula` 16、`predicate` 14、`table` 8、`lifecycle` 6。

缺口（P 和 B 共 42 條，可複選；「只差這一項」是只有這個代碼的條數）：

| 代碼 | 條數 | 只差這一項 |
| --- | --- | --- |
| `calendar` | 20 | 14 |
| `list-edit` | 9 | 7 |
| `sequence` | 8 | 1 |
| `order` | 6 | 1 |
| `lookup` | 4 | 0 |
| `nested-quant` | 3 | 0 |
| `text-op` | 2 | 0 |
| `flow-data` | 2 | 1 |
| `emit` | 1 | 1 |
| `open-set` | 1 | 0 |
| `nondet` | 1 | 1 |
| `failure` | 1 | 0 |
| `side-effect` | 1 | 0 |
| `history` | 1 | 1 |

這次自己加或沿用的代碼：

- `sequence`（新）：由規則產生一份清單，或把一份清單轉成另一份，例如展開重複事件、算出第 n 個工作天。給定清單之後的檢查不算。
- `nondet`（新）：同一組輸入允許好幾個正確結果。
- `lookup`（沿用各批筆記的定義）：從清單取出一筆或它的值。

累加補了之後寫得出來的條數（只有列出的代碼都補了才算）：

| 補了 | 寫得出來 | 比例 |
| --- | --- | --- |
| 現在 | 55 | 57% |
| ＋`calendar` | 69 | 71% |
| ＋`sequence`、`order`、`lookup` | 80 | 82% |
| ＋`list-edit` | 87 | 90% |

和 specdesk 自己的規格相比：那份沒有一條需要日曆，這裡 20 條需要；`list-edit` 那份 3 條，這裡 9 條；那份最多的 `shape` 這裡沒有，`emit` 只有 1 條，部分原因是這次沒有收欄位和輸出格式的規則。

### 缺日曆時，能寫到哪裡

- 固定長度的時間寫得出來：提前 2 小時、間隔 15 分鐘、UTC 的一天、UTC 的每週（S31、S44、S60、S73）。
- 單一月份的日子可以用整數公式硬寫。實際求值過：月底日取計費日和當月天數較小的，2026-02、2028-02、2100-02、2026-04 算出 28、29、28、30。它算出的是「幾日」，換不回 `instant`，不能和其他時間比較。
- 時區沒有替代寫法。把每次切換的偏移當成輸入，檢查的就只是作者自己填的偏移。

## 5 條代表例子

### 1. 當地時間的一整天（S40，相關 S21、S38）

- 規則：組織假日依每個成員自己的時區擋住一整天。
- 想檢查什麼：同一個假日，台北和紐約的成員各被擋住哪一段時間；遇到夏令時間切換那天，擋住的是 23 或 25 小時。
- 抓得到的錯：全部用 UTC 或組織的時區算；一天固定加 24 小時。每週會議也有同樣的錯：紐約 2026-03-01 09:00（14:00Z）加 `P7D`，求值得到 2026-03-08T14:00Z，當地是 10:00，晚了一小時。
- 現在硬寫：把每個成員的假日起訖當成輸入的 `instant`，Rule 只比較新預約有沒有重疊。起訖是作者自己換算後填的，換算錯了，檢查照樣通過。

### 2. 展開重複事件，略過不存在的日期（S06，相關 S02、S08）

- 規則：每月 15 日和 30 日、共 5 次時，2 月 30 日略過，也不算進 5 次。RFC 的例子是 1/15、1/30、2/15、3/15、3/30。
- 想檢查什麼：重複規則算出的整份清單，和次數有沒有算對。
- 抓得到的錯：把 2 月 30 日改成 2 月 28 日或 3 月 2 日；略過的那次也算進次數，結果只有 4 次。
- 現在硬寫：把展開後的清單當成輸入，只能檢查筆數等於 5、都不晚於 UNTIL。清單少一天、多一天，只要筆數對就通過。

### 3. 月底計費（S72，相關 S75）

- 規則：計費日是 31 日時，2 月在最後一天計費，3 月回到 31 日。
- 想檢查什麼：一連串計費日，每一期都從原本的計費日算，不從上一期算。
- 抓得到的錯：從上一期的 2 月 28 日再加一個月，之後每個月都變成 28 日；固定加 30 天，日期一直往前移。
- 現在硬寫：用年、月、計費日三個整數寫「月底日」公式，閏年要自己用除法和取整寫。單月算得對，但接不上期初、期末的 `instant`，也寫不出「3 月回到 31 日」這種跨期的檢查。按比例計費（S76）因此只能把期初、期末當成輸入。

### 4. 選出下一位主持人（S55，相關 S56、S33）

- 規則：可以的主持人裡選優先度最高的；相同時選最久沒被預約的。
- 想檢查什麼：給一份主持人名單，操作選的是哪一位。
- 抓得到的錯：先比上次預約時間、後比優先度；把沒空的人也算進去；最近和最久弄反。
- 現在硬寫：把被選的人的優先度和上次預約時間當成輸入，用 `forall` 檢查沒有人比他更該被選。實際求值過，選對時成立、選錯時不成立；但填一組不屬於任何人的值也成立，要再加 `exists` 擋。這樣只能檢查作者填的答案，操作的 `effect` 不能算出該選誰，例子表也沒有 actual 可以比。

### 5. 加入和移除名單上的人（S51、S53，相關 S66）

- 規則：座位沒滿時可以一直加人；被拒絕的人從清單移除，座位釋出。
- 想檢查什麼：操作之後名單上有誰、剩幾個座位。
- 抓得到的錯：拒絕之後忘了釋出座位；加人時把別人蓋掉；滿了還加得進去；只改了計數，沒有改名單。
- 現在硬寫：有兩種，都只檢查到一部分。只留人數、每次加減一，看不出加了或拿掉哪一個人。或先把所有可能的人都放進清單，用 `map` 改狀態，這樣移除變成改狀態；新出現的人仍然加不進去。

## 規則表

編號前面都是 `S`。「來源」連到文件；引用照原文，去掉連結和粗體標記。分類和代碼照 `inventory/brief.md`。

### 重複事件

| 編號 | Rule | 來源 | 原文 | 分類 | 代碼 | 理由 |
| --- | --- | --- | --- | --- | --- | --- |
| S01 | UNTIL 是包含的上界：重複規則算出的時間等於 UNTIL 時，那一次仍然算在內 | [R](https://www.rfc-editor.org/rfc/rfc5545) | bounds the recurrence rule in an inclusive manner | A | predicate、time | 單一候選時間和 UNTIL 比大小；展開整份清單是別條 Rule |
| S02 | 用 COUNT 限制次數時，DTSTART 算第一次 | [R](https://www.rfc-editor.org/rfc/rfc5545) | property value always counts as the first occurrence | P | sequence | 給定展開後的清單，總數不超過 COUNT 寫得出來；清單由規則產生，寫不出來 |
| S03 | UNTIL 和 COUNT 不能同時出現 | [R](https://www.rfc-editor.org/rfc/rfc5545) | but they MUST NOT occur in the same 'recur' | A | operation、predicate | 兩個「有沒有給」的 boolean 不能同時成立，不成立就拒絕 |
| S04 | BYDAY 帶第幾個的數字時，FREQ 只能是 MONTHLY 或 YEARLY；YEARLY 又有 BYWEEKNO 時也不行 | [R](https://www.rfc-editor.org/rfc/rfc5545) | NOT be specified with a numeric value when the FREQ rule part is not set to MONTHLY or YEARLY | A | operation、table | 有限條件的組合 |
| S05 | FREQ 是 WEEKLY 時不能給 BYMONTHDAY | [R](https://www.rfc-editor.org/rfc/rfc5545) | The BYMONTHDAY rule part MUST NOT be specified when the FREQ rule part is set to WEEKLY | A | operation、table | 同上 |
| S06 | 算出不存在的日期（2 月 30 日）或不存在的當地時間時略過，也不算進次數 | [R](https://www.rfc-editor.org/rfc/rfc5545) | Such recurrence instances MUST be ignored and MUST NOT be counted as part of the recurrence set | B | calendar、sequence | 日期存不存在要日曆和時區，略過之後接著往下數要產生序列 |
| S07 | 多個 BYxxx 依固定順序套用，最後才看 COUNT 和 UNTIL | [R](https://www.rfc-editor.org/rfc/rfc5545) | BYHOUR, BYMINUTE, BYSECOND and BYSETPOS; then COUNT and UNTIL are evaluated | B | calendar、sequence、order | 每一步把一份清單變成另一份 |
| S08 | BYSETPOS 從一個週期的候選裡取第 n 個，-1 是最後一個，例如每月最後一個工作日 | [R](https://www.rfc-editor.org/rfc/rfc5545) | "the last work day of the month" could be represented as | B | calendar、sequence、order | 要當月的日期清單、星期幾，再取位置 |
| S09 | 間隔大於 1 的每週規則，一週從哪天開始（WKST）會改變結果 | [R](https://www.rfc-editor.org/rfc/rfc5545) | significant when a WEEKLY "RRULE" has an interval greater than 1 | B | calendar、sequence | 要把日期分到第幾週 |
| S10 | EXDATE 排除的時間優先於 RRULE、RDATE 加入的時間 | [R](https://www.rfc-editor.org/rfc/rfc5545) | take precedence over those specified by inclusion properties | A | predicate、time | 對每個候選時間：在任一加入清單裡，而且不在排除清單裡；RRULE 展開的清單當成輸入 |
| S11 | RRULE 和 RDATE 產生同一個時間時只算一次 | [R](https://www.rfc-editor.org/rfc/rfc5545) | Duplicate instances are ignored | P | nested-quant、sequence | 單一時間的次數不超過 1 寫得出來；「任何兩筆都不同」和合成後的清單寫不出來 |
| S12 | 改一次重複事件的時間時，RECURRENCE-ID 仍然是原本的時間 | [R](https://www.rfc-editor.org/rfc/rfc5545) | the DATE-TIME is still set to the original Friday meeting | A | operation、time | 只改 start，不改原本的時間 |
| S13 | 改「這一次和以後」時，後面每一次都移動相同的時間差；另外單獨定義的那幾次不受影響 | [R](https://www.rfc-editor.org/rfc/rfc5545) | all subsequent instances are also rescheduled by the same time difference | A | operation、time | effect 用 map 逐筆加時間差；實際求值過 |
| S14 | 重大修改時 SEQUENCE 加一，剛建立時是 0 | [R](https://www.rfc-editor.org/rfc/rfc5545) | When a calendar component is created, its sequence number is 0 | A | operation | 建立的初值和加一；怎樣算重大是輸入 |
| S15 | 日期在當月不存在時，SKIP=BACKWARD 改成前一個有效的日子，FORWARD 改成後一個 | [K](https://www.rfc-editor.org/rfc/rfc7529) | invalid day-of-month is changed to the previous (valid) day-of-month | P | calendar | 把年、月、日拆成整數時，單一月份的日子算得出來；當成時間點參與排程時寫不出來 |
| S16 | 沒有 RSCALE 時不能給 SKIP | [K](https://www.rfc-editor.org/rfc/rfc7529) | MUST NOT be present unless "RSCALE" is present | A | operation、predicate | 兩個 boolean 的蘊含 |
| S17 | 重複事件只能有一個時區 | [GE](https://developers.google.com/workspace/calendar/api/concepts/events-calendars) | For recurring events, you must always specify a single time zone | A | operation、predicate | 開始和結束的時區代號相等，比文字就夠 |
| S18 | 列出事件時，沒有展開的情形只回傳單次事件、重複事件和例外，不回傳一般的各次 | [GR](https://developers.google.com/workspace/calendar/api/guides/recurringevents) | instances that are not exceptions are not returned | P | emit | 每一筆要不要回傳寫得出來；輸出的清單寫不出來 |

### 時區和日曆事件

| 編號 | Rule | 來源 | 原文 | 分類 | 代碼 | 理由 |
| --- | --- | --- | --- | --- | --- | --- |
| S19 | 當地時間因為夏令時間結束出現兩次時，指的是第一次 | [R](https://www.rfc-editor.org/rfc/rfc5545) | the DATE-TIME value refers to the first occurrence of the referenced time | B | calendar | 時區規則 |
| S20 | 當地時間因為夏令時間開始而不存在時，用跳過之前的 UTC 偏移解讀 | [R](https://www.rfc-editor.org/rfc/rfc5545) | interpreted using the UTC offset before the gap in local times | B | calendar | 時區規則 |
| S21 | 一天、一週的實際長度要看它在日曆上的位置；遇到夏令時間切換要加減 | [R](https://www.rfc-editor.org/rfc/rfc5545) | The duration of a week or a day depends on its position in the calendar | B | calendar | 現有的 P1D 固定是 86,400 秒，和這條相反 |
| S22 | 結束時間要晚於開始時間 | [R](https://www.rfc-editor.org/rfc/rfc5545) | MUST be later in time than the value of the "DTSTART" property | A | operation、time | 比較兩個 instant |
| S23 | 結束時間和長度不能同時給 | [R](https://www.rfc-editor.org/rfc/rfc5545) | MUST NOT occur in the same 'eventprop' | A | operation、predicate | 兩個 boolean 不能同時成立 |
| S24 | 只有日期、沒有結束時間的事件，長度是一天 | [R](https://www.rfc-editor.org/rfc/rfc5545) | the event's duration is taken to be one day | P | calendar | 選哪個預設值寫得出來；「只有日期」沒有型別，一天也不能當成固定秒數 |
| S25 | 標成 TRANSPARENT 的事件不算忙碌 | [R](https://www.rfc-editor.org/rfc/rfc5545) | in order to prevent blocking of the event in searches for busy time | A | predicate、time | exists 加上不是 TRANSPARENT 的條件 |

### 可不可以預約

| 編號 | Rule | 來源 | 原文 | 分類 | 代碼 | 理由 |
| --- | --- | --- | --- | --- | --- | --- |
| S26 | 每日、每週、每月、每年的上限，各自數那個日曆期間裡已確認的預約，到上限就不再開放 | [C1](https://cal.com/help/event-types/user-booking-limits) | Total confirmed bookings on a single calendar day | P | calendar | 期間的起訖當成輸入時，筆數和上限寫得出來；期間從哪裡開始寫不出來 |
| S27 | 期間較長的上限不能小於期間較短的上限 | [C1](https://cal.com/help/event-types/user-booking-limits) | Higher time-period limits must be greater than or equal to lower ones | A | operation、predicate | 比較設定值 |
| S28 | 新預約不能和既有預約的保護時段重疊，兩邊的緩衝時間都要算 | [C4](https://cal.com/help/event-types/event-buffer) | Other meetings cannot be scheduled inside this protected window | A | operation、predicate、time | exists 一筆和新時段重疊；實際求值過 |
| S29 | 可預約的範圍可以用日曆天或工作天計算 | [C5](https://cal.com/help/event-types/limit-future-bookings) | how many calendar/business days will be displayed on your booking page as available | B | calendar、sequence | 第 n 個工作天要星期幾、假日和時區 |
| S30 | 最短提前時間取連結的設定和行程表的設定中較大的 | [C6](https://cal.com/help/event-types/min-notice) | Cal.com uses whichever is higher | A | formula、time | max |
| S31 | 預約要在開始時間減去最短提前時間之前送出 | [C6](https://cal.com/help/event-types/min-notice) | they need to submit the booking by 3:00 PM tomorrow | A | operation、time | now ≤ start − notice |
| S32 | 同一個預約者的有效預約只算已接受、還沒結束的；取消、拒絕、待確認和過去的不算；到上限就拒絕 | [C3](https://cal.com/help/event-types/booker-active-booking-limit) | It counts accepted bookings whose end time has not passed | A | operation、predicate、time | count 加 where |
| S33 | 到上限時如果開了改期選項，就改最後一筆預約的時間，不新增 | [C3](https://cal.com/help/event-types/booker-active-booking-limit) | prompted to move an existing booking to the time they selected | P | lookup、order | 走哪個結果寫得出來；「最後一筆」是哪一筆寫不出來 |
| S34 | 可以設定只有提前時間不足的預約才需要確認 | [C9](https://cal.com/help/event-types/how-to-requires) | only bookings made close to the start time need approval | A | table、time | 模式和「提前時間小於門檻」決定要不要確認 |
| S35 | 待確認的預約照樣占住時段，可以關掉 | [C9](https://cal.com/help/event-types/how-to-requires) | that time is held and not offered to other bookers | A | predicate、time | 衝突的 where 多一個狀態和設定的條件 |
| S36 | 免費信箱網域的預約要確認，公司網域自動確認 | [C9](https://cal.com/help/event-types/how-to-requires) | bookings from company domains are confirmed automatically | P | text-op、open-set | 「是不是免費信箱」當成輸入時寫得出來；從 email 取出網域、查一份名單寫不出來 |
| S37 | 限制時段之外的時間都不開放 | [C10](https://cal.com/help/event-types/restriction-schedule) | clipping off any time slots that fall outside the defined restriction window | P | calendar | 都用同一個時區當天的分鐘數時寫得出來；接回真正的時間點寫不出來 |
| S38 | 限制時段可以改用預約者的當地時間判斷 | [C10](https://cal.com/help/event-types/restriction-schedule) | a booker in New York won’t see slots before 8 AM New York time | B | calendar | 要換算時區 |
| S39 | 休假期間不收新預約，但不會自動取消既有的預約 | [C11](https://cal.com/help/availabilities/out-of-office) | Existing bookings on those dates are not cancelled automatically | A | operation、predicate、time | changes 不列既有預約就是不變；休假起訖當成時間點 |
| S40 | 組織假日依每個成員自己的時區擋住一整天 | [C12](https://cal.com/help/availabilities/holidays) | Each holiday blocks the whole day in each member's own schedule timezone | B | calendar | 同一天在每個成員是不同的時間區間 |
| S41 | 關掉個人假日不會解除組織假日 | [C12](https://cal.com/help/availabilities/holidays) | doesn't unblock an organization holiday | A | predicate | 兩個來源取或 |
| S42 | 假日同步失敗時，上次匯入的假日繼續有效 | [C12](https://cal.com/help/availabilities/holidays) | the previously imported holidays keep applying until an owner or admin fixes the calendar link | A | operation | 來源是外部的失敗結果，不列 changes |
| S43 | 預約不能在營業時間之外 | [M1](https://learn.microsoft.com/en-us/graph/bookingsbusiness-business-rules) | An appointment can't be set outside the business hours | P | calendar | 分鐘數比較寫得出來；時間點換成當地的星期幾和時刻寫不出來 |
| S44 | 開始時間要落在固定的間隔上，例如每 15 分鐘 | [M2](https://learn.microsoft.com/en-us/microsoft-365/bookings/set-scheduling-policies) | a customer could schedule a 60-minute appointment at 8:00, 8:15, 8:30 | A | predicate、time | 除以間隔再取整數，乘回去相等；實際求值過 |
| S45 | 最短提前時間用實際經過的小時計算，不用營業時間 | [M2](https://learn.microsoft.com/en-us/microsoft-365/bookings/set-scheduling-policies) | based on regular hours and not business hours | A | time | instant 相減就是實際經過的時間 |
| S46 | 服務有自己的排程政策時用它的，沒有設的項目用整個商家的 | [M1](https://learn.microsoft.com/en-us/graph/bookingsbusiness-business-rules) | the service-level policy takes precedence | A | formula | 每個設定配一個「有沒有設」的 boolean，再用 if |
| S47 | 員工行事曆上占用的時間是預約長度加上前後的緩衝 | [M1](https://learn.microsoft.com/en-us/graph/bookingsbusiness-business-rules) | the appointment is of duration "pre-buffer time" + "appointment slot time" | A | formula、time | duration 相加 |
| S48 | 一般使用者要照預約規則，只有管理員可以略過 | [M1](https://learn.microsoft.com/en-us/graph/bookingsbusiness-business-rules) | Only administrators have the authority to override Bookings rules | A | operation、table | 角色和各條件的組合 |
| S49 | 代訂可以略過行程、衝突、緩衝和次數上限，但不能超過座位數 | [C16](https://cal.com/help/bookings/book-any-time) | full slots cannot be selected | A | operation、table | 代訂時哪些失敗仍然成立 |
| S50 | 代訂的紀錄要寫明略過了哪些限制 | [C16](https://cal.com/help/bookings/book-any-time) | which restrictions were overridden | P | list-edit | 略過了哪幾項寫得出來；在紀錄新增一筆寫不出來 |

### 名額、分派和預約之後

| 編號 | Rule | 來源 | 原文 | 分類 | 代碼 | 理由 |
| --- | --- | --- | --- | --- | --- | --- |
| S51 | 同一個時段可以一直加人，直到座位滿 | [C2](https://cal.com/help/event-types/offer-seats) | Attendees can keep booking the slot until every seat is taken | P | list-edit | 滿了就拒絕寫得出來；把這個人加進清單寫不出來 |
| S52 | 接受的人數不能超過剩下的座位 | [C2](https://cal.com/help/event-types/offer-seats) | You can't accept more people than the seats that are left | A | operation、formula | count 加上這次接受的人數和上限比 |
| S53 | 拒絕的人從清單移除，座位釋出 | [C2](https://cal.com/help/event-types/offer-seats) | Rejected attendees are removed from the list | B | list-edit | 主要的效果是移除一筆 |
| S54 | 保留時段期間別人不能預約，沒有指定長度時保留 5 分鐘 | [C17](https://cal.com/docs/api-reference/v2/slots/reserve-a-slot) | for this long time noone else can book this event type | P | list-edit | 別人的保留還沒到期就拒絕，用 exists 加時間寫得出來；新增一筆保留寫不出來 |
| S55 | 可以的主持人裡，優先度最高的先；優先度相同時選最久沒被預約的 | [C7](https://cal.com/help/event-types/round-robin) | it will choose the least recently booked user | B | order、lookup | 從清單挑出一筆 |
| S56 | 開啟權重時，依權重和已有的預約數決定下一位 | [C7](https://cal.com/help/event-types/round-robin) | the next bookings would go to John Doe until a total of 16 bookings is reached | B | order、lookup | 要找比值最小的那一筆 |
| S57 | 新主持人的權重調整等於既有預約總數除以既有權重總和，再乘以新的權重 | [C7](https://cal.com/help/event-types/round-robin) | Weight Adjustment = (Bookings of existing hosts / Sum of weights of existing hosts) | A | formula | 兩個 sum 和乘除；捨入方式原文只有例子（2.33 變成 2） |
| S58 | 最久沒被預約的不只一人時，隨機選一人 | [C7](https://cal.com/help/event-types/round-robin) | one of them is chosen at random | B | nondet | 要允許好幾個正確答案，現在一組輸入只有一個結果 |
| S59 | 有分組時，每一組各選一位主持人 | [C7](https://cal.com/help/event-types/round-robin) | one host from every group will be selected | B | nested-quant、lookup | 每一組裡「剛好一位」 |
| S60 | 私人連結有效到選定日期（UTC）結束 | [C8](https://cal.com/help/event-types/private-links) | The URL remains valid through the end of the selected date in UTC | A | time | 日期記成 UTC 午夜，now 小於它加 P1D；UTC 的一天固定長度，不需要日曆 |
| S61 | 私人連結用完次數就失效 | [C8](https://cal.com/help/event-types/private-links) | stops working when its usage limit is reached | A | operation、formula | 次數加一、到上限就拒絕 |
| S62 | 關掉私人連結功能會移除全部連結，不能復原 | [C8](https://cal.com/help/event-types/private-links) | removes all of the Link's private URLs | B | list-edit | 清空一份清單 |
| S63 | 重複、已報名或無效的 email 略過，不寄邀請 | [C13](https://cal.com/help/events/manage-guests) | Duplicate, already-registered, and invalid addresses are skipped | P | text-op、nested-quant、list-edit | 已報名用 exists 寫得出來；email 格式、這一批裡面的重複和新增邀請寫不出來 |
| S64 | 邀請重寄要間隔一小時 | [C13](https://cal.com/help/events/manage-guests) | You can resend an invitation after a one-hour cooldown | A | operation、time | now ≥ lastSent + PT1H |
| S65 | 可以把候補的人升為正取，即使超過名額 | [C13](https://cal.com/help/events/manage-guests) | This is allowed to go over capacity | A | operation | 這個操作沒有名額的條件，效果是改狀態 |
| S66 | 關掉名額上限時清空候補名單 | [C14](https://cal.com/help/events/registration-and-capacity) | Turning capacity off clears the waitlist | B | list-edit | 清空一份清單 |
| S67 | 群發部分失敗後重試時，已收到的人不會再收到 | [C13](https://cal.com/help/events/manage-guests) | Guests who already got it don't get a second copy | P | failure、side-effect | 用「已送出」欄位篩選寫得出來；寄送一半失敗、寄出但沒有記到的情形寫不出來 |
| S68 | 報到從活動開始前 12 小時開到結束後 12 小時 | [C13](https://cal.com/help/events/manage-guests) | Check-in opens 12 hours before the event starts and closes 12 hours after it ends | A | operation、time | 時間點加減固定長度 |
| S69 | 過去、已取消、已拒絕的預約不能改；最短改期時間不限制主辦人 | [C15](https://cal.com/help/bookings/manage-a-booking) | The event's minimum reschedule notice applies to everyone except the organizer | A | operation、time、lifecycle | 狀態、時間和角色的條件 |
| S70 | 更新時帶上次讀到的 ETag；中間被別人改過就回 412，不寫入 | [GV](https://developers.google.com/workspace/calendar/api/guides/version-resources) | Otherwise, you will get a 412 (Precondition failed) response code | A | operation | 比較兩個代號，失敗的結果不改資料 |
| S71 | 同步代號失效時回 410，用戶端要清掉本機資料，重新完整同步 | [GS](https://developers.google.com/workspace/calendar/api/guides/sync) | This should trigger a full wipe of the client’s store | P | flow-data、list-edit | 410 的結果寫得出來；清空、逐頁重抓之後和伺服器一致寫不出來 |

### 訂閱計費

| 編號 | Rule | 來源 | 原文 | 分類 | 代碼 | 理由 |
| --- | --- | --- | --- | --- | --- | --- |
| S72 | 月繳的計費日是 31 日時，沒有 31 日的月份在最後一天計費 | [ST1](https://docs.stripe.com/billing/subscriptions/billing-cycle) | If a month has less than 31 days, the subscription renews on the last day of that month | P | calendar | 年、月、日拆成整數時算得出當月哪一天，實際求值過；換回時間點、一個月後是何時寫不出來 |
| S73 | 週繳每週在同一個星期幾計費 | [ST1](https://docs.stripe.com/billing/subscriptions/billing-cycle) | bills every Friday thereafter | A | formula、time | UTC 計算時每期固定加 P7D |
| S74 | 計費日的時間用 UTC 計算，當地下午 5 點會記成 UTC 晚上 10 點 | [ST1](https://docs.stripe.com/billing/subscriptions/billing-cycle) | The billing cycle anchor uses Coordinated Universal Time (UTC) | B | calendar | 當地時間換成 UTC |
| S75 | 第一張完整帳單一定在建立訂閱或試用結束後的一個計費週期內 | [ST1](https://docs.stripe.com/billing/subscriptions/billing-cycle) | always falls within one billing period from the creation of the subscription | B | calendar、sequence | 週期是幾個月，要在一串計費日裡找第一個 |
| S76 | 中途換方案時，退回舊方案沒用完的部分，收新方案剩下的部分，精確到秒 | [ST2](https://docs.stripe.com/billing/subscriptions/prorations) | the customer is billed an additional 5 USD | A | formula、time | 剩餘時間除以整期時間再乘價差；實際求值過（10 換 20，過半時收 5） |
| S77 | 一般計費模式照目前的價格算退款，彈性模式照上次收費的價格 | [ST2](https://docs.stripe.com/billing/subscriptions/prorations) | creates a credit proration based on the last price billed for the subscription item | P | history | 兩種模式各用哪個價格寫得出來；「上次收費的價格」要從帳單紀錄找 |
| S78 | 折扣不再套用到按比例計費的項目 | [ST2](https://docs.stripe.com/billing/subscriptions/prorations) | no additional discounts are applied to the proration line items themselves | A | formula | sum 加 where；實際求值過 |
| S79 | 第一筆款項 23 小時內沒付，訂閱變成過期，帳單作廢 | [ST3](https://docs.stripe.com/billing/subscriptions/overview) | the subscription updates to incomplete_expired and the invoice becomes void | A | lifecycle、time | 環境事件加條件 |
| S80 | 續訂扣款失敗變成逾期；重試結束後依設定維持逾期、變成未付或取消 | [ST3](https://docs.stripe.com/billing/subscriptions/overview) | determine whether the subscription remains past_due or changes to unpaid or canceled | A | lifecycle、table | 狀態和設定決定事件 |
| S81 | 未付狀態停止扣款，但每期照樣產生草稿帳單 | [ST3](https://docs.stripe.com/billing/subscriptions/overview) | The subscription continues to generate invoices each billing period, which remain in draft status | P | list-edit | 停止扣款寫得出來；每期新增一張帳單寫不出來 |
| S82 | 已取消是最終狀態，不能再改 | [ST3](https://docs.stripe.com/billing/subscriptions/overview) | This is a terminal state that can’t be updated | A | lifecycle | final 狀態 |
| S83 | 設定期末取消後，到期末之前都可以恢復 | [ST5](https://docs.stripe.com/billing/subscriptions/cancel) | You can reactivate the subscription at any time up to the end of the period | A | operation、time、lifecycle | 條件是 now 早於期末 |
| S84 | 暫停收款時訂閱狀態不變，產生的帳單依設定留成草稿、標成收不到或作廢 | [ST6](https://docs.stripe.com/billing/subscriptions/pause-payment) | the subscription’s status remains unchanged | A | operation、table | 不列進 changes 就是不變；三種設定對三種帳單狀態 |
| S85 | 試用結束而沒有付款方式時，依設定開帳單、取消或暫停 | [ST4](https://docs.stripe.com/billing/subscriptions/trials) | Pauses the subscription until you resume it | A | table、lifecycle | 三種設定對三種結果 |
| S86 | 試用快結束的通知預設在結束前 3 天；試用比這短就立刻送 | [ST4](https://docs.stripe.com/billing/subscriptions/trials) | If the trial is shorter than the configured interval, it triggers immediately | A | formula、time | max(試用開始, 結束 − P3D) |
| S87 | 排程裡，一個階段的結束時間要等於下一個階段的開始時間 | [ST7](https://docs.stripe.com/billing/subscriptions/subscription-schedules) | has to be the start_date for the next phase | P | order | 每一筆另外加一個指向下一筆的 ref 時，相等寫得出來；下一筆由順序決定，這個 ref 指得對不對檢查不了 |
| S88 | 階段和整個排程都有設定時，用階段的 | [ST7](https://docs.stripe.com/billing/subscriptions/subscription-schedules) | the phase attribute overrides the schedule attribute | A | formula | 同「服務的政策優先」 |
| S89 | 階段結束後，屬性維持原樣，除非下一個階段有改 | [ST7](https://docs.stripe.com/billing/subscriptions/subscription-schedules) | After the phase ends, attributes remain the same unless the next phase modifies them | A | operation | 一次轉換的 effect：下一階段有設就用它，沒有就用目前的值 |

### 請假和工作日

| 編號 | Rule | 來源 | 原文 | 分類 | 代碼 | 理由 |
| --- | --- | --- | --- | --- | --- | --- |
| S90 | 法定特休是每週工作天數乘以 5.6，最多 28 天 | [U1](https://www.gov.uk/holiday-entitlement-rights/entitlement) | Statutory paid holiday entitlement is limited to 28 days | A | formula | min(天數 × 5.6, 28)；實際求值過 |
| S91 | 員工請假要提前的天數，至少是請假天數的兩倍加 1 天 | [U2](https://www.gov.uk/holiday-entitlement-rights/booking-time-off) | at least twice as long as the amount of leave a worker wants to take, plus 1 day | A | formula | 天數是整數 |
| S92 | 雇主拒絕休假要提前的天數，是請假天數加 1 天 | [U2](https://www.gov.uk/holiday-entitlement-rights/booking-time-off) | they must give as much notice as the amount of leave requested, plus 1 day | A | formula、operation | 同上 |
| S93 | 合約對提前通知另有規定時照合約 | [U2](https://www.gov.uk/holiday-entitlement-rights/booking-time-off) | what’s in the contract will apply | A | formula | 有沒有另外規定的 boolean 加 if |
| S94 | 雇主可以拒絕某個時間，但不能讓員工一直休不到 | [U2](https://www.gov.uk/holiday-entitlement-rights/booking-time-off) | they cannot refuse to let workers take the leave at all | B | flow-data | 要看整個年度的一連串申請 |
| S95 | FMLA 資格：任職滿 12 個月，請假前 12 個月工作滿 1,250 小時，75 英里內至少 50 名員工 | [F](https://www.dol.gov/agencies/whd/fact-sheets/28-fmla) | at least 1,250 hours of service with the employer during the 12 months before their FMLA leave starts | P | calendar | 時數加總和人數寫得出來；往前推 12 個月寫不出來 |
| S96 | FMLA 在任一個 12 個月期間最多 12 個工作週 | [F](https://www.dol.gov/agencies/whd/fact-sheets/28-fmla) | Up to 12 workweeks of leave in a 12-month period | P | calendar | 期間起點當成輸入時，加總和上限寫得出來；12 個月的期間寫不出來 |
| S97 | 每週工時不同的員工，每週可用的 FMLA 時數等於自己平常的每週工時，用 12 週 | [F](https://www.dol.gov/agencies/whd/fact-sheets/28-fmla) | she may use up to 32 hours of FMLA leave a week for 12 weeks | A | formula | 每週工時乘以 12 |

## 來源

2026-12-22 讀取。

| 代號 | 文件 | 引用的規則數 |
| --- | --- | --- |
| R | [RFC 5545 iCalendar](https://www.rfc-editor.org/rfc/rfc5545) | 21 |
| K | [RFC 7529 非公曆的重複規則（SKIP）](https://www.rfc-editor.org/rfc/rfc7529) | 2 |
| GE | [Google Calendar API：日曆和事件](https://developers.google.com/workspace/calendar/api/concepts/events-calendars) | 1 |
| GR | [Google Calendar API：重複事件](https://developers.google.com/workspace/calendar/api/guides/recurringevents) | 1 |
| GV | [Google Calendar API：版本和 ETag](https://developers.google.com/workspace/calendar/api/guides/version-resources) | 1 |
| GS | [Google Calendar API：增量同步](https://developers.google.com/workspace/calendar/api/guides/sync) | 1 |
| C1 | [Cal.com：使用者的預約上限](https://cal.com/help/event-types/user-booking-limits) | 2 |
| C2 | [Cal.com：座位](https://cal.com/help/event-types/offer-seats) | 3 |
| C3 | [Cal.com：預約者的有效預約上限](https://cal.com/help/event-types/booker-active-booking-limit) | 2 |
| C4 | [Cal.com：緩衝時間](https://cal.com/help/event-types/event-buffer) | 1 |
| C5 | [Cal.com：可預約多久以後](https://cal.com/help/event-types/limit-future-bookings) | 1 |
| C6 | [Cal.com：最短提前時間](https://cal.com/help/event-types/min-notice) | 2 |
| C7 | [Cal.com：輪流分派](https://cal.com/help/event-types/round-robin) | 5 |
| C8 | [Cal.com：私人連結](https://cal.com/help/event-types/private-links) | 3 |
| C9 | [Cal.com：需要確認](https://cal.com/help/event-types/how-to-requires) | 3 |
| C10 | [Cal.com：限制時段](https://cal.com/help/event-types/restriction-schedule) | 2 |
| C11 | [Cal.com：休假](https://cal.com/help/availabilities/out-of-office) | 1 |
| C12 | [Cal.com：假日](https://cal.com/help/availabilities/holidays) | 3 |
| C13 | [Cal.com：來賓和候補](https://cal.com/help/events/manage-guests) | 5 |
| C14 | [Cal.com：報名和名額](https://cal.com/help/events/registration-and-capacity) | 1 |
| C15 | [Cal.com：管理預約](https://cal.com/help/bookings/manage-a-booking) | 1 |
| C16 | [Cal.com：不受限制代訂](https://cal.com/help/bookings/book-any-time) | 2 |
| C17 | [Cal.com API：暫時保留時段](https://cal.com/docs/api-reference/v2/slots/reserve-a-slot) | 1 |
| M1 | [Microsoft Bookings：業務規則](https://learn.microsoft.com/en-us/graph/bookingsbusiness-business-rules) | 4 |
| M2 | [Microsoft Bookings：排程政策](https://learn.microsoft.com/en-us/microsoft-365/bookings/set-scheduling-policies) | 2 |
| ST1 | [Stripe：計費週期](https://docs.stripe.com/billing/subscriptions/billing-cycle) | 4 |
| ST2 | [Stripe：按比例計費](https://docs.stripe.com/billing/subscriptions/prorations) | 3 |
| ST3 | [Stripe：訂閱的狀態](https://docs.stripe.com/billing/subscriptions/overview) | 4 |
| ST4 | [Stripe：試用](https://docs.stripe.com/billing/subscriptions/trials) | 2 |
| ST5 | [Stripe：取消](https://docs.stripe.com/billing/subscriptions/cancel) | 1 |
| ST6 | [Stripe：暫停收款](https://docs.stripe.com/billing/subscriptions/pause-payment) | 1 |
| ST7 | [Stripe：訂閱排程](https://docs.stripe.com/billing/subscriptions/subscription-schedules) | 3 |
| U1 | [英國政府：特休天數](https://www.gov.uk/holiday-entitlement-rights/entitlement) | 1 |
| U2 | [英國政府：請休假](https://www.gov.uk/holiday-entitlement-rights/booking-time-off) | 4 |
| F | [美國勞工部：FMLA 說明 #28](https://www.dol.gov/agencies/whd/fact-sheets/28-fmla) | 3 |

## 限制

- 收集時刻意涵蓋 brief 列的各種類型，不是隨機抽樣；比例只能說明哪些缺口確實存在，不能當成這個領域的實際比例。Cal.com 占 38 條、Stripe 占 18 條、RFC 5545 占 21 條，其他來源比較少。沒有台灣的勞動法規。
- 分類由同一個 agent 判斷，沒有獨立複核。全部寫完後重看一次，改了 2 條：保留時段從 `concurrency` 改成 `list-edit`（原文沒有寫兩人同時搶的情形），排程階段相接從 B 改成 P（加上指向下一筆的 ref 就寫得出相等）。
- 用現有的 `bedrock/expression` 實際求值的只有 9 種寫法：時段衝突加緩衝、間隔、按比例計費、月底日、整串移動、折扣排除、特休上限、選主持人、`P7D`。其他的 A 是讀文件判斷的；操作、決策表和 Lifecycle 沒有建成節點跑過 validate。
- 引用用腳本和下載的頁面比對過，全部找得到，都在 25 個英文字以內（「25 字」照英文字數算）。網頁和產品會改，之後引用要重新確認。
- 「任兩筆不重疊」照盤點的判準算 `nested-quant`。另一種寫法是加一個任意時間點，檢查那個時間點最多一筆，不需要巢狀量詞；求值過，選到重疊的時間點才會發現錯誤，所以例子列要刻意挑時間點，當成性質時要靠抽樣或證明。設計 `nested-quant` 時值得一起評估。
- 三條「移除」或「清空」（S53、S62、S66）改用狀態欄位就能用 `map` 寫出來。這裡照原文的「移除」算 `list-edit`。
- 並行只有一條相關（S70），而且文件用版本代號處理，現有格式寫得出來。預約服務的公開文件沒有說明兩人同時搶同一個時段時怎麼處理，所以這份資料不能用來判斷 `concurrency` 需不需要。
