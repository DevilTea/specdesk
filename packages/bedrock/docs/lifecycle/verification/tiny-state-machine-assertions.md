# Tiny State Machine：R1 宣告式 assertion

接受的範圍：[roadmap #99](https://github.com/DevilTea/deviltea-labs/issues/99)，取代[最初試作](https://github.com/DevilTea/deviltea-labs/issues/99#issuecomment-7302035526)的獨立屬性語法。基準是 R0.5，merge 成 e58c8abd99f7eeb9995b99f21f843dd7bd8dcfe9。公開契約寫在 Core 的 README。

## 語意和分析

每個宣告擁有一個選用的 `assertions` Record。結構和詞法引用的檢查是 define() 的一部分；證明義務是在真正的 Definition 上另外執行的操作。assertion 都不是 guard，義務失敗或 incomplete 也不改變模型是否合法。只觀察宣告的已提交快照或完整的根 macrostep。本地宣告只檢查一次，不論重複使用或沒用到；只有 assertion 非空的宣告才保留已驗證的索引。不要在使用的位置重新編譯原始的巢狀設定。

invariant 和 transition 形式對符合條件的快照和邊做全稱量化。reachability 形式對快照做存在量化。彼此獨立的布林 predicate 表達狀態相等、完成、本地或公開事件可用、不是 final 的 dead end、公開 signal 的次數，以及快照淨相等。空的布林群組、未知的引用、錯誤的觀察種類和任意更深的路徑都會被拒絕；沒有一般的運算式、狀態歷史、時間、公平性或 liveness。成員的 enabled 和 deadEnd 觀察指的是成員自己的事件介面；它們不是父層有沒有公開這些事件的 assertion。assertion 只看得到根的公開 signal。

使用全新的共用分析帳本；既有的驗證索引提供精確的可達成員資格和可用事件。用既有的求值器走訪，保留前驅連結以產生最短的 witness。沒有另一個排程器，也不保留完整的轉移表。投影的證明沿用 R0.5：每個根事件屬於一個互斥的相依群組，它完整的路由閉包都在那個群組裡。引用某個成員或根事件的 predicate，都會保留對應的群組。其他獨立的座標停在初始值。指名的 transition 保留擁有那個事件的整個群組。涵蓋整個根的 unchanged 和 signal 次數只依賴當下作用的事件群組。在比較大的獨立模型上，全事件的 assertion 會拆成每個事件群組一個案例，每個案例保留 predicate 的相依關係。每條邊剛好屬於一個案例，所有完整案例裡最小的（先比長度，再比 UTF-16 字典序）失敗 witness 就是全域最短的 witness。涵蓋整個根的 dead end、final 閘門、分不開的圖，或所有相關群組，都改用完整探索。在比較完所有案例之前用完上限，就不能保證反例是全域最短。得到確定結論時，分析是精確的；沒有抽樣，也沒有無界的 lazy 全域列舉。

## 驗證

- Core：267 個測試（新增 31 個）。對 200 個產生的模型、每個模型三個 assertion（共 600 次檢查）使用獨立的 bit-vector oracle：比對判定結果、最短路徑，以及在實際公開圖上的重播。另有 500 個產生的 schema 一致性輸入，加上針對性的合法和不合法結構。針對性的案例包括初始或不可達的目標、空真、父層有 final 閘門時成員的可用性、原本的路由閉包、重複轉發的 signal、淨變化為零的 macrostep、萬用投影、詞法重用和遮蔽、沒用到的宣告、保留和空的 key、精確的共用資源上限、凍結的結果和偽造的 definition。
- Workspace：398 個測試、29 個檔案；V8 statements 96.77%、branches 94.1%、functions 99%、lines 96.66%。`pnpm check` 和 `pnpm docs:build` 都以 0 結束。打包後的 Core 和 Vue 的 schema、ESM 同一性、runtime 和 TypeScript 正向、反向使用端契約都通過。沒有新增相依套件，也沒有 release 或版本的改變。
- mutation testing 包含兩個新的 runtime 模組，維持既有的全域 90% 門檻。最終的 mutation 和 CI 證據放在 PR。

## 正式環境的 benchmark

AMD Ryzen 5 3600 VM、Node 24.20.0，同一份編譯後的套件。所有 fixture 都共用十六個獨立的五狀態循環（精確的邏輯根快照數是 152,587,890,625），每個模型一個不同的 assertion。只量驗證，不含 define；先暖機一次，再取五次樣本的中位數，每次樣本呼叫二十次。時間只是描述，不是上限。

| Assertion | 結果 | 發現的代表 | 求值的邊 | Work | 中位數 ms |
| --- | --- | ---: | ---: | ---: | ---: |
| 本地 invariant | pass | 5 | 5 | 1,217 | 0.237 |
| 指名事件的隔離 | pass | 25 | 50 | 6,894 | 1.094 |
| 全事件的隔離 | pass | 380 | 755 | 102,983 | 14.129 |
| 兩個成員的 reachability | pass | 23 | 40 | 5,558 | 0.798 |
| 涵蓋整個根的「沒有 dead end」，快照上限 100 | incomplete | 100 | 121 | 13,880 | 1.821 |

最後一個案例刻意測一個實際還存在的限制：一般涵蓋整個根的 predicate 可能需要探索整個乘積。不會從有限的前綴推論出 pass。每個 assertion 各自走訪，加上獨立的事件案例，可能會重複造訪同一個代表；統計計算的是實際的工作量。不要把計數解讀成不重複的全域覆蓋。跨 assertion 的快取、重用明確的最短路徑樹、專門的全域 dead end 檢查、Recoverability、具名 observable、時序邏輯、R2 覆蓋和 SpecDesk 產品的修改都延後處理。

重現：
```sh
pnpm install --frozen-lockfile --strict-peer-dependencies
pnpm --filter @deviltea/tiny-state-machine build
node research/fsm-specdesk/assertion-benchmark.mjs
pnpm check
pnpm docs:build
pnpm test:mutation
```

這些證據測試的是實作的行為；它不是對所有可能設定的數學證明，也不證明外部產品符合規格。
