# M6：整合和品質驗證

狀態：M6 的本機實作和驗證已完成；沒有 release 授權。套件仍然是私有的
0.0.0。所有 R0 API 都已實作，設定好的完整原始碼 mutation 門檻已經通過。

## 指令

從 repo root：

```sh
pnpm check
pnpm --filter @deviltea/verdifold build
pnpm --filter @deviltea/verdifold test:package
pnpm --filter @deviltea/verdifold benchmark
pnpm --filter @deviltea/verdifold test:mutation
```

把 `VERDIFOLD_NODE22` 設成另一個 Node 22 執行檔、
`VERDIFOLD_CHROMIUM` 設成 Chromium 執行檔，就會另外用同一個打包成品
測試這兩個 runtime。套件 smoke 指令把實際的本機 tarball 解開到隔離的使用端，
驗證 exports、runtime 行為、TypeScript 6 的正向和反向契約、publint、
瀏覽器打包和 tree-shaking。它不發布，也不連線到 npm。
沒有提供執行檔時，會明確略過 Chromium 的執行。

Stryker 使用另外的套件設定、所有 runtime 原始碼檔案、每個測試各自的覆蓋，
以及既有的 90% break 門檻。報告寫在套件目錄底下的 `reports/mutation/`。
不要降低門檻或排除原始碼檔案來掩蓋存活的行為 mutant。

## 2026-12-06 收集的證據

- 原本的 M5 workspace 檢查：47 個檔案、651 個測試，零個型別錯誤，
  workspace branch 覆蓋率 94.52%，所有既有的打包使用端檢查都通過。
- 加入數值和 enum 混合的差分範例：64 個產生的圖，每個圖窮舉八種原始輸入
  組合。驗證結果和 invalid 的 witness 都和獨立的有限 oracle 比較；
  valid 的實例另外檢查求值、trace 等價、路徑和量化的 assertion。
- 共用的帶正負號 formula memoization 避免重複的 formula DAG 節點被指數地
  重新展開。它只在分支內有效；失敗的選項不會污染它的兄弟分支。每個略過的
  重複項目，在邏輯上都由已經選定的帶正負號目標蘊含。極性相反就是立即的矛盾。
  work 預算仍然適用於這些複本。
- 這解決了一個實際的回歸 fixture：四個值的數值輸入值域，加上兩個值的
  enum 輸入和一個收窄的子 call，讓存在 assertion 用完預設的 solver 預算。
  同樣的預算現在對全部 64 個產生的範例都給出確定的答案。
- 這次修改之後用 Z3 獨立重新檢查：1,500 個查詢，162 個 SAT witness 重播成功，
  1,338 個 UNSAT，零個不一致，零個 unknown。
- 最後的 workspace 檢查：48 個檔案、658 個測試，零個型別錯誤，workspace
  branch 覆蓋率 94.59%，所有既有的打包使用端檢查都通過。Vitest 把 Stryker
  的暫時 sandbox 排除在測試搜尋和覆蓋之外，沒有排除正式程式碼。
- 套件本身的測試：11 個檔案、138 個通過；typecheck 和限定範圍的 lint 通過。
  有型別的已驗證快照現在除了 runtime 凍結之外，型別上也是深層唯讀。
  無效的 JavaScript 路徑選項會被明確拒絕。
- 確切的 tarball 在 Node 24.20.0 和 Node 22.22.1、TypeScript 6、publint 和
  headless Chromium 153.0.8010.12 都通過。Vite ES2022 的完整 API 使用端輸出
  48,988 位元組 / gzip 16,159 位元組；只 import schema 是 2,630 / 1,242 位元組。
  只用 schema 的輸出裡沒有 solver 和分析診斷的哨兵值。
  這些是使用端打包後的大小，不是原始 npm tarball 的大小。

## 效能和資源檢查

在開發用的 VM（Ryzen 5 3600、10 個虛擬 CPU、Node 24.20.0）上量測，
暖機一次後量五次樣本（最大的十進位案例量三次）。
量測時同時在跑 mutation testing；時間描述的是觀察到的工作量，
不是隔離的正式環境保證，也不是受控的加速比較。

