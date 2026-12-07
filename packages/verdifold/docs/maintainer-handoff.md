# 維護者交接：R0.5

這份文件說明為第一個有功能的 0.1.0 release 實作好的基礎。它不代表 release
門檻已經通過。npm 上的 0.0.0 版本是名稱註冊的佔位版本。只有在 owner 明確
授權、而且通過 release 檢查之後，才發布有功能的版本。

## 架構和職責

| 模組 | 職責 |
| --- | --- |
| types、schema、shape、structure | 可序列化的 wire 契約、有界的 JSON 快照、結構驗證、詞法解析，以及相依和循環分析 |
| definition | 強制的語意義務、獨立的 witness 重播、受信任的不可變 handle |
| evaluation、runtime-values、predicate、values | 具體執行、lazy binding、精確的十進位和純量語意、trace 和反事實重播 |
| lowering、solver、solver-types、finite-theory、numeric-theory | 符號 lowering、有界的可滿足性判定和 witness 建構 |
| finite-inputs | lazy 的有限乘積和共用的求值 work 預算 |
| graph、analysis | 結構上的圖和路徑投影、考慮出現位置的可達性、shadowing 和量化的 assertion |
| comparison | 三個獨立的接受和輸出義務，以及具體的 witness 重播 |
| flatten、flatten-finite、flatten-symbolic | 有界的 call 消除、確切的輸出表示和來源 |
| optimization、transformation-common | 保守的 DAG 改寫和共用的候選准入門檻 |
| index | 唯一的公開套件進入點 |

方向是 wire -> 結構檢視 -> 驗證 -> 受信任的 handle -> 求值、分析、比較和
轉換。內部的證明和 runtime 進入點不要放進公開的 exports。候選轉換和撰寫的
圖經過同一個准入邊界。

## 不能妥協的不變量

- 已驗證的 handle 只能由成功的強制驗證建立；只有結構合法不能給 handle。
  它指向深層不可變的快照，不是呼叫端可變的物件。不要序列化或偽造 handle。
- 有順序的 case、短路 predicate、詞法的子層範圍、lazy binding 和精確的
  十進位語意，在具體求值和符號 lowering 之間必須一致。根的契約拒絕
  不是巢狀 call 的錯誤。
- 真假、不存在、等價和完整性都不能從資源用完推論出來。宣稱的反例要獨立
  重播。有限證明要嘛窮舉、要嘛沒有結論，絕對不抽樣。不要蓋過重播的不符。
- 比較證明的是語意上的輸出相等，不是序列化的表示、assertion、trace 或效能。
  轉換另外靠構造方式保留需要的輸出表示和 assertion 行為；有限攤平後端會
  重播每一組指派。
- 撰寫的圖的身分留在來源快照裡。產生的身分和共用的來源不能重建原本的 trace。
- 優先使用同步介面；未來如果有外部 solver，先初始化好，再交給刻意設計的
  擴充 API。這個版本沒有 runtime 相依套件，也沒有公開的 solver 注入契約。

## 使用端和證明的邊界

閱讀 [SpecDesk 整合指南](specdesk-integration.md)、[wire format](wire-format.md)、
[M7](m7-finite-verification.md)、[M8](m8-comparison.md)、[M9](m9-flattening.md)
和 [M10](m10-optimization.md)。真實、釘住版本的 SpecDesk fixture 在
`fixtures/specdesk`；它們的公開整合測試獨立列舉全部 226 個原始輸入，涵蓋
比對向量、存在的缺口、衝突和重疊查詢、攤平、最佳化和版本比較。這是函式庫
層級的相容性測試，不是對 SpecDesk 應用程式的修改，也不是在應用程式裡執行的整合。

不支援或不完整的操作必須讓使用端看得見。特別是：不攤平依賴組合的
assertion；沒有攤平就不最佳化組合；宣告值域改變時不判定等價；不保證每個
大的輸入空間都能得到確定的分析結果。

等價超出有界 solver 的能力時，即使是小的數值圖，符號攤平也可能回傳
`incomplete`。重現過的案例包括四個有優先順序的數值 branch（不同的 integer
和十進位表示、根的限制條件和 assertion），以及在數值成員資格 predicate 裡
使用的巢狀 record 欄位 call。對應的三個 branch 的數值案例和有限 enum
成員資格案例都會完成。不要把這個限制當成不等價的證據，也不要略過候選的
證明准入來回傳圖。

