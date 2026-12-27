# Backlog：第一版不做的項目

[← 索引](README.md)

這裡集中記錄討論中決定「第一版不做、之後再考慮」的項目（D100）。每項註明來源決策和章節；之後新的延後項目也要加進來。最後一節另外列出已經決定不做的項目，它們不是 backlog。

## 1. Design System

| 項目 | 來源 |
| --- | --- |
| 套件之後再加的內容：草圖 widget 的對應建議、版面範本、widget 使用指南、第三方授權清單 | D34，[13](domains/13-design-system.md) §3.2 |
| 用 Git LFS 存放 Design System 套件 | D42，[13](domains/13-design-system.md) §2 |
| 專用的預覽主機名稱，讓套件預覽跑在另一個 site | D101，[13](domains/13-design-system.md) §5 |
| 從 npm registry 直接安裝 Design System 套件 | D41，[13](domains/13-design-system.md) §2 |

## 2. i18n

| 項目 | 來源 |
| --- | --- |
| 外部唯讀的字典來源，例如公司自己的字串平台 | D45，B13，[15](domains/15-i18n.md) §7 |
| key 層級的說明或字數上限 | [15](domains/15-i18n.md) §2、§10 |

## 3. API 契約

| 項目 | 來源 |
| --- | --- |
| 程式碼優先的 OpenAPI 外部來源（由後端程式碼產生） | D79，open-questions D7，[16](domains/16-api-contract.md) |
| 其他協定：AsyncAPI、GraphQL SDL、protobuf | D80，[16](domains/16-api-contract.md) |

## 4. 草圖和正式 UI

| 項目 | 來源 |
| --- | --- |
| 人直接在草圖畫布上編輯（畫布產生 patch） | D9，[12](domains/12-wireframes.md) §2 |
| 從草圖切一部分出來，變成新的正式 View | D94，[12](domains/12-wireframes.md) §3.1 |
| 退回草圖：把正式 View 改回 `exploration` | D94，[12](domains/12-wireframes.md) §3.1 |
| 依 widget 事件的 payload 條件分流的轉場 | D105，[14](domains/14-ui-spec.md) §2.1 |
| View 嵌入另一個 View（例如把全域指令面板嵌進每一頁） | D107，[14](domains/14-ui-spec.md) §2.2 |
| 證據擴充到語意規格，例如擷取 Scenario 對應的 Flow 畫面 | D114，[14](domains/14-ui-spec.md) §5 |
| 自動比對渲染證據和 View 引用的實際產品截圖 | D137，[20](cross-cutting/20-storage-identity.md) §8 |
| 自動擷取正式證據，例如變更集標成可以審查時補齊缺少的證據 | D170，[14](domains/14-ui-spec.md) §4 |

## 5. 儲存、模組和範例資料

| 項目 | 來源 |
| --- | --- |
| 永久清除已軟刪除、沒有引用的資源（保留墓碑），包括沒有引用的 Asset | D97、D115，[20](cross-cutting/20-storage-identity.md) §4、§8 |
| 清除停用模組的資料（軟刪除它的所有資源） | D82，[02](02-domain-map.md) |
| 範例資料互相引用（例如訂單資料引用使用者資料） | D114，[19](domains/19-test-cases.md) §7 |
| 多語系的範例資料 | D114，[19](domains/19-test-cases.md) §7 |

## 6. 變更集和 Git

| 項目 | 來源 |
| --- | --- |
| 變更集疊加：主題 B 建立在尚未 merge 的主題 A 之上 | [23](cross-cutting/23-git-team-server.md) §3 |
| 「開 PR 由平台 merge」的退回模式 | D24，[23](cross-cutting/23-git-team-server.md) §1 |
| signed commits：用 SSH 金鑰簽 merge commit | [23](cross-cutting/23-git-team-server.md) §9 |
| 在 Workbench 和 API 顯示最近一次 fetch 的時間，和專案正在等什麼（哪個鎖、哪一次 fetch）；在那之前看伺服器的日誌 | D544，[23](cross-cutting/23-git-team-server.md) §2 |
| 匯入有 passphrase 的 SSH 私鑰 | D27，[23](cross-cutting/23-git-team-server.md) §7 |
| GitHub App：用 installation token 存取 repo（原本決定不做，2026-11-20 改列 backlog） | D119，[23](cross-cutting/23-git-team-server.md) §7 |
| 專案 clone 之後更換遠端 URL | D203，[23](cross-cutting/23-git-team-server.md) §2 |
| 採用外來的變更集備份（檢視內容、決定寫入者） | D209，[23](cross-cutting/23-git-team-server.md) §3 |
| 限制 G0 和 fetch 可以連線的主機（平台設定的允許清單） | D205，[23](cross-cutting/23-git-team-server.md) §2 |
| 操作紀錄和平台 audit log 的保存期限 | D207，[22](cross-cutting/22-access-approval.md) §4 |