| 工作量 | 中位數 ms | 結果 |
| --- | ---: | --- |
| 建立 10 個 branch 的重新匯合鏈 | 1.285 | valid |
| 建立 100 個 branch 的重新匯合鏈 | 8.781 | valid |
| 建立 1,000 個 branch 的重新匯合鏈 | 57.578 | valid |
| 求值 1,000 個 branch 的鏈 | 3.415 | successful |
| Trace 1,000 個 branch 的鏈 | 3.048 | complete，3,005 個事件 |
| 最後一個節點的可達性 | 15.230 | reachable |
| 列舉鏈的路徑（上限 100） | 12.019 | incomplete，回傳 99 條（work 上限） |
| 在 call 鏈裡建立 500 個兄弟 definition | 36.380 | valid |
| 求值 500 個 call 的鏈 | 3.951 | successful |
| 建立密集的十進位區間，尺度 10,000 | 212.030 | valid |
| 在同一個區間 assert 為正 | 267.253 | satisfied |
| 建立密集區間，尺度 500,000 | 3.096 | unverified |

所有時間都和工作量有關。重新匯合的鏈在結構上有指數多條路徑，
但檢查完整性時不會列舉它們。預設的 solver 和 lowering 上限是 work 預算，
不是牆上時間的期限。快照巢狀超過 256 層時回傳 unverified；路徑列舉
回傳部分結果；trace 截斷不改變求值。

## Mutation 門檻的歷程

第一次完整原始碼的 mutation 執行使用 M5 的原始碼和 131 個測試，在加入
M6 的回歸測試之前開始。它找到 3,713 個 mutant，
花了 15 分 43 秒，mutation 分數 **76.86%**（有覆蓋的部分 78.45%）：
2,806 個 killed、37 個 timeout、781 個存活、75 個沒有覆蓋、14 個 runtime 錯誤。
90% 門檻沒有通過。存活和沒有覆蓋的 mutant 最多的幾組是
structure（172）、analysis（163）、lowering（100）、shape（97）和
evaluation（70）。這些是處理的優先順序，不一定代表不同的 bug。
基準的 JSON 報告保存在開發 VM 的
`/tmp/verdifold-m5-mutation-baseline.json`；最新的執行把自己的報告寫在
`reports/mutation/`。90% 門檻維持不變。最終結果見下面。

沒有做任何 publish、push、release tag 或 merge。

### 第一次針對性的後續處理

新增五個測試，涵蓋確切的圖頂點和邊以及限定的路徑、診斷的來源路徑和相關的
宣告、格式錯誤的分析查詢和目標結構、fallback 和 predicate、branch、assertion
選擇器的區別，以及 unknown 和查詢錯誤混合的診斷。套件全部 143 個測試和
套件的 typecheck 都通過。這些測試處理基準報告裡 structure 和 analysis
兩組的發現；對 mutation 分數的影響需要重新執行才知道。

另外四個 shape 讀取器的測試涵蓋共用物件的複製、JSON 原始值的保留、陣列的
accessor 和不可列舉的屬性、確切的深度上限、過大的稀疏陣列，以及不會混淆的
schema 診斷路徑。套件全部 147 個測試加上 typecheck 和限定範圍的 lint 都通過。
shape 讀取器的測試是在第一次聚焦的 mutation 執行開始之後才加的。

第一次聚焦的執行（143 個測試，structure 和 analysis 剛好 1,114 個 mutant）
花了 2 分 37 秒。structure 從 72.91% 提高到 82.83%；
analysis 從 65.97% 提高到 76.41%；合計 80.07%，仍然低於 90%。報告
保存在 `/tmp/verdifold-m6-structure-analysis.json`。
workspace 的 lint 執行把產生的 mutation JSON 報告當成 lint 的輸入；
只排除了那個報告目錄。

另外兩個故障注入測試 mock 內部的 solver 相依，提供無法重播和不允許的
witness。它們確認強制驗證會回傳 unverified 和 VERIFICATION_MISMATCH，
而不是產生受信任的 definition。沒有新的公開 solver API。
套件全部 149 個測試、套件的 typecheck 和限定範圍的 lint 都通過。

### 第二次針對性的後續處理

shape 和 definition 的聚焦執行（509 個 mutant、149 個測試）花了
3 分 13 秒：definition 82.76%（基準 66.09%）、shape 79.70%（基準
71.04%）；合計 80.75%。報告保存在
`/tmp/verdifold-m6-shape-definition.json`。commit 5a66d95 修正後的完整
workspace 檢查通過：48 個檔案、669 個測試，branch 覆蓋率 94.89%。