## 重現驗證

從 repo root：

```sh
pnpm packages:check
pnpm --filter @deviltea/verdifold test
pnpm --filter specdesk-packages run typecheck:verdifold
pnpm --filter @deviltea/verdifold build
pnpm --filter specdesk-packages run test:packages
pnpm --filter @deviltea/verdifold benchmark
pnpm packages:mutation:verdifold
```

要做額外的打包使用端檢查時，把 `VERDIFOLD_NODE22` 和 `VERDIFOLD_CHROMIUM`
設成實際執行檔的路徑。略過的瀏覽器或 Node 22 檢查，不算在那個平台上通過測試。
完整的 mutation 分數至少要 90%；限定範圍的 mutation 執行對診斷有用，但不能
滿足 release 門檻。保留確切的 commit、指令、狀態和報告；不要為了通過而降低
門檻或排除存活的正式模組。可行時，性質測試使用獨立的 oracle；有界的後端
回傳 unknown 時，測試文件記載的 incomplete 結果契約，而不是猜測一個證明。

效能要在相同的工作量和環境下比較；節點數不等於延遲，合成的 benchmark
也不能代表所有的圖。

## 最近一次觀察到的非 mutation 驗證

在 215831a，workspace 檢查通過 59 個檔案、768 個測試，workspace branch
覆蓋率 94.81%。打包後在 Node 24.20.0、Node 22.22.1、TypeScript 6 和
Chrome for Testing 158.0.8127.36 都通過。完整的 ESM 瀏覽器 bundle：70,249
位元組（gzip 22,054）；只有 schema：2,630 位元組（gzip 1,242）。

在 agent-01 上量五次樣本的中位數（不是保證）：

| 合成的工作量 | 中位數 | 結果 |
| --- | ---: | --- |
| 驗證 1,000 個節點的鏈 | 94.603 ms | valid |
| 求值 1,000 個節點的鏈 | 3.796 ms | success |
| 驗證 100 層的組合 | 12.272 ms | valid |
| 攤平 100 層的組合 | 10.381 ms | complete，3 個節點 |
| 比較原本的 100 層組合和攤平結果 | 2.008 ms | equivalent |
| 建立加最佳化 100 個決策的鏈 | 10.235 ms | 101 -> 1 個節點 |
| 驗證十進位尺度 10,000 | 247.812 ms | valid |
| 十進位尺度 500,000（3 次樣本） | 3.975 ms | unverified |

加入轉換之前最後一次完整的 mutation 結果（28cd24b）是 88.13%，低於沒有改的
90% 門檻。c3fb27e 針對證明和比較加的測試，把同一組 717 個 mutant 的子集從
82.57% 提高到 92.33%。歷史上 R0 通過的分數和限定範圍的結果，都不能證明目前
已經可以 release。

## R0.5 merge 時的證據（2026-12-07）

在 206a606，完整的 workspace 檢查通過 60 個檔案、803 個測試（branch 覆蓋率
95.95%）。確切打包的套件在 Node 24.20.0、Node 22.22.1、TypeScript 使用端契約
和 Chrome for Testing 153.0.8010.12 都通過。完整的瀏覽器 bundle 是 70,249
位元組（gzip 22,054）。

在 b9f78c6 用 incremental 模式跑完整原始碼，達到沒有改的 90% mutation 門檻：
4,820 個 killed、49 個 timeout、500 個存活、41 個沒有覆蓋、14 個錯誤（共
5,424 個 mutant）。它的前一個版本 2ad4cf1 全新的完整執行是 86.32%。469e183
限定在理論和分析的範圍是 90.14%；1b04999 限定在轉換的範圍是 84.15%。這些結果
不代表 206a606 有一次全新的完整通過。最近一次全新的執行沒有完成：同時跑的
dry run 在最大的 SpecDesk fixture 上逾時，隔離的執行則因為 CLI 參數無效，在
mutation 執行之前就失敗了。

owner 授權在全新的 mutation 門檻完成之前 merge R0.5。這不改變 release 門檻，
也不代表授權 npm 發布。把 0.1.0 當成可以 release 之前，要在 merge 後的原始碼上
用非 incremental 模式執行文件記載的完整 mutation 指令；保留結果，並調查有意義的存活者。