## 7. 權限

| 項目 | 來源 |
| --- | --- |
| 服務帳號（不屬於任何人的 token） | D85，[22](cross-cutting/22-access-approval.md) §1 |
| 職責的範圍限制：限定目標分支或 ~~Partition~~ 應用、服務（2026-12-19 由 D475 修訂） | D122、D475，[22](cross-cutting/22-access-approval.md) §1.1 |
| token 移交：成員離開時把 token 轉給別人 | [22](cross-cutting/22-access-approval.md) §1（D85 討論時決定） |

## 8. Release 快照

| 項目 | 來源 |
| --- | --- |
| 向下相容的讀取、Workbench 的歷史模式、讀取工具的 `ref` 參數 | D60，[28](cross-cutting/28-release-snapshot.md) §2 |
| release 之間的語意 diff | D60，[28](cross-cutting/28-release-snapshot.md) §2 |

## 9. 部署和發佈

| 項目 | 來源 |
| --- | --- |
| 不含 Chromium 的精簡映像（`-slim` tag） | D96，[25](cross-cutting/25-deployment.md) §3 |
| 高可用：多個實例同時運作 | D120，[29](cross-cutting/29-platform-accounts.md) §5 |
| 使用 `@deviltea/specdesk` 這個 scoped 套件名稱 | D88，[26](cross-cutting/26-packaging-migration.md) §4 |

## 10. 平台和帳號

| 項目 | 來源 |
| --- | --- |
| 平台和專案之間的中間層（部門、群組） | D117，[29](cross-cutting/29-platform-accounts.md) §1 |
| OIDC、LDAP 登入 | D118，[29](cross-cutting/29-platform-accounts.md) §3 |
| MFA | D118，[29](cross-cutting/29-platform-accounts.md) §3 |
| MCP client 透過 MCP 的 OAuth 授權取得權限，不必手動貼 token | D118，[29](cross-cutting/29-platform-accounts.md) §3 |
| 依 OIDC 的 groups 自動對應專案成員；SCIM 帳號同步 | D118，[29](cross-cutting/29-platform-accounts.md) §3 |
| 多久沒有重新登入就停用 token | D118，[29](cross-cutting/29-platform-accounts.md) §3 |
| 在 Workbench 修改平台設定 | D121，[29](cross-cutting/29-platform-accounts.md) §4 |
| Workbench 收件匣以外的通知管道：Email、webhook、Slack | D150，[27](cross-cutting/27-review.md) §5 |

## 11. 語意規格、Lifecycle 和結構化內文