加入直接的 runtime 值域成員資格和 record 驗證矩陣、確切的 trace 事件契約、
隔離的 assertion 和反事實重播測試，以及直接的符號 lowering 檢查。lowering
測試區分 true、false 和沒有定義的輸入契約；證明固定輸入時 record 欄位的值
唯一；拿可達性和實際的呼叫事件比較；並依具體重播把 assertion 結果分類。
runtime、evaluation、lowering 的聚焦執行（982 個 mutant、160 個測試）
花了 2 分 09 秒：runtime-values 96.03%、evaluation 87.46%、lowering
80.65%，合計 85.34%。報告：
`/tmp/verdifold-m6-runtime-lowering.json`。

更多的測試涵蓋所有比較運算子雙向的結構值域相容性、確切的循環 witness
（排除無環的前綴）、限定的診斷路徑、無法重播的分析 witness、predicate 的
需求路徑，以及指數路徑列舉的 work 上限。套件全部 170 個測試、typecheck 和
限定範圍的 lint 都通過。要量測合起來的測試，需要重新跑一次完整的 mutation：
聚焦執行不能替代完整原始碼的門檻。

### 第三次針對性的後續處理

adc359f 的完整 workspace 檢查通過：50 個檔案、690 個測試，
branch 覆蓋率 95.16%，既有的打包使用端檢查也通過。

一個回歸測試重現了稀疏的 JavaScript 呼叫路徑造成的 TypeError。現在密集的
自有索引檢查會拒絕格式錯誤的路徑，並保留同一批其他查詢的結果（dec4068）。
這沒有改變公開的路徑契約。另外的符號測試涵蓋 branch predicate、巢狀 call
和投影的 record 欄位裡的錯誤，以及字面值的收窄。直接的理論測試涵蓋正規的
精確十進位錨點、整數和非整數限制、混合的有限值，以及預算用完。兩個有 seed
的差分性質各產生 500 個案例：一個是四個變數的有限值域 oracle，一個是三個
變數的有界數值順序 oracle，後者在那些限制條件的完整代表格點上執行。
套件全部 182 個測試、套件的 typecheck 和限定範圍的 lint 都通過。

在 adc359f 開始的完整原始碼 mutation 重跑包含 170 個測試和 3,748 個
mutant；它早於稀疏路徑的修正和這些額外的測試，不能當成最終的品質門檻。

95bf458 的 workspace 和打包使用端檢查都以結束碼 0 完成：51 個檔案、
702 個測試，workspace branch 覆蓋率 95.17%，Node 24.20.0 和 22.22.1、
TypeScript 6 正向和反向契約，以及 headless Chromium 153.0.8010.12。
打包的完整 API 使用端是 49,138 位元組 / gzip 16,210 位元組；只用 schema 的
結果仍然是 2,630 位元組 / gzip 1,242 位元組。

### 第四次針對性的後續處理

對 adc359f 的完整 mutation 重跑花了 20 分 27 秒：
**86.07%**（有覆蓋的部分 87.01%），3,748 個 mutant，3,188 個 killed、26 個
timeout、480 個存活、40 個沒有覆蓋、14 個 runtime 錯誤。和 M5 基準
（76.86%）相比提高了 9.21 個百分點；90% break 門檻仍然沒有達到。
analysis（89 個存活、10 個沒有覆蓋）、lowering（90 個存活、5 個沒有覆蓋）、
shape（55 個存活、8 個沒有覆蓋）和 numeric theory（44 個存活、1 個沒有覆蓋）
是剩下的主要群組。完整報告是 /tmp/verdifold-m6-full-adc359f.json。

這次執行之後，又做了下面的修改：
- 錯誤路徑現在以選到的 schema 變體為優先。以前 result 節點缺少 value 時，
  回報的是不相關的 branch cases 屬性。驗證的成功或失敗仍然和 Ajv oracle 一致。
- 巢狀出現位置和選擇器的測試涵蓋每個 predicate 運算子、格式錯誤的限定 call
  路徑、未知的反事實或量化證據，以及錯誤宣稱的 assertion 錯誤。
- 直接的符號測試涵蓋不相關的否定 atom、重複的輸入項，以及 enum 輸出收窄失敗。

套件全部 191 個測試（14 個檔案）、限定範圍的 ESLint 和 typecheck 都通過。
對 8f38bf7 的完整 mutation 執行包含這些修改，以及 adc359f 之後加的數值和有限
oracle 測試、稀疏路徑測試。

8f38bf7 的 workspace 和打包使用端驗證以結束碼 0 完成：51 個檔案、711 個測試，
workspace branch 覆蓋率 95.45%，Node 24.20.0 和 22.22.1、TypeScript 6 正向和
反向契約，以及 headless Chromium 153.0.8010.12。完整的瀏覽器使用端：
49,405 位元組 / gzip 16,297 位元組；只用 schema：2,630 / 1,242。
新的完整 mutation 執行包含 3,804 個 mutant，通過了 191 個測試的初始執行；
最終分數記錄在第五次後續處理。

