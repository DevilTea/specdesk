# Tiny State Machine：R3 行為差異和影響分析

接受的契約：[roadmap #99](https://github.com/DevilTea/deviltea-labs/issues/99)，參考 [R3 研究試作](https://github.com/DevilTea/deviltea-labs/issues/99#issuecomment-7307332461)。基準是 merge 後的 R2 main 38b0119a482b29096e765f7e44831f9bd9fbbe0f。

## 契約和正確性

在真正、已驗證的 definition 上提供三個獨立、有界的查詢：compareBehavior、compareAssertions、analyzeTestPlanImpact。Config、schema、排程器、runtime 行為、相依套件和版本都不變。公開語意見 Core 的 README。

根 ID 和 kind 對齊、快照路徑和葉節點結構遞迴相同時，比較字面的已提交快照、可用的公開事件、final 和 dead end，以及有順序的公開 signal。初始就不同時，witness 是空的。否則在第一個觀察到的差異之前，兩邊的快照值相同，所以在決定性的模型語意下，用共同的快照當 BFS 的 key 就夠了。邊的觀察要在去除重複之前比較。每個範圍裡的第一個差異在那個範圍裡最短，平手時依 UTF-16 的事件字典序決定。

兩個沒有閘門的獨立 composition，依直接成員和公開事件的身分，取兩個版本相依分割的聯集。聯集保留兩個版本裡完整的事件和路由閉包，包括換了擁有者的事件或新的路由。把其他座標固定在初始值的代表路徑，可以在完整的模型裡重播。任何第一個全域差異，都可以投影到它影響的聯集群組，而不會讓路徑變長；其他群組在那個差異之前的觀察都相同。所以在完整的聯集範圍之間選出字典序最小的最短 witness，對文件說明的觀察投影來說是精確的。根有 final 閘門或版本分不開時，用完整的 BFS。範圍探索不完整時，不能保證相等，也不能保證全域最短。這不是任意的狀態重新命名、weak bisimulation、refinement，也不是每個公開 API 的相容性。

Config 的結構相等忽略物件 key 的順序，保留陣列的順序；宣告介面的差異和可達行為分開回報。assertion diff 用詞法的宣告路徑加 key 配對，分別比較運算式、證明狀態和成功時的 applicability，並保留 incomplete 和 unknown 的結果。它的兩次 R1 驗證器呼叫消耗同一份剩下的帳本，再加上比較的 work。只有 witness 改變時，證明結果不變。

測試計畫影響分析比較的是原本產生的預期觀察，不是實際的執行證據。一個私有的弱 registry 記錄 definition 對應到計畫的弱集合，用來在同一個 process 內驗證來源，又不會因為計畫而留住舊的 definition。序列化的成品必須從釘住的原始 Config、版本和選項重新產生；沒有不受信任計畫的匯入器。每個保留的案例在第一個改變的預期停止；保留 unchanged、changed、notAnalyzed 的計數和先前產生時的狀態。移除的宣告事件連負向探測也會失效。對 incomplete 的先前計畫完成比較，不代表覆蓋完整。不會自動略過外部測試。

## 驗證

- Core 304/304 個測試，包括新增的 19 個 R3 測試。獨立的最短 witness oracle 跑了 180 對依賴狀態的表格模型和 200 對同步的 bit-vector 模型，決定性的 seed 是 20261201 和 20261202。針對性的案例涵蓋路由、換了擁有者的事件、final 閘門、signal 次數、字面的根和快照結構對齊、物件順序和陣列順序、不可達的宣告介面改變、最短和字典序平手、初始觀察、詞法 assertion 的身分和 applicability、實際的預期改變（包括負向探測）、偽造的 definition 和計畫、不可變性和 JSON 傳輸、部分的先前計畫，以及用完的共用預算。在有代表性的完整比較上，測試每個比較小的 work 上限都回傳 incomplete，完整上限時精確重播。
- Workspace 435 個測試、31 個檔案，V8 statements 97.06%、branches 94.63%、functions 99.11%、lines 96.96%。R3 模組 statements 98.88%、branches 97.40%、functions 100%、lines 98.84%。
- 最終 head 的完整 mutation 和 CI 仍然是 PR 的門檻（全域 mutation 最低 90%；CI 逾時 40 分鐘）。沒有新的排除項目。

## 正式環境的 benchmark

編譯後的 Core 套件；AMD Ryzen 5 3600 VM、Node 24.20.0。十六個獨立的五狀態循環，舊版本有 152,587,890,625 個可達的根快照；修改後的 m9 從 s3 回到 s0，而不是到 s4。同一個 assertion 運算式問 m9=s4 的 reachability。先前壓縮過的 group 計畫有 16 個案例。先暖機，再取五次單獨呼叫的中位數；不含 define 和先前計畫的產生。

| 查詢 | 結果 | 快照 | 邊 | Work | 中位數 ms |
| --- | --- | ---: | ---: | ---: | ---: |
| 行為相同 | same | 80 | 80 | 38306 | 6.074 |
| 行為改變 | different | 79 | 79 | 37512 | 5.586 |
| 相同，快照上限 10 | incomplete | 10 | 10 | 5745 | 0.798 |
| Assertions | complete（pass -> fail） | 9 | 8 | 1951 | 0.414 |
| 先前測試計畫的影響 | complete（15 個不變、1 個改變） | 95 | 79 | 29614 | 2.653 |

改變後的最短 witness 是 m9 重複四次。先前計畫裡範圍 15 的案例在步驟索引 3 出現差異。計數的意思依查詢而不同（成對的代表；assertion 證明計數的總和；重設和每一步的觀察，以及嘗試比較的事件）。不宣稱列出所有改變的邊，也不宣稱實際應用程式的測試覆蓋。Core ESM 大小 101.81 kB / gzip 23.93 kB，R2 是 86.51 / 20.52 kB。既有的根 export 都保留。benchmark 的時間只是描述，不是保證。

重現：

```sh
pnpm install --frozen-lockfile --strict-peer-dependencies
pnpm --filter @deviltea/tiny-state-machine build
node research/fsm-specdesk/diff-benchmark.mjs
pnpm check
pnpm docs:build
pnpm test:mutation
```

剩下的範圍：沒有任意的重新命名對應、使用者自訂的觀察、完整的 diff 清單、重用外部執行證據、跨版本的快取，也沒有 SpecDesk 產品的整合。相依關係改變時，要重新驗證父模型和 assertion。R4 必須釘住成品的版本、對應功能的義務、綁定實際應用程式的觀察，並保留證據的來源。