| 項目 | 來源 |
| --- | --- |
| ~~編譯成 merifold Config 的 Lifecycle 專用撰寫格式（長期研究）~~ 2026-12-07 由 D323 取代：Lifecycle 直接存 specdesk 自己的格式，分析時編譯成 Config | D262、D323，[11](domains/11-semantic-spec.md) §7.2 |
| ~~跨 Rule 的決策組合（一張決策表呼叫另一張）；在那之前 Rule 的決策內容是一張表~~ 2026-12-18 依 D463、D468 排進計畫（D473）：同一個操作的 condition、permission Rule 照結果的順序合成（D463 第 (3) 點）；公式、Predicate 和決策表的輸入欄可以引用決策表的輸出 `{ output }`（D468 第 (2) 點） | D326、D463、D468、D473，[11](domains/11-semantic-spec.md) §7.4、§8 |
| 名詞和資料的實體、關係和 aggregate 邊界（`ref`、`forall`）：等 dogfood 出現「跨 aggregate、又必須在規格裡寫明」的 invariant 時再加；在那之前單一 aggregate 內用 record 的 list，跨 aggregate 的檢查由組合層逐張切成 aggregate 求值。2026-12-08 依 D345：W-03 之後先做 spike（S-01），研究跨 aggregate 的 `ref`、`forall` 和外層引用，結果可能提前 D313 的時機，由 owner 決定。2026-12-15 依 D420：S-01 之後 D313 不變，時機照舊等 dogfood；單一 list 的「每一筆」「至少一筆」寫成筆數和 0 的比較，寫進 skill。2026-12-18 依 D467 排進計畫（D473）：list 的識別欄位 `identity`、`ref` 欄位、`forall`、`exists`、`count(list, where)`，list 維持平的，證據層級照實標；不再等 dogfood | D313、D345、D420、D467、D473，[26](cross-cutting/26-packaging-migration.md) §8.1 第 6 題 |
| 時間和次數的結構化表示（例如逾時、重試上限寫成有型別的值，能拿來求值或檢查）；在那之前照 D243 一律用具名事件代表結果（例如「已逾時」「已到重試上限」）。2026-12-08 依 D345：W-03 之後的 spike（S-01）研究 Lifecycle 的有限資料變數（列舉、有上限的計數器）；時間仍用事件表示，不做 timed automata；結果可能修訂 D243，由 owner 決定。2026-12-15 依 D416、D417：上限是固定小數字的次數可以寫成計數器 member，不需要結構化的值；依 D419：專用的計數器語法等 dogfood 出現好幾份這種寫法的 Lifecycle、手寫的摩擦真的造成困擾再決定。時間照舊用具名事件。2026-12-17 依 D451：試寫 token 時效期寫成整數名詞、到期寫成事件，寫得出來，照舊；等 dogfood 真的需要日期運算再談。2026-12-18 依 D465 排進計畫（D473）：時間有 `duration`、`instant` 型別，效期寫成 `duration`，到期照舊是具名的環境事件，條件寫 `now ≥ expiresAt`；月曆運算和時區照舊不做；次數照 D416。2026-12-27 依 D562 修訂（還沒實作）：次數和時間預設寫成名詞，由狀態模型檢查（[17](domains/17-state-model.md) §8.4），具名事件和計數器 member 照舊能用，專用的計數器語法不做 | D243、D345、D416、D417、D419、D451、D465、D473、D562，[11](domains/11-semantic-spec.md) §7.5「次數和時間」；owner 在 2026-12-07 決定 W-03 不處理（[plan/phase-1](../plan/phase-1.md)「W-03：結構化內文」） |
| ~~可量測的非功能需求格式（指標、門檻、量測條件寫成結構化內容）；在那之前非功能需求寫成 Rule，驗證依據是「其他、人接受」~~ 2026-12-18 依 D471：不加新格式，指標寫成名詞、門檻寫成常數公式、要求寫成 Rule 的 Predicate、門檻之間的一致性寫成性質，寫進 skill；實測照舊是「其他、人接受」，接上測試結果是下面「測試實際執行的結果接回規格」那一項 | D264、D267、D471，[11](domains/11-semantic-spec.md) §2、§6；owner 在 2026-12-07 決定 W-03 不處理 |
| 測試實際執行的結果接回規格（例如把測試結果對應回 Rule~~、Clause~~ 的驗證依據），在之後的階段和測試案例模組（19 章）一起考慮。這一項和 §12 的「測試執行管理」（D90，已決定不做）重疊：要做時先修訂 D90 | D90，[19](domains/19-test-cases.md) §6；owner 在 2026-12-07 決定 W-03 不處理、列進 backlog |
| Operation Contract：操作的前置條件、後置條件和 frame condition（操作沒改到的部分維持不變）重用 Predicate，Lifecycle 的事件和 pure function、API 共用同一份契約（研究）。2026-12-14 依 D406 定了方向（不是定案）：等 W-06 那一小塊寫完，看有沒有現有寫法表達不了的實例再決定做不做；開工時的第一個候選是「事件宣告會改哪些名詞」。2026-12-17 依 D451：試寫 token 時出現了實例，「事件宣告會改哪些名詞」和「建立」的錨點排進第 2 階段的設計（[plan/phase-2](../plan/phase-2.md)），其餘照舊待研究。2026-12-17 依 D455：後置條件（模型從 before 和事件算出 actual，在 Scenario 裡和 expected 比對）也納入 P2-15 的設計，格式照 D406 (2) 的方向在設計時定；Lifecycle 的事件和 pure function、API 共用同一份契約等其餘的部分照舊待研究。2026-12-18 依 D463、D464 排進計畫（D473）：Operation Contract 改成語意操作（參數、有順序的結果、各結果的 `changes`、觸發的事件），前置條件、權限、後置條件和 invariant 寫成錨在操作上的 Rule，API operation 宣告它實現的語意操作；P2-15、P2-16 移出第 2 階段 | D406、D451、D455、D463、D464、D473，[26](cross-cutting/26-packaging-migration.md) §7.2、§7.4；owner 在 2026-12-07 決定 W-03 不處理 |
| ~~兩條 Rule 對同一件事結論不同的比對：怎麼認定兩條 Rule 在講同一件事還沒有答案；等 W-06 那一小塊和之後的重寫出現真的案例，再照案例設計~~ 2026-12-18 依 D464 第 (2) 點排進計畫（D473）：同一個操作、同一個結果對同一個名詞的兩個 `effect`，和 `effect` 對同一個結果的 invariant，是結構上認得出來的同一件事，不同時是已知矛盾；同一個名詞只能有一個 `definedBy`（D468）；兩條 Rule 給出同一個操作不同的失敗結果照順序合成，列成資訊（D463） | D408、D463、D464、D468、D473 |
| 符號表示（例如 BDD）處理大模型、大表的檢查；遇到超過預算的大模型再研究。增量檢查和跨變更集快取是實作時的工程改進，不在這裡 | D345，[11](domains/11-semantic-spec.md) §7.2 |
| 〔待討論〕決策表分支沒有例子列命中時，依分支的條件產生會命中它的候選輸入（建議的例子列，預期值留給作者照需求填）。2026-12-19 owner 決定範例目標的報告先不附，只指出目標；之後要做再設計 | D455，[11](domains/11-semantic-spec.md) §6「範例的目標、命中和斷言」 |