### 第五次針對性的後續處理

對 8f38bf7 的完整 mutation 重跑花了 19 分 29 秒：
**88.26%**（有覆蓋的部分 88.96%），3,804 個 mutant，3,320 個 killed、25 個
timeout、415 個存活、30 個沒有覆蓋、14 個 runtime 錯誤。比 adc359f 提高了
2.19 個百分點。在同樣的分母下，沒有改的 90% 門檻還需要至少再偵測到 66 個
mutant。報告：/tmp/verdifold-m6-full-8f38bf7.json。

commit 5096c97 在六個既有的測試檔加了 18 個回歸測試：
- 獨立重播會拒絕格式錯誤或原始值域的 witness，並把非空和完整性分開。
  非預期的 solver 錯誤會往外傳。
- 結構路徑在連續的決策之間保留宣告位置的 predicate 身分；格式錯誤和稀疏的
  路徑會被拒絕。
- 即使同一個宣告用不同的輸入被呼叫兩次，assertion 和反事實重播也會選到
  預期的那次呼叫。
- 根輸入拒絕的 trace 和快照資源失敗保留精確的診斷來源。
- 直接測試無效的 solver sort 和資源上限，以及 record 型別和 schema 失敗的診斷。

套件的 typecheck、限定範圍的 ESLint 和全部 209 個測試都通過。
對 5096c97 的完整原始碼重跑插樁了 3,804 個 mutant，通過了 209 個測試的
初始執行；最終結果記錄在下面。

5096c97 的 workspace 和打包使用端檢查都以結束碼 0 完成：51 個檔案、
729 個測試，沒有型別錯誤，workspace branch 覆蓋率 95.69%。確切的 tarball
再次在 Node 24.20.0 和 22.22.1、TypeScript 6 正向和反向契約，以及 headless
Chromium 153.0.8010.12 通過。瀏覽器 bundle 的大小不變
（完整 49,405 / gzip 16,297，只用 schema 2,630 / gzip 1,242）。

8f38bf7 報告裡被排除的 14 個 runtime 錯誤 mutant，來自格式錯誤的 schema
初始化，或 Ajv 在測試搜尋期間拒絕無效的 schema。它們不是一般的存活 mutant；
回報的分數是 Stryker 設定的分數，排除了這些 runtime 錯誤。
沒有修改 mutation 設定或分數的計算方式。

## M6 最終驗證

對 5096c97 的完整原始碼 mutation 執行以結束碼 0 完成，
花了 18 分 38 秒。分數 **90.16%**（有覆蓋的部分 90.78%）通過沒有改的
90% break 門檻。3,804 個 mutant 包括 3,392 個 killed、25 個 timeout、
347 個存活、26 個沒有覆蓋和 14 個 runtime 錯誤（後者依 Stryker 的分數計算
排除）。沒有為了達到這個分數而排除任何 runtime 原始碼檔案或 mutator。
封存的報告是 /tmp/verdifold-m6-full-5096c97.json。

| 完整原始碼執行 | Mutation 分數 |
| --- | ---: |
| M5 基準 | 76.86% |
| adc359f | 86.07% |
| 8f38bf7 | 88.26% |
| 5096c97 | 90.16% |

最終的原始碼、測試和 mutation 設定和 5096c97 相同；之後的 commit 只改文件。
Verdifold 全部 209 個測試和 workspace 729 個測試都通過，沒有型別錯誤，
workspace branch 覆蓋率 95.69%，上面也記錄了 Node、TypeScript、Chromium
的打包使用端檢查。README 的 branch 範例也對建置好的套件做過 typecheck 和執行。

剩餘風險：這個門檻沒有消除 347 個存活的 mutant 和 26 個沒有覆蓋的 mutant，
分數也包括 timeout 的偵測。特別是 analysis（83.88%）、lowering（84.88%）、
finite theory（83.56%）、numeric theory（88.59%）和 shape（89.30%）的個別
分數都低於總分。這個門檻看的是總分，不是數學上的正確性證明，也不是每個檔案
各自的門檻。這些是之後依證據改進的優先項目，不能據此宣稱零缺陷。

M6 在功能 PR 之前就通過了。merge 之後、第一次 npm 發布之前需要的檢查，見 [release 程序](../../../docs/release-cutover.md)。
