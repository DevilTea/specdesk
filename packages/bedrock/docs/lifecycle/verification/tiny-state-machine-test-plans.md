# Tiny State Machine：R2 以模型產生測試計畫

接受的範圍：[roadmap #99](https://github.com/DevilTea/deviltea-labs/issues/99)，參考[最初的 R2 試作](https://github.com/DevilTea/deviltea-labs/issues/99#issuecomment-7305328114)和[交錯的後續研究](https://github.com/DevilTea/deviltea-labs/issues/99#issuecomment-7305928807)。基準是 merge 後的 R1 main 39b2d776db469b838d695a90d491e035dccc6128。

## 契約和正確性

用既有的求值器、精確的相依分割和已驗證的可達性、可用性，從真正、已驗證的根 definition 產生不可變、和 JSON 相容的測試素材。Config、schema、runtime 都不變，沒有新的相依套件，不執行測試，也不宣稱實際的覆蓋。公開契約見 Core 的 README。

BFS 的前驅樹依 UTF-16 的公開事件順序，記錄到每個發現的快照的第一條最短路徑。在後面接上每條可用的邊，就涵蓋完整代表範圍裡每條可達的邊。所有不可用探測都是終端的，和合法路徑分開。只有在成功產生一個更長、而且檢查了整個 witness 前綴的案例之後，壓縮才把原本那個 witness 案例標成被涵蓋。所以只要每次重設都等價、每個前綴都有檢查，保留下來的有限延伸會觀察到每個被移除的案例。所有負向探測都保留。產生用的帳本在壓縮之前就為候選路徑計費；壓縮減少的是重設次數和序列化的輸出，不是探索量或重複執行的證據。

在沒有閘門的獨立分割裡，精確的全域狀態數是各群組數量的乘積；全域邊數是每個群組的邊數乘上其他所有群組的數量，再加總。不可用的組合數等於根狀態數乘上宣告的事件數，再減去可用的邊數。使用精確的整數運算，傳輸時用十進位字串。選定的 pair 保留兩個完整的路由群組，不會重新定義獨立性。即使之後某個 pair 用完預算，所有群組完成之後全域的分母仍然是已知的。每個範圍的計數描述的是代表子圖；根的 planned 計數去除了重複的全域狀態和事件觀察。incomplete 的計畫可能包含超出發現快照上限、但已經產生的目標；上限限制的是保留的探索，不是已經合法的案例裡的觀察數。incomplete 的結果不會被提升成 complete。

## 驗證

- Core 285/285 個測試，包括新增的 13 個測試計畫測試。獨立的 bit-vector oracle 跑了 120 個產生的模型，檢查有順序的最短路徑和精確的數量；重播則檢查所有預期的觀察和不重複的 planned 計數。邊界案例包括路由和 final signal、休眠的群組、別名和重複的 pair、保留和空的 key、真正 definition 的身分、JSON 來回轉換、不可變的資料、不可用探測、所有共用的上限和部分的範圍。
- 一個獨立的命令式 bit-vector 應用程式，用選定 pair 的計畫偵測到注入的跨群組錯誤；隔離的計畫則漏掉它。其他注入錯誤的研究試作證據另外連結在上面。Core 沒有發布真正的瀏覽器、實際的並行、SpecDesk 整合或外部 runner。
- Workspace 416 個測試、30 個檔案；V8 statements 96.89%、branches 94.41%、functions 99.04%、lines 96.79%。新的計畫模組 statements 97.84%、branches 95.08%、functions 100%、lines 97.74%。`pnpm check` 和 `pnpm docs:build` 都以 0 結束。打包後的 Core 和 Vue 的 ESM 同一性、TypeScript 正向和反向契約、schema、peer 和 runtime 都通過。
- mutation 門檻包括所有既有的模組和新的計畫模組，全域 90% 門檻和 CI 工作 40 分鐘的上限都沒有改。最終的 mutation 證據放在 PR。

## 正式環境的 benchmark

AMD Ryzen 5 3600 VM、Node 24.20.0；實際編譯後的套件，十六個獨立的五狀態循環。精確的根狀態數 152,587,890,625，精確的根可用邊數 2,441,406,250,000。暖機一次，再取五次單獨產生呼叫的中位數，不含 define 和 JSON 序列化。大小是序列化報告的 UTF-8 位元組數。這些是單次觀察，不是時間保證。

| 計畫 | 發現 | 求值 | 候選 | 保留 | Work | 不重複的 planned 狀態/邊 | 中位數 ms | JSON 位元組 |
| --- | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: |
| Global 有上限（incomplete） | 100 | 121 | 122 | 122 | 24510 | 101/121 | 5.896 | 118895 |
| Groups | 80 | 80 | 96 | 96 | 27457 | 65/80 | 4.338 | 128282 |
| 選一個 pair、compact | 105 | 130 | 147 | 42 | 41009 | 81/120 | 7.184 | 122102 |
| 明確選了全部 120 個 pair | 3080 | 6080 | 6216 | 6216 | 1653697 | 1985/4880 | 270.437 | 15409796 |
| 全部 pair、compact | 3080 | 6080 | 6216 | 3136 | 1653697 | 1985/4880 | 292.951 | 9213083 |

planned 覆蓋不變，壓縮移除了 49.5% 的案例和大約 40.2% 的序列化位元組。它不減少產生的 work，也不減少量到的產生時間。完整的輸出會重複預期的快照，可能很大。work 限制的是產生過程，不是序列化的位元組或外部的牆上時間。這些 benchmark 計畫不代表執行了測試，也不代表全域覆蓋。Core ESM 輸出 86.51 kB / gzip 20.52 kB，R1 是 76.28 / 18.29 kB；既有的根 export 都保留，沒有新的 runtime 相依套件。沒有版本升級或 release。

重現：

```sh
pnpm install --frozen-lockfile --strict-peer-dependencies
pnpm --filter @deviltea/tiny-state-machine build
node research/fsm-specdesk/test-plan-benchmark.mjs
pnpm check
pnpm docs:build
pnpm test:mutation
```

剩下的限制：只有根的公開 macrostep，沒有巢狀宣告的覆蓋，沒有不受信任計畫的匯入解析器或外部執行證據的追蹤器，沒有自動選擇 pair 或風險，也不列舉所有歷史。外部的成品必須釘住精確的規格版本，以及 adapter 和 runner 的版本。實際的應用程式觀察必須來自實作；計畫產生成功不等於符合規格。