## 12. 已決定不做（不是 backlog）

這些項目討論後決定不做，原因寫在來源章節。除非前提改變，否則不再列入規劃。

| 項目 | 來源 |
| --- | --- |
| 呼叫平台 API、使用 webhook、交給平台的 PR／MR merge | D22，[23](cross-cutting/23-git-team-server.md) §1 |
| Proposal | D63，[22](cross-cutting/22-access-approval.md) §5 |
| 「複製元件到產品」的指令 | D39，[13](domains/13-design-system.md) |
| 內嵌 x18n | D44，[15](domains/15-i18n.md) §8 |
| 檔案形式的交接 bundle | D78，[18](domains/18-handoff.md) |
| 測試執行管理：結果匯入、測試回合、手動執行紀錄、不穩定的測試 | D90，[19](domains/19-test-cases.md) §6 |
| mock server | D91，[19](domains/19-test-cases.md) §4 |
| 快照裡嵌入 Design System 套件做即時渲染 | D60，[28](cross-cutting/28-release-snapshot.md) §2 |
| 需要長期維護的 reusable CI action（只提供範例設定） | D98，[28](cross-cutting/28-release-snapshot.md) §5 |
| Variant 同時繼承多個父節點 | D108，[14](domains/14-ui-spec.md) §2.2 |
| 會看資料的 model checking（data-aware model checking）。2026-12-08 依 D345：W-03 之後的 spike（S-01）研究有限資料變數和 guard 抽象，結果可能修訂 D263，由 owner 決定；在那之前照舊不做。2026-12-13 依 D396：guard 抽象不等 spike，排進計畫補做（W-05），做在 specdesk 的整合層、資料不進模型；spike 只剩有限資料變數。2026-12-14 依 D405：D263 那一句改寫成「Lifecycle 的模型不含資料，guard 抽象是模型外的一層」。2026-12-15 依 D419：S-01 之後照舊不做；有上限的計數器寫成 member，是狀態不是資料（D416）。2026-12-22 依 D501 改成做，2026-12-27 定案（D553–D563）：排在 [plan/state-model](../plan/state-model.md)，還沒實作 | D263、D345、D396、D405、D416、D419、D501、D553–D563，[11](domains/11-semantic-spec.md) §7.4 |
