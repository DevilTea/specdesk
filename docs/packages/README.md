# packages/：merifold 和 verdifold 的遷移、bedrock 和交接

`@deviltea/merifold` 和 `@deviltea/verdifold` 從 2026-12-07 起在這個 repo 的 `packages/` 開發（D304），先是兩個獨立的套件（D308：暫時不發布）。同一天依 D310 併成一個 private 套件 `bedrock`（`packages/bedrock`），subpath 是 `bedrock/lifecycle`（原 merifold 根入口）、`bedrock/lifecycle/vue`、`bedrock/lifecycle/schema.json`、`bedrock/decision`（原 verdifold），之後加 `bedrock/expression`。bedrock 只有 specdesk 用，不發布到 npm，可以改 API，但行為和語意不能變。這份文件記錄遷移的來源和範圍、D310 的搬移、開發指令、specdesk 發佈物的處理，以及恢復發布時要從哪裡找回發布工具。兩邊同名和可以共用的東西怎麼整合，見 [bedrock-inventory.md](bedrock-inventory.md)（owner 已確認，D311）。

依 D309，`packages/` 也照 D19 的語言規則：文件和程式碼註解用台灣繁體中文，識別名稱、錯誤訊息和執行時輸出的字串維持原文。遷移時只翻譯新寫的內容（`packages/README.md`、新加的設定和註解）；從 labs 匯入的 README、docs 和註解在之後的 PR 翻譯完成，範圍、沒翻的部分和術語對照見「語言和術語對照」。

**合併這個分支時一定要用 merge commit。** squash 或 rebase 會丟掉匯入的歷史和每個 commit 的 `Source-Commit` 對應；這份文件也引用匯入的 merge commit `941a5243`。D310 的搬移（分支 `feat/bedrock`）也一樣：搬移 commit 用 `git mv`，squash 之後 rename 偵測仍然可行，但和後續修改混在同一個 commit 會讓 `git log --follow` 追不到。

## D310：併成 bedrock

### 位置對照

搬移 commit 只用 `git mv` 改位置，內容只改必要的相對路徑。下表的舊路徑是 `3f61d15f`（PR #116 merge 之後的 main）。

| 舊路徑 | 新路徑 | 說明 |
| --- | --- | --- |
| `packages/merifold/src/core/` | `packages/bedrock/src/lifecycle/` | 原始碼和放在旁邊的測試；`fixtures/` 一起搬 |
| `packages/merifold/src/vue/` | `packages/bedrock/src/lifecycle/vue/` | `import ... from '../index'` 剛好指到 `src/lifecycle/index.ts`，不用改 |
| `packages/merifold/src/index.ts` | 刪除 | 原本只有 `export * from './core/index'`；`bedrock/lifecycle` 直接以 `src/lifecycle/index.ts` 為進入點 |
| `packages/merifold/schema.json` | `packages/bedrock/schemas/lifecycle.json` | exports 的 `./lifecycle/schema.json` 指過去。放在 `src/` 外面，tarball 才不會帶 `src/`（lifecycle 的使用端檢查要求沒有 `src/`） |
| `packages/merifold/AGENTS.md`、`CLAUDE.md` | `packages/bedrock/src/lifecycle/` | 貢獻指南只管 lifecycle；路徑和指令改成新的 |
| `packages/merifold/README.md`、`docs/` | `packages/bedrock/docs/lifecycle/`（`README.md`、`migration/`、`verification/`） | README 的 import 範例改成 `bedrock/lifecycle`，拿掉 npm 徽章和安裝指令；連到 GitHub 的網址改成新位置。`verification/` 的歷史紀錄照原樣 |
| `packages/merifold/research/` | `packages/bedrock/research/lifecycle/` | benchmark 的相對路徑改成 `dist/lifecycle`、`src/lifecycle`；`specdesk-lifecycle-spike/` 逐 byte 不動 |
| `packages/verdifold/src/` | `packages/bedrock/src/decision/` | 測試引用 fixtures 的相對路徑改成 `../../fixtures/decision/` |
| `packages/verdifold/tests/` | `packages/bedrock/tests/decision/` | `package-smoke.mjs`、`consumer/`、`oracles/`、`benchmark.mjs`；import 改成 `bedrock/decision` |
| `packages/verdifold/fixtures/` | `packages/bedrock/fixtures/decision/` | |
| `packages/verdifold/README.md`、`docs/` | `packages/bedrock/docs/decision/` | README 的 import 範例改成 `bedrock/decision`；`maintainer-handoff.md` 的指令、`m4-solver.md` 的 oracle 路徑、連結改成新位置；其他歷史紀錄照原樣 |
| `packages/merifold/LICENSE`、`packages/verdifold/LICENSE` | `packages/bedrock/LICENSE` | 兩份內容相同，留一份 |
| `packages/merifold/pnpm-lock.yaml` | `packages/bedrock/pnpm-lock.yaml` | verdifold 的 devDependencies 是 merifold 的子集，重新安裝後 lockfile 逐 byte 相同；verdifold 的 lockfile 刪除 |
| 兩邊的 `tsconfig*.json` | `packages/bedrock/tsconfig.lifecycle.json`（原 merifold `tsconfig.package.json`，`neutral`）、`tsconfig.lifecycle.tests.json`（原 `tsconfig.tests.json`，`node-bundler`）、`tsconfig.decision.json`（原 verdifold `tsconfig.json`，`node-bundler`）、`tsconfig.json`（solution） | 兩邊的嚴格度照原樣，只換 include 的路徑 |
| 兩邊的 `tsdown.config.ts` | `packages/bedrock/tsdown.config.ts` | 兩份建置，分別輸出到 `dist/lifecycle/` 和 `dist/decision/`，型別宣告各用原本的 tsconfig |
| 兩邊的 `vitest.config.ts` | `packages/bedrock/vitest.config.ts` | 合併成一份：整體和每個模組（`src/lifecycle/**`、`src/decision/**`）各自要達到 90% coverage，typecheck 開啟 |
| merifold `vitest.mutation.config.ts`、兩邊的 `stryker.config.json` | `vitest.mutation.lifecycle.config.ts`、`vitest.mutation.decision.config.ts`、`stryker.lifecycle.config.json`、`stryker.decision.config.json` | 門檻和 concurrency 照原樣，mutate 換成新路徑；報告分別寫到 `reports/mutation/lifecycle/`、`reports/mutation/decision/`。decision 原本直接用套件的 vitest 設定，合併後那份也會跑 lifecycle 的測試，所以另外寫一份只跑 decision 的設定（內容照原本的 verdifold 設定） |
| `packages/scripts/verify-release-tarball.mjs` | `packages/scripts/verify-tarball.mjs` | 不再依賴發布用的套件表；對同一個 bedrock tarball 跑 lifecycle 和 decision 的使用端檢查 |

`packages/bedrock/package.json`：`name: bedrock`、`private: true`、`version: 0.0.0`，exports 只有 `./lifecycle`、`./lifecycle/vue`、`./lifecycle/schema.json`、`./decision`，`files` 是 `dist`、`schemas`，`sideEffects: false`，engines 照 merifold（`^22.14.0 || ^24.0.0`），`vue` 照舊是選用的 peer。merifold 的 `main`、`module`、`types` 和 `publishConfig` 拿掉（沒有根入口，也不發布）。

追溯歷史：

```bash
git log --follow packages/bedrock/src/lifecycle/index.ts   # 追到 2023-12-07 的 Initial commit
git log --follow packages/bedrock/src/decision/index.ts    # 追到 verdifold R0（labs #118）
```

### 搬移後的 dist

用搬移前（`3f61d15f`）和搬移後各自建置比對：`dist/decision/index.mjs` 和原本的 verdifold `dist/index.mjs`、`dist/lifecycle/` 的 chunk 和原本的 merifold chunk，去掉 tsdown 留下的來源路徑註解（`// src/core/...` 變成 `// src/lifecycle/...`）之後逐字相同；`dist/lifecycle/vue.mjs` 只差兩行 import 的順序（`vue` 排到 chunk 前面），因為原本 `src/vue` 經過 `src/index.ts` 再到 core，現在直接到 `src/lifecycle/index.ts`；所有 `.d.mts` 逐字相同。chunk 檔名從 `src-<hash>.mjs` 變成 `lifecycle-<hash>.mjs`。

### 使用端檢查

`packages/scripts/ci-packages.mjs` 打包一次 bedrock，交給 `verify-tarball.mjs`：檢查 manifest（名稱、版本、`private`、exports）和 publint，再對同一個 tarball 執行：

- lifecycle：`packages/scripts/test-fsm-package.mjs`（原 merifold 的檢查全部保留：exports、沒有 `src/`、沒有 dependencies、Vue 選用 peer 的 metadata、`dist/lifecycle` 的四個檔案、schema 和 workspace 的內容相同、沒有 Vue 和有 Vue 兩個使用端的型別和執行檢查、不含 Vue 的瀏覽器 bundle），另外加上「瀏覽器 bundle 不含 `dist/decision`」。
- decision：`packages/bedrock/tests/decision/package-smoke.mjs`（原 verdifold 的檢查全部保留：名稱、LICENSE、`sideEffects`、沒有 dependencies、Node 執行、TypeScript 正反向契約、publint、完整和只有 schema 的瀏覽器 bundle），exports 改成檢查四個 subpath，另外加上「decision 的 bundle 不含 lifecycle 的程式」。環境變數改名：`BEDROCK_SMOKE_TARBALL`、`BEDROCK_NODE22`、`BEDROCK_CHROMIUM`（原 `MERIFOLD_SMOKE_TARBALL`、`VERDIFOLD_*`）。

### specdesk 的 npm tarball：bedrock 只當 devDependency

bedrock 不發布，specdesk 的 tarball 不能再依賴 registry（npm 上還有一個無關的 `bedrock` 套件，最新是 4.5.1）。查過執行路徑：

- `bin/specdesk.mjs` 執行時用 esbuild 打包 `src/` 的四個進入點（`src/cli/accounts.ts`、`src/cli/projects.ts`、`src/platform/config.ts`、`src/server/network-access.ts`，`bin/bundle.mjs`）。用 esbuild 的 metafile 檢查：這四個的相依圖都沒有 lifecycle 的模組，也沒有 merifold。
- 伺服器跑 `.output/server/index.mjs`。Nitro 把 workspace 連結的套件 inline 進 chunk（`.output/server/chunks/nitro/nitro.mjs` 含有 lifecycle 的程式），`.output/server/node_modules` 裡沒有 bedrock，`.output` 裡也沒有對 `bedrock` 的 import。

所以採用「改成 devDependency」：root `package.json` 的 `"bedrock": "workspace:*"` 放在 `devDependencies`。`pnpm pack` 會把它改寫成 `"bedrock": "0.0.0"` 留在 devDependencies，安裝 specdesk 時不會裝 devDependencies。沒有採用 `bundledDependencies`：執行時用不到，打包進去只會多帶一份沒人載入的程式。

驗證（`scripts/smoke-package.mjs`）：只裝 specdesk 的 tarball，不另外裝 bedrock，也不碰 registry；檢查打包出來的 manifest 在 `dependencies`、`optionalDependencies`、`peerDependencies`、`bundledDependencies` 裡沒有 `bedrock` 或 `@deviltea/*`，安裝結果的 `package-lock.json` 沒有這些套件，伺服器的 `.mjs` 沒有 import 它們，而且含有 inline 的 lifecycle 程式（bedrock 的 definition 檢查的錯誤訊息；F-05 之前用 `UNREACHABLE_SNAPSHOT`，specdesk 不再用快照查詢之後它被 tree-shake 掉）；之後 CLI 和伺服器的檢查都在這個沒有 bedrock 的安裝裡跑。容器映像（`Dockerfile`）同樣：建置時從原始碼建置 bedrock，`--prod` 安裝不會裝它，三個階段分別檢查打包的 specdesk 不依賴它、執行時的 `node_modules` 沒有 `bedrock` 和 `@deviltea`。

`tests/lifecycles.test.ts` 原本檢查 merifold 的版本是 0.2.0（版本代表 Config 的格式）。bedrock 的版本是 0.0.0，改成釘住 `bedrock/lifecycle/schema.json` 的 sha256（`3abcec2c…070d`，和 npm 上 `@deviltea/merifold@0.2.0` 的 `schema.json` 逐 byte 相同）；schema 一改就要照 D250 處理。

### 移除的發布工具

bedrock 是 private（D310），以下檔案刪除。要恢復發布時從 `3f61d15f`（PR #116 merge 之後的 main）找回，當時這份文件的「發布」一節也記錄了 Trusted Publisher 的切換步驟：

- `.github/workflows/publish-packages.yml`
- `packages/scripts/release.ts`、`release-ci.ts`、`release-package.ts`、`ci-gate.ts` 和它們的 unit test（`release-ci.unit.test.ts`、`release-package.unit.test.ts`、`ci-gate.unit.test.ts`，共 32 個測試）
- `packages/vitest.scripts.config.ts`、`packages/tsconfig.scripts.json`（`packages/scripts/` 不再有 `.ts` 檔）
- `packages/package.json` 的 `release`、`release:tag`、`test:scripts` 和只有發布工具用的 `@clack/prompts`、`bumpp`、`zx`（`pnpm-workspace.yaml` 的 catalog 一起拿掉；`tsx` 保留給 decision 的 oracle 產生器）

```bash
git show 3f61d15f:.github/workflows/publish-packages.yml
git show 3f61d15f:packages/scripts/release-package.ts
git show 3f61d15f:docs/packages/README.md   # 「發布」一節
```

恢復發布時要另外決定：發布哪個套件名稱（bedrock 這個名字在 npm 上已經被別人用了）、要不要拆回 `@deviltea/merifold` 和 `@deviltea/verdifold`，以及 specdesk 的 tarball 是否改回依賴 registry。`packages/docs/release-cutover.md` 是 labs 的發布程序，留作參考。

## D311：命名和共用

owner 在 2026-12-07 採用盤點（[bedrock-inventory.md](bedrock-inventory.md)）第 5 節的建議（D311）：

- **內部的 core**：`packages/bedrock/src/core/types.ts`（`DeepReadonly`、`SourcePath`）和 `diagnostic.ts`（`DiagnosticBase`）。只有型別，沒有執行時的程式；`bedrock/lifecycle` 照舊 export `DeepReadonly`，`bedrock/decision` export `DeepReadonly`、`SourcePath`。`LifecycleDiagnostic`、`DecisionDiagnostic` 都延伸 `DiagnosticBase`，各自的 severity 和 path 照舊。decision 原本私用的 `Snapshot<T>` 改用 `DeepReadonly`（定義逐字相同）。
- **前綴改名**：照盤點第 6 節的對照表改了 82 個公開名稱（lifecycle 33、Vue 2、decision 47），宣告和內部引用一起改。新增 `DecisionDiagnosticCode`（38 個 code 的聯集），decision 產生 diagnostic 的 helper 參數從 `string` 收窄成它；有 3 個測試檔故意注入聯集以外的 code（`FAULT`、`UNEXPECTED`、`CALL_FAILURE`、`OTHER`）測防禦路徑，這些地方加了型別轉換，測試行為不變。
- **diagnostic code 和字串值不變**：71 個 code、所有 `status`、`kind`、`reason` 的值、Config 和 wire 格式的欄位都沒有改。`LifecycleSnapshotError`（原 `SnapshotError`）的 `code` 和 `error.name`（`Error`）不變；class 的 `constructor.name` 跟著改名變成 `LifecycleSnapshotError`，這是 D311 改名的結果，可以接受。
- **specdesk**：9 個檔案改用新名稱，拿掉 `MerifoldDiagnostic` 別名（`LifecycleDiagnostic` 和 specdesk 自己的 `Diagnostic` 不再撞名）。給使用者看的文字裡的「merifold」改成 Lifecycle 的說法：診斷訊息（`merifold <CODE>: …` 改成 `Lifecycle <CODE>: …`、`The Lifecycle model check could not compile …`、`The Lifecycle rename refused the renames …`、`The Lifecycle assertion check did not finish …`）、寫入拒絕的訊息、衍生路徑的 claim、MCP 和 HTTP 的工具說明、`en-US.json` 的 `lifecycle.model_invalid` 和 `lifecycle.model_extra_field`（zh-TW 原本就寫「模型檢查」，en 改成一致）。程式碼註解、測試名稱、RFC 和歷史文件裡的 merifold 照舊。

### 改名的做法和驗證

- 用 TypeScript 的 LanguageService（`findRenameLocations`）依符號改名，只改識別字，不碰字串常值；`vi.spyOn` 的屬性名稱字串另外手改。TypeScript 看不到的檔案（打包後的使用端 fixture、`.mjs` 的 benchmark、README 的範例）用字界比對改名，再逐行檢查差異。
- 反向檢查：把改名後的原始碼換回舊名稱，和改名前比對，85 個檔案裡 70 個逐字相同，其餘只差 core 的 import、型別收窄和 tsconfig 的 include。
- `dist` 比對：分別建置改名前後的 bedrock，把新 `dist/*.mjs` 裡的新名稱（字界）換回舊名稱、chunk 檔名換成同一個佔位、`export`／`import` 清單只留真正的名稱並排序（rolldown 依名稱的字母順序排 export 和短別名），再逐字比較。先確認舊 `dist` 裡沒有任何新名稱，反向替換才不會失真。結果：`dist/lifecycle` 的 3 個 `.mjs` 和 `dist/decision/index.mjs` 全部相同。`.d.mts` 因為型別名稱和新增的型別而不同，不在比對範圍。
- 打包後的使用端檢查：export 清單、型別檢查和執行都換成新名稱，另外加上負向檢查，確認舊名稱（`define`、`useRuntime`、`createDefinition`）不再 export。

## bedrock/expression 和訂單付款 spike

- **`bedrock/expression`**：有型別的名詞、Formula 和 Predicate，精確十進位求值、依賴圖和上限。API 見 [packages/bedrock/docs/expression/README.md](../../packages/bedrock/docs/expression/README.md)。~~實驗性；不接 solver，證明一律回報檢查沒有完成。specdesk app 沒有使用，Workspace 的格式不變。~~ W-03b2 起有證明層（區間分析和線性整數算術，不接外部的 solver），W-03b3 起有抽樣檢查、撰寫的性質、`if` 分支和單調性的分析、mutant；W-03b3 拿掉「實驗性」，wire format 定稿在格式版本 2（D325、D366）；建模擴充第 1 步升到格式版本 3，加上 `duration`、`instant`、`text`、`set`（D465、D466、D467）。specdesk 從 W-03d 起使用它。
- **十進位搬到 core**：`src/decision/values.ts` 用 `git mv` 搬成 `src/core/decimal.ts`（`git log --follow` 追得到 verdifold R0），型別換成 core 自己的 `DecimalLiteral`（和 `DecisionNumericLiteral` 同一種形狀），函式本體不變；expression 的算術（`src/expression/arithmetic.ts`）用它解析和比較。decision 的 Stryker mutate 加上 `src/core/decimal.ts`。搬移後 `dist/decision/index.mjs` 去掉來源路徑註解之後，頂層的宣告區塊（158 個）完全相同，只差 `isIntegral`、`isNumeric` 等函式宣告的先後（函式宣告會提升，不影響行為）。
- **建置**：三份 tsdown 建置分開輸出（`dist/lifecycle`、`dist/decision`、`dist/expression`）。core 目前只有型別和十進位的純函式，decision 和 expression 的 bundle 各帶一份，沒有 class、WeakMap 或 symbol，不會有身分分裂，所以沒有改成同一份建置；之後 core 放進有身分的執行時程式時要改。
- **mutation**：~~expression 不是 mutation 的 target（照 owner 指定的兩個 target：lifecycle、decision）。~~ W-03b1 起 expression 是 mutation 的第三個 target（D325）：`stryker.expression.config.json` mutate `src/expression` 和 core 的格點、純量型別、單位（`src/core/lattice.ts`、`scalar.ts`、`unit.ts`），跑 expression 和 core 的測試；門檻和 concurrency 和另外兩個 target 相同。
- **spike**：[docs/research/2026-12-07-order-payment-spike/](../research/2026-12-07-order-payment-spike/README.md)，結論都是提案〔待討論〕。

## bedrock/transitions

- **`bedrock/transitions`**：狀態模型的引擎裡不認得規格的那一半（D344、D553，[plan/state-model](../plan/state-model.md) §3.3）：給起點和下一步，走過狀態，回答四種主張。API 見 [packages/bedrock/docs/transitions/README.md](../../packages/bedrock/docs/transitions/README.md)。`eventually` 和保證留到 4b。
- 第四份 tsdown 建置，輸出 `dist/transitions`，不用 core，也不依賴其他模組。coverage 門檻和其他模組相同。
- mutation 的第四個 target：`stryker.transitions.config.json` mutate `src/transitions`，門檻和 concurrency 和另外三個相同。

## 來源

| 項目 | 值 |
| --- | --- |
| 來源 repo | [`DevilTea/deviltea-labs`](https://github.com/DevilTea/deviltea-labs) |
| 來源 commit | `1cf5f8c9396902b2f22cf5549829fb602b46171c`（main，Verdifold R0.5，labs PR #119） |
| 匯入方式 | merge commit `941a5243`（`chore: 從 deviltea-labs 匯入 merifold 和 verdifold 的歷史`） |
| 遷移範圍 | 只搬遷，不改 API、實作和 Verdifold 的數值語意 |

### 歷史

匯入的歷史用 `git filter-branch --index-filter --prune-empty` 改寫，只保留下面這些路徑前綴，路徑維持原樣：

- `packages/merifold`、`packages/verdifold`
- `packages/tiny-state-machine`、`packages/tiny-state-machine-vue`（merifold 在 labs `af989e2` 合併之前的位置）
- `migration/tiny-state-machine`（2023-12 起從 `DevilTea/tiny-state-machine` 匯入的舊歷史，legacy source `226fc1a`）
- `docs/tiny-state-machine`

1cf5f8c 的樹裡只剩 `packages/merifold` 和 `packages/verdifold`，其他前綴只留在歷史裡。改寫後留下 87 個 commit，其中 22 個是 merge。每個 commit 訊息尾端都有 `Source-Commit: DevilTea/deviltea-labs@<原 SHA>` trailer。匯入後 `packages/merifold`、`packages/verdifold` 的 tree 物件和來源 1cf5f8c 相同（`9db23b53`、`b0494285`），也就是逐 byte 相同。

追溯方式：

```bash
git log --follow packages/bedrock/src/lifecycle/index.ts   # D310 之後的路徑；一路追到 2023-12-07 的 Initial commit
git log --grep 'Source-Commit: DevilTea/deviltea-labs@<sha>'
```

labs 的 tag（`merifold@0.1.0`、`merifold@0.2.0` 等）沒有匯入，留在 labs repo。

## 搬了什麼、放在哪

這一節和下面兩節記錄 D304 遷移那一輪的位置（`packages/merifold`、`packages/verdifold`）；D310 之後的位置見「D310：併成 bedrock」。表裡提到的發布工具（`release*.ts`、`ci-gate.ts`、`publish-packages.yml`）在 D310 刪除。

套件目錄以外的檔案用複製的方式搬（沒有帶歷史），內容只做必要的路徑調整。對應規則：只屬於單一套件的放在該套件裡，兩個套件共用的工具放在 `packages/` 的工具專案（`specdesk-packages`）。下表的來源路徑都是 labs `1cf5f8c`。

| 來源 | 目標 | 調整 |
| --- | --- | --- |
| `packages/merifold/**`、`packages/verdifold/**` | 同路徑 | 歷史匯入；整合時的修改見下一節 |
| `LICENSE` | `packages/merifold/LICENSE` | 無（見下一節的 tarball 說明） |
| `stryker.config.json` | `packages/merifold/stryker.config.json` | `mutate` 改成套件內的相對路徑；`$schema` 指向 `packages/node_modules` |
| `vitest.mutation.config.ts` | `packages/merifold/vitest.mutation.config.ts` | `include` 改成套件內的相對路徑 |
| `vitest.config.ts`（coverage、typecheck 設定） | `packages/merifold/vitest.config.ts`、`packages/verdifold/vitest.config.ts` | 每個套件各自量 coverage，門檻同樣是 branches/functions/lines/statements 90% |
| `eslint.config.js` | `packages/eslint.config.js` | 拿掉其他 labs 套件和 docs site 的 ignore；路徑改成相對 `packages/` |
| `tsconfig.scripts.json` | `packages/tsconfig.scripts.json` | 無 |
| `tsconfig.json` | `packages/tsconfig.json` | 改寫成 fallback：沒有被套件 tsconfig 涵蓋的檔案（例如 `verdifold/fixtures`）用它，不會往上找到 specdesk 的 `tsconfig.json`（它 extends 產生出來的 `.nuxt/tsconfig.json`） |
| `package.json`（devDependencies、scripts） | `packages/package.json` | 只留這兩個套件用得到的工具；scripts 改成這兩個套件的版本 |
| `pnpm-workspace.yaml`（catalog） | `pnpm-workspace.yaml` | 只搬這兩個套件和工具用到的 catalog 項目；supply-chain 設定沒有搬（見待決事項） |
| `scripts/release-package.ts`、`release-package.unit.test.ts` | `packages/scripts/` | 套件表只留 merifold、verdifold；`workspaceRoot` 指向 repo root；拿掉 spec-tool 的測試 |
| `scripts/release-ci.ts`、`release-ci.unit.test.ts` | `packages/scripts/` | repository 改成 `DevilTea/specdesk`；測試的暫時 repo 改用 `packages/scripts/` 路徑 |
| `scripts/ci-gate.ts`、`ci-gate.unit.test.ts` | `packages/scripts/` | 無（`release-ci.ts` 引用它的型別；specdesk 的 CI 沒有用到 gate） |
| `scripts/release.ts` | `packages/scripts/release.ts` | repository、publish workflow 改成 specdesk；bumpp 和 `release-ci.ts` 的路徑 |
| `scripts/verify-release-tarball.mjs` | `packages/scripts/` | 只留 merifold、verdifold 的 consumer contract；publint 和 merifold contract 在 `packages/` 執行 |
| `scripts/ci-packages.mjs` | `packages/scripts/` | 拿掉其他套件的分支和 `--latest`（只影響 eslint-config、tsconfig） |
| `scripts/test-fsm-package.mjs`、`scripts/fixtures/*`（4 個檔案） | `packages/scripts/` | merifold 的路徑；workspace 設定改讀 repo root |
| `scripts/benchmark-fsm.mjs`、`benchmark-fsm-types.mjs` | `packages/scripts/` | merifold `dist` 的路徑 |
| `docs/verification/*.md`（10 個檔案） | `packages/merifold/docs/verification/` | 無；裡面的指令（例如 `pnpm test:mutation`、`scripts/benchmark-fsm.mjs`）是 labs 時期的紀錄，照原樣保留，在 specdesk 不一定能直接執行 |
| `docs/migration/tiny-state-machine-composition.md` | `packages/merifold/docs/migration/` | 無 |
| `docs/migration/release-cutover.md` | `packages/docs/release-cutover.md` | 無（labs 的發布程序，留作參考；spec-tool 等段落不適用） |
| `research/fsm-specdesk/*` | `packages/merifold/research/fsm-specdesk/` | merifold `dist`、`src` 的相對路徑 |
| `research/specdesk-lifecycle-spike/**` | `packages/merifold/research/specdesk-lifecycle-spike/` | 無（凍結的證據，lint 忽略） |
| `.github/workflows/mutation.yml` | `.github/workflows/mutation-packages.yml` | 兩個套件都能跑；job 的時間上限放寬（verdifold 的完整執行很久） |
| `.github/workflows/publish.yml` | `.github/workflows/publish-packages.yml` | 只留 merifold、verdifold 的 tag；預設不發布（見下面） |
| `.github/workflows/ci.yml` 的套件檢查 | `.github/workflows/ci.yml` 的 `packages`、`packages-tooling` job | 依套件拆成 matrix，Node 24 和 22 |

### 整合時改到的套件檔案

- `package.json`：只改 `repository.url`（兩個套件）、`homepage` 和 `bugs.url`（merifold；verdifold 原本就沒有這兩個欄位，沒有新增）。name、version、exports、files、engines、peerDependencies、devDependencies 都沒有動。
- `README.md`：指向 labs 的連結改成 specdesk 的位置（merifold 的 migration、verification、LICENSE 連結和 license 徽章；verdifold 的 docs 和 fixtures 連結），以及 merifold「從 workspace root 執行 `pnpm check`、`pnpm test:mutation`」改成 specdesk 的指令。內容其他不動。
- `merifold/AGENTS.md`：lint 和 mutation 的指令改成 specdesk 能用的說法。
- `merifold/docs/migration/tiny-state-machine-composition.md`：Core composition 範例的連結改到 specdesk；Verification 段落的指令改成 specdesk 能用的（`pnpm packages:check`、`pnpm packages:mutation:merifold`、`pnpm --filter specdesk-packages run test:packages`）。
- `verdifold/docs/maintainer-handoff.md`：「Reproduce verification」的指令改成 specdesk 能用的（`pnpm packages:check`、`typecheck:verdifold`、`test:packages`、`pnpm packages:mutation:verdifold` 經過 `specdesk-packages`）。
- `verdifold/docs/r0-spec.md`、`m6-validation.md`：release-cutover 的相對連結；r0-spec 的「package in `DevilTea/deviltea-labs`」改成 specdesk。
- `verdifold/tests/package-smoke.mjs`：比對 tarball 的 LICENSE 時，改成和套件自己的 `LICENSE` 比（原本比 labs root 的 `LICENSE`，specdesk 的 root 沒有這個檔案；兩份內容相同）。
- `vitest.config.ts`：加上 coverage 和 typecheck 設定（上表）。

### 打包出來的 tarball

用這個 commit 打包，和 labs 1cf5f8c 打包的 tarball 比對：檔案清單相同，`dist/`、`schema.json`、`LICENSE` 逐 byte 相同；只有 `package.json` 的 repository、homepage、bugs 和 `README.md` 的連結不同。labs 1cf5f8c 打出來的 merifold tarball 也和 npm 上的 `@deviltea/merifold@0.2.0` 逐 byte 相同。

merifold 在 labs 沒有自己的 LICENSE，但 `pnpm pack` 會把 workspace root 的 LICENSE 放進 tarball，所以 npm 上的 0.2.0 本來就帶著 labs root 的 LICENSE。這裡把同一份檔案放進 `packages/merifold/`，tarball 的內容因此沒有改變。

## 沒有搬的

| 來源 | 原因 |
| --- | --- |
| `packages/spec-tool`、`eslint-config`、`tsconfig`、`vue-router-middleware`、`vue-temp-var` 和它們的腳本、測試 | 其他 labs 套件 |
| `docs/site/**`（包括 `packages/merifold.md`、`tiny-state-machine*.md`）、`.github/workflows/docs.yml` | labs 的 docs site；merifold 頁只 include README |
| `.github/workflows/compatibility.yml` | 只驗 spec-tool |
| `.github/actions/setup-node-pnpm` | specdesk 的 workflow 用 `pnpm/action-setup` 和 `actions/setup-node`，維持一致 |
| `scripts/new-package.ts` | labs 的套件 scaffold |
| `docs/dependency-maintenance.md` | labs workspace 的相依套件政策（72 小時 release age、trust policy 等），屬於待決事項 |
| `docs/migration/source-map.md` | labs 所有 legacy repo 的對照；這裡需要的那一行（tiny-state-machine `226fc1a`）寫在上面 |
| labs root 的 `README.md`、`AGENTS.md`、`CLAUDE.md`、`skills/` | labs 本身的說明和 spec-tool 的 skill |
| `pnpm-workspace.yaml` 的 supply-chain 設定和 `overrides`（`nanoid: 3.3.18`） | 會影響整個 specdesk，見待決事項 |
| lint-staged、simple-git-hooks、vitepress、vue-tsc、unplugin-vue、rimraf、pathe | labs 的 git hook、docs site 和 Vue SFC 套件用的；merifold 的測試沒有 `.vue` 檔，不需要 unplugin-vue（拿掉後 373 個測試照樣通過） |

## 開發

從 repo root：

```bash
pnpm install --frozen-lockfile
pnpm packages:check                 # build、lint、typecheck、test（coverage）、打包後的使用端檢查
pnpm packages:lint
pnpm packages:mutation:lifecycle    # 完整的 Stryker 執行（約 15 分鐘）
pnpm packages:mutation:decision
pnpm packages:mutation:expression
pnpm packages:mutation:transitions
pnpm --filter specdesk-packages run typecheck:bedrock
pnpm --filter bedrock test
pnpm --filter specdesk-packages run test:packages   # 打包後在 workspace 外安裝、匯入和執行
```

- workspace 的每個專案（root 的 specdesk、`packages/`、`packages/bedrock`）各有自己的 `pnpm-lock.yaml`（`pnpm-workspace.yaml` 的 `sharedWorkspaceLockfile: false`）。共用一份 lockfile 時，套件工具帶進來的 vite 8.4.1、rolldown 1.3.4、Babel 8 等版本會被 pnpm 拿去解析 specdesk 的 peer dependency，改變 app 的相依套件；分開之後 specdesk 的 lockfile 除了 `bedrock` 的 `link:packages/bedrock` 以外沒有變。
- specdesk 用 `"bedrock": "workspace:*"`（devDependency）。`pnpm run build:packages`（`scripts/build.mjs --packages-only`）建置 specdesk 依賴的 workspace 套件（`pnpm --filter "specdesk^..."`，不寫死名稱）；`build` 先建置套件再建置 Nuxt，`dev`、`typecheck` 只在套件的產物比原始碼舊時重建；`test`、`test:*`、`smoke:*` 沿用和原始碼一致的建置（build stamp，見 README 的 Checks），`prepack` 一律完整建置。
- 打包 specdesk 一律用 `pnpm pack`（`scripts/smoke-package.mjs`、`Dockerfile`）：`npm pack` 不會改寫 `workspace:` 協定。
- 套件的 lint、mutation 和打包後的使用端檢查要透過 `packages/` 的工具專案執行：pnpm 執行套件的 script 時只把套件自己和 repo root 的 `node_modules/.bin` 放進 `PATH`，`stryker`、`publint`、`eslint 10.15` 在 `packages/node_modules`。直接在 `packages/bedrock` 執行 `pnpm exec stryker` 會找不到；改用 `pnpm packages:mutation:<lifecycle|decision|expression>`。`packages/scripts/verify-tarball.mjs` 執行使用端檢查時會把 `packages/node_modules/.bin` 加進 `PATH`，所以 CI 直接用 `node` 執行它也可以。直接執行 bedrock 的 `typecheck` script 時，pnpm 先找到 repo root 的 `tsc`（specdesk 的 TypeScript）；所以 `packages:check` 和 CI 改用工具專案的 `typecheck:bedrock`，呼叫 `packages/node_modules` 的 `tsc`。
- decision 的 `tests/decision/oracles/generate.ts` 和 `z3_oracle.py` 需要 Python 和 z3，只在開發時產生 oracle 用，不在任何 script 或 CI 裡。specdesk 不需要 Python。

### 相依套件版本和 labs 的差異

catalog 的 specifier 和 labs 相同（只搬用到的項目）。直接相依套件解析出來的版本，除了下面兩項以外都和 labs 的 `pnpm-lock.yaml` 相同（ajv 8.20.0、fast-check 4.11.0、tsdown 0.23.7、vitest 5.1.1、vue 3.5.46、eslint 10.15.0、typescript 6.0.3、Stryker 10.1.1、publint 0.3.25、tsx 4.23.15 等）：

| 套件 | labs | specdesk | 說明 |
| --- | --- | --- | --- |
| `@deviltea/eslint-config` | workspace（9.0.0） | npm 9.0.0 | labs 用自己 workspace 裡的版本 |
| `@deviltea/tsconfig` | workspace（1.0.0） | npm 1.0.0 | 同上 |

間接相依套件沒有 lockfile 可以沿用，pnpm 選了範圍內較新的版本，例如 merifold、verdifold 的 vitest 用的 vite 8.4.1（labs 8.3.8）、rolldown 1.3.4（labs 1.3.3）、nanoid 3.3.20（labs 用 overrides 固定 3.3.18）。這些版本建置出來的 merifold、verdifold `dist` 和 labs 逐 byte 相同。

## CI

`.github/workflows/ci.yml`：

- 原本的 `check`、`postgres`、`image` 不變，只加上多份 lockfile 的 cache key。`pnpm check` 會先建置 bedrock，所以 bedrock 的修改也會跑 specdesk 的測試；沒有 path filter。
- `packages`：bedrock ×（Node 24、22）。安裝一律用 Node 24（specdesk 的 engines 只接受 Node 24），之後換成矩陣的 Node 版本；Node 22 的矩陣關掉 `engine-strict`，否則 pnpm 會因為 root 的 engines 拒絕執行 script。接著執行 lint（只在 Node 24）、typecheck（經過 `specdesk-packages`）、build、test（含 coverage 門檻）、`pnpm pack` 再用 `packages/scripts/verify-tarball.mjs` 在 workspace 外安裝、匯入和執行。
- `packages-tooling`：`packages/` 裡 bedrock 以外的檔案的 lint。發布工具的 typecheck 和 unit test 跟著工具一起移除。

`.github/workflows/mutation-packages.yml`：只能手動執行（`workflow_dispatch`，選 lifecycle、decision、expression、transitions 或全部 `all`），報告上傳成 `bedrock-<target>-mutation-report`。

## 發布

- bedrock 是 private 套件（D310），不發布到 npm，也沒有發布用的 workflow 和工具。要恢復發布時從 `3f61d15f` 找回，見「移除的發布工具」。
- npm 上既有的 `@deviltea/merifold`（0.0.0-stage、0.0.1、0.1.0、0.2.0）照舊留著（D308）；`@deviltea/verdifold` 沒有註冊。npm 的 Trusted Publisher 應該仍然指向 labs 的 `publish.yml`（依 labs 的 release-cutover.md；npm 上的實際設定沒有核對）。這次沒有改 npm 上的任何設定。
- specdesk 的發佈物不依賴 registry 上的任何 bedrock 或 `@deviltea` 套件，見「specdesk 的 npm tarball：bedrock 只當 devDependency」。

## 來源 repo 退役待辦

等 owner 確認之後才做，在 deviltea-labs 開 PR。和發布有關的項目（`publish.yml` 的 tag pattern、`release-package.ts`、`release-cutover.md` 的 Trusted Publishing 段落）要等恢復發布、npm 的 Trusted Publisher 改到 specdesk 之後才動；在那之前 labs 的 tag 觸發是唯一還能發布 merifold 的路徑。

- `publish.yml`：移除 `merifold@*`、`verdifold@*` 的 tag pattern。
- `scripts/release-package.ts`：移除 merifold、verdifold 的項目（和對應的 unit test）。
- root `vitest.config.ts`：coverage include 移除 `packages/merifold/src/**`、`packages/verdifold/src/**`。
- 刪除 `stryker.config.json`、`vitest.mutation.config.ts`、`.github/workflows/mutation.yml`（只有 merifold 用）。
- `eslint.config.js`：移除 `packages/verdifold/reports/mutation/**` 的 ignore。
- root `package.json`：`publint` script 移除 merifold；`test:mutation`、`test:fsm-package` scripts。
- root `tsconfig.json`：移除 extends `./packages/merifold/tsconfig.json`。
- 刪除 `packages/merifold`、`packages/verdifold`、`scripts/test-fsm-package.mjs`、`scripts/fixtures/merifold-core-*`、`fsm-consumer-*`、`scripts/benchmark-fsm*.mjs`、`research/fsm-specdesk`、`research/specdesk-lifecycle-spike`、`docs/verification/merifold-*`、`tiny-state-machine-*`、`docs/migration/tiny-state-machine-composition.md`。
- docs site：移除 merifold 頁和側欄項目；`tiny-state-machine*.md` 改連到 specdesk 的 merifold README。
- labs `README.md` 的套件表、`AGENTS.md` 的 merifold／verdifold 說明改成指向 specdesk。
- `docs/migration/release-cutover.md`：Trusted Publishing 表、Merifold 和 Verdifold 段落改成說明已經搬到 specdesk。
- `pnpm-lock.yaml` 和 catalog：移除只有這兩個套件用到的項目（例如 fast-check、ajv、Stryker）之前先確認其他套件沒有用。

## 語言和術語對照

依 D309，從 labs 匯入的英文內容已經翻成台灣繁體中文（分支 `docs/packages-zh-tw`）。下面的路徑是翻譯當時（D310 之前）的位置，對應的新位置見「D310：併成 bedrock」的位置對照。

**翻了什麼**

- 文件：`packages/merifold` 的 README.md、AGENTS.md、`docs/migration/`、`docs/verification/`；`packages/verdifold` 的 README.md、`docs/`、`fixtures/specdesk/README.md`；`packages/docs/release-cutover.md`。歷史紀錄性質的文件也翻，但指令、輸出、數字、SHA、路徑和 URL 照原樣，裡面記錄的 labs 指令（例如 `pnpm docs:build`、`pnpm --filter @deviltea/tiny-state-machine build`）和「DevilTea Labs monorepo」等敘述也沒有改成 specdesk 的現況。
- 註解：`packages/merifold/src/**`、`packages/verdifold/src/**`、`packages/scripts/**` 和 `packages/eslint.config.js` 的 `//`、`/* */` 和 JSDoc。README 和 docs 範例程式碼裡說明用的 `//` 註解也翻了；表示輸出值的註解（例如 `// 'done'`）照原樣。

**沒有翻的部分和原因**

- 識別名稱、字串常值（錯誤訊息、診斷訊息、例外文字、log、CLI 輸出）、`describe`／`it`／`test` 的名稱、快照、fixtures 和資料檔：屬於對外行為或測試資料（D304、D309）。
- `packages/merifold/schema.json`（包括 description）和各 `package.json` 的欄位：會進發布物和 npm metadata。
- `packages/merifold/research/specdesk-lifecycle-spike/**`：凍結的研究證據，逐 byte 保留。
- `LICENSE`、eslint 的 disable 註解、URL。
- `packages/verdifold/tests/oracles/z3_oracle.py` 開頭的 docstring：Python 的 docstring 是字串常值（`__doc__`），照「字串常值不改」的規則保留英文。
- `packages/merifold/CLAUDE.md` 只有 `@AGENTS.md` 一行，不用翻。

`tsdown` 會把註解保留在 `dist/*.mjs` 和 `dist/*.d.mts`，所以 build 產物裡的註解和 JSDoc 會跟著變成中文，chunk 檔名裡的內容 hash 也會改變；程式的 token（包括字串常值）和 `schema.json` 不變。

**術語對照**（兩個套件共用；表裡沒有的技術詞依 `zh-tw-writing` 的原則處理，識別名稱一律保留原文）

| 英文 | 譯法 | 說明 |
| --- | --- | --- |
| state machine、FSM | 狀態機、FSM | |
| state、transition、event | 狀態、轉移、事件 | `kind: 'fsm'` 等識別名稱保留 |
| composition、member、declaration | composition、成員、宣告 | composition 是 `kind` 的值，保留原文 |
| snapshot | 快照 | |
| macrostep、microstep | macrostep、microstep | 保留原文 |
| signal、route、public event | signal、路由、公開事件 | |
| observer、observable | observer、observable | observable 是 Config 的 key，保留原文 |
| guard、assertion、predicate、atom | guard、assertion、predicate、atom | 保留原文 |
| invariant、reachability、recoverability、response | 同英文 | assertion kind，保留原文 |
| obligation | 義務 | verification obligation 譯「驗證義務」 |
| witness、counterexample | witness、反例 | |
| reachable、dead end、final | 可達、dead end、final | |
| vacuous | 空真 | |
| budget、limit、work units、ledger | 預算、上限、work 單位、帳本 | |
| factorization、dependency group、partition | 分解、相依群組、分割 | |
| projection、alignment | 投影、對齊 | |
| test plan、case、negative probe、denominator | 測試計畫、案例、負向探測、分母 | merifold 的測試案例 |
| case、fallback、branch | case、fallback、branch | verdifold 決策圖的分支 case，保留原文以免和測試案例混淆 |
| coverage | 覆蓋、覆蓋率 | |
| provenance | 來源 | |
| consumer | 使用端 | packed consumer 譯「打包後的使用端」 |
| genuine definition | 真正的 definition | 由 `define`／`createDefinition` 產生、通過身分檢查的 definition |
| verification、validation | 驗證 | 兩者都譯「驗證」；verdifold M6 的 validation 文件稱「驗證紀錄」 |
| validated definition、handle | 已驗證的 definition、handle | |
| inspection | 檢視 | structural inspection 譯「結構檢視」 |
| evaluation、evaluator | 求值、求值器 | |
| domain | 值域 | |
| constraint | 限制條件 | |
| binding | binding | verdifold 的具名運算式和 Vue binding 都保留原文 |
| shadowing | 遮蔽 | 也用於詞法遮蔽 |
| narrowing | 收窄 | |
| lowering、solver、formula | lowering、solver、formula | 保留原文 |
| flattening、optimization | 攤平、最佳化 | |
| invocation、invocation path | 呼叫、呼叫路徑 | |
| First Match | First Match | |
| mutation、mutant、survived、killed | mutation、mutant、存活、killed | |
| tarball、fixture、oracle、runtime、schema | 同英文 | 保留原文 |
| release、publish | release、發布 | |
| ownership、borrow、dispose、destroy | 擁有權、借用、釋放、銷毀 | |

## 待辦

- D310 的整合設計（同名 export 的改名、共用型別）等 owner 看過 [bedrock-inventory.md](bedrock-inventory.md) 再實作；實作後跑完整的 mutation。
- 恢復發布前，先看 `3f61d15f` 這份文件的「恢復發布前要先處理的事」。

## 待決事項

- **supply-chain 設定**：labs 的 `pnpm-workspace.yaml` 有 `minimumReleaseAge: 4320`（加上對 `@deviltea/eslint-config`、`@deviltea/tsconfig` 的例外和 `minimumReleaseAgeExcludePrune`）、`blockExoticSubdeps`、`trustPolicy: no-downgrade`、`strictDepBuilds`、`shellEmulator`、`overrides: nanoid 3.3.18`、`ignoredBuiltDependencies`、`onlyBuiltDependencies: []`。這些放進 specdesk 的 `pnpm-workspace.yaml` 會影響整個 specdesk 的安裝，這次沒有套用。
  - 後來由 D316 決定（RFC 26 §10，plan/phase-1 的 W-04）：`pnpm-workspace.yaml` 採用 `minimumReleaseAge: 4320`、`trustPolicy: no-downgrade`、`blockExoticSubdeps: true`；`strictDepBuilds` 另開 PR 試；`shellEmulator` 和 `nanoid` override 不採用。labs 對 `@deviltea/eslint-config`、`@deviltea/tsconfig` 的 `minimumReleaseAgeExclude` 不在 D316 裡，specdesk 沒有設定。`strictDepBuilds` 試過之後由 D319 修訂：`sharedWorkspaceLockfile: false` 下它和 `onlyBuiltDependencies` 都不生效，相依套件的 install script 一律不執行，所以沒有設定。審過、不需要 script 的套件列在 `pnpm-workspace.yaml` 的 `ignoredBuiltDependencies`（目前 esbuild、vue-demi），`pnpm check:builds`（`scripts/check-ignored-builds.mjs`，CI 的 static job 和 `pnpm check` 都會執行）在清單外出現有 script 的套件、或清單裡有多餘的項目時失敗。新的相依套件帶進 script 時，先審查再加進清單並寫上理由。
  - 一律用 `packageManager` 指定的 pnpm 10.34.4。本機的 mise 之類預設 pnpm 11 時容易誤用：pnpm 11 不認 `ignoredBuiltDependencies`（改用 `allowBuilds`），還會在 `pnpm-workspace.yaml` 寫進 `allowBuilds` 的佔位值；`pnpm check:builds` 遇到版本不同會失敗。
- 發布工具（`release.ts` 的慣例、`release-ci.ts`、`ci-gate.ts`）的待決事項隨工具在 D310 刪除；verdifold 的 `package.json` 沒有 `homepage`、`bugs` 的問題也因為合併成 bedrock 而不存在。
- `packages/bedrock/docs/decision/`（原 `packages/verdifold/docs/`）裡的歷史紀錄（例如 `m4-solver.md`、`m6-validation.md` 的指令、`r0-spec.md` 的「DevilTea Labs monorepo」）照原樣保留，沒有改成 specdesk 的指令；只有 `m4-solver.md` 產生 oracle 的兩個路徑在 D310 改成新位置。

## 遷移時的驗證紀錄

2026-12-07 在這個分支、本機（Linux，12 核，Node 24.20.0）實際執行的結果。

| 檢查 | 結果 |
| --- | --- |
| 歷史匯入 | `packages/merifold`、`packages/verdifold` 的 tree 和 labs 1cf5f8c 相同；`git log --follow packages/merifold/src/core/index.ts` 追到 2023-12-07 的 Initial commit |
| 乾淨 clone 的 `pnpm install --frozen-lockfile` | 通過；`node_modules/@deviltea/merifold` 是指向 `packages/merifold` 的連結 |
| merifold `test`（含 coverage） | 16 個檔案、373 個測試通過；statements 98.94%、branches 97.57%、functions 100%、lines 98.9% |
| verdifold `test`（含 coverage） | 23 個檔案、282 個測試通過；statements 99.1%、branches 97.51%、functions 100%、lines 99.05% |
| labs 1cf5f8c 同樣的測試 | 39 個檔案、655 個測試（16 + 23、373 + 282），數量相同 |
| `pnpm packages:check` | 通過（build、lint、typecheck、test、`packages/scripts` 的 32 個 unit test、兩個套件的 tarball 驗證） |
| CI 的 packages job 步驟（照 workflow 在乾淨 clone 逐步執行） | Node 24.20.0 和 Node 22.23.5 都通過（兩個套件） |
| verdifold 的 package smoke 加上 `VERDIFOLD_NODE22`、`VERDIFOLD_CHROMIUM` | 通過（Node 24、Node 22 和 Chrome for Testing 153 headless shell 的 consumer） |
| tarball 和 labs 1cf5f8c 比對 | 檔案清單相同；只有 `package.json` 的 repository、homepage、bugs 和 `README.md` 不同；labs 的 merifold tarball 和 npm 上的 0.2.0 逐 byte 相同 |
| specdesk `pnpm check` | 通過（乾淨 clone）：123 個測試檔通過、1 個略過，1932 個測試通過、11 個略過；smoke:package、smoke:server 通過 |
| merifold 相關的整合測試 | `tests/lifecycles.test.ts` 32、`lifecycle-lint` 28、`lifecycle-rename` 31、`derived-paths` 22 個測試通過 |
| specdesk 的 root tarball | `npm pack` 和 `pnpm pack` 的檔案清單相同（1343 個檔案，只差每次建置不同的 build id）；`pnpm pack` 把 merifold 改寫成 `0.2.0`，拿掉 `packageManager`，欄位順序不同 |
| Dockerfile | 先用指令模擬三個階段（`.dockerignore` 的 build context、安裝、pack、正式環境的相依套件、換上 merifold tarball、版本檢查、在 runtime 目錄匯入 merifold）：通過。之後 review 從乾淨 clone 實際 `docker build`：建置成功，三個階段的版本檢查通過，image smoke 通過；compose smoke 沒有跑 |
| `node docs/rfc/tools/check.mjs` | 通過 |

### Mutation testing

都是完整、非 incremental 的執行（每次先刪掉 `reports/mutation` 和 `.stryker-tmp`），沒有改 mutate 範圍和門檻。

| 套件 | 分數 | killed | timeout | survived | no coverage | errors | 門檻 90 | 時間 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| merifold（4935 個 mutant，concurrency 4） | 90.92% | 4453 | 34 | 427 | 21 | 0 | 通過 | 15 分 19 秒 |
| verdifold（5424 個 mutant，concurrency 10） | 90.54% | 4845 | 53 | 474 | 38 | 14 | 通過 | 42 分 54 秒 |

- verdifold 用 `--concurrency 10`（設定檔是 4）。用 4 時 Stryker 估計要 3 小時以上，超過這次 90 分鐘的上限；concurrency 只影響平行度，但負載高時比較容易出現 timeout。dry run 43 秒就完成，沒有遇到 labs 記錄的 dry run timeout，所以沒有調整 timeout 相關參數。
- Stryker 把 timeout 算成偵測到。verdifold 的 53 個 timeout 不算的話分數是 89.56%，低於門檻；分數離門檻只有 0.54 個百分點。要當成 R0.5 的 gate 證據，建議再用設定檔的 concurrency（例如手動執行 `mutation-packages.yml`）跑一次確認。
- verdifold 的 14 個 errors 都在 `schema.ts`（Stryker 不計入分數）。

## D310 的驗證紀錄

2026-12-07 在分支 `feat/bedrock`（`a8c45bcd`）、本機（Linux，12 核，Node 24.20.0）實際執行的結果。specdesk 的 build 和測試在 scratchpad 的乾淨 clone 跑（巢狀 worktree 裡 `nuxt build` 會往上找到 owner checkout 的 tsconfig），資料目錄用暫時的 `SPECDESK_HOME`。

| 檢查 | 結果 |
| --- | --- |
| bedrock `test`（含 coverage） | 39 個檔案、655 個測試通過（lifecycle 373 + decision 282，和搬移前相同）；整體 statements 99.02%、branches 97.54%、functions 100%、lines 98.98%；lifecycle 98.93／97.55／100／98.89（vue 100%），decision 99.1／97.51／100／99.05。把 decision 的 lines 門檻暫時改成 99.9% 時測試失敗，確認每個模組的門檻有作用 |
| `pnpm packages:check` | 通過（build、lint、typecheck、test、打包後的使用端檢查）。`packages/scripts` 的 unit test 是 0 個（原本的 32 個都屬於移除的發布工具） |
| 打包後的使用端檢查加上 `BEDROCK_NODE22`、`BEDROCK_CHROMIUM` | 通過（Node 24.20.0、Node 22.23.5、Chrome for Testing 153 headless shell） |
| CI 的 packages job 在 Node 22（乾淨 clone，Node 24 安裝後切換，`engine-strict` 關掉） | typecheck、build、test（655）、pack 加 `verify-tarball.mjs` 都通過 |
| dist 和搬移前比對 | 見「搬移後的 dist」 |
| Stryker dry run（`--dryRunOnly`） | lifecycle：16 個檔案、4935 個 mutant，初始測試 373 個通過；decision：26 個檔案、5424 個 mutant，初始測試 282 個通過。mutant 數和遷移時相同。完整的 mutation 這一輪沒有跑 |
| `git log --follow` | `packages/bedrock/src/lifecycle/index.ts` 追到 2023-12-07 的 Initial commit；`packages/bedrock/src/decision/index.ts` 追到 verdifold R0（labs #118） |
| 乾淨 clone 的 `pnpm install --frozen-lockfile` | 通過；root lockfile 除了 `@deviltea/merifold` 換成 `bedrock`（`link:packages/bedrock`）以外沒有變，`packages/bedrock/pnpm-lock.yaml` 和原本 merifold 的逐 byte 相同 |
| specdesk `pnpm check`（乾淨 clone） | 通過：123 個測試檔通過、1 個略過，1932 個測試通過、11 個略過（和遷移時相同）；smoke:package、smoke:server 通過。前兩次在機器高負載時（load average 15 到 19，另一個工作同時在跑測試和瀏覽器）分別有 10 個、9 個測試失敗（/tmp 空間不足、逾時、連線被拒），失敗的 6 個檔案單獨重跑 285 個測試全部通過，負載降下來後完整重跑通過 |
| lifecycle 的整合測試 | `tests/lifecycles.test.ts` 32、`lifecycle-lint` 28、`lifecycle-rename` 31、`derived-paths` 22 個測試通過 |
| `smoke:package` 只裝 specdesk 的 tarball | 通過（見「specdesk 的 npm tarball」） |
| Dockerfile（乾淨 clone `docker build`） | 建置成功，三個階段的檢查通過；映像的 `node_modules` 沒有 `bedrock`、`@deviltea`，`.output/server/chunks/nitro/nitro.mjs` 含有 lifecycle 的程式。`node scripts/smoke-image.mjs image` 通過（本機不能改 /etc/hosts，用 `--import` 在 process 裡把 `specdesk.test` 解析成 127.0.0.1）；compose smoke 沒有跑 |
| `node docs/rfc/tools/check.mjs` | 通過 |

## D311 和 expression 的驗證紀錄

2026-12-07 在分支 `feat/bedrock`（`668c88fc`，review 修正之後的 `31b3d4ff` 另外重跑 bedrock 和 specdesk 的檢查）、本機（Linux，12 核，Node 24.20.0）實際執行的結果。specdesk 的 build 和測試在 scratchpad 的乾淨 clone 跑，資料目錄用暫時的 `SPECDESK_HOME`。

| 檢查 | 結果 |
| --- | --- |
| bedrock `test`（含 coverage） | `31b3d4ff`：42 個檔案、682 個測試通過（lifecycle 373、decision 282 和改名前相同，expression 新增 27）；整體 98.79／97.02／99.49／98.81；core 100%，decision 99.08／97.45／100／99.03，expression 97.45／94.95／96.07／97.84，lifecycle 98.93／97.55／100／98.89 |
| `pnpm packages:check`（乾淨 clone，`31b3d4ff`） | 通過（build、lint、typecheck 五份 tsconfig、test、打包後的使用端檢查） |
| CI 的 packages job 在 Node 22（乾淨 clone，`31b3d4ff`） | typecheck、build、test（682）、pack 加 `verify-tarball.mjs` 都通過 |
| 打包後的使用端檢查加上 `BEDROCK_NODE22`、`BEDROCK_CHROMIUM` | lifecycle、decision、expression 都通過（Node 24.20.0、Node 22.23.5、Chrome for Testing 153） |
| `dist` 比對（改名） | 見「D311：命名和共用」：lifecycle、decision 的 `.mjs` 把新名稱換回舊名稱、export 清單排序之後和改名前逐字相同 |
| `dist` 比對（十進位搬到 core） | lifecycle 逐字相同；decision 去掉來源路徑註解之後，158 個頂層宣告區塊完全相同，只差函式宣告的先後 |
| specdesk `pnpm check`（乾淨 clone，`668c88fc` 和 `31b3d4ff` 各一次） | 兩次都通過：123 個測試檔通過、1 個略過，1932 個測試通過、11 個略過；smoke:package、smoke:server 通過。中途的一次執行（改名的 commit，高負載時）有 2 個瀏覽器和 acceptance 測試檔失敗（連線被拒、逾時），單獨重跑 43 個測試全部通過 |
| lifecycle 的整合測試 | `tests/lifecycles.test.ts`、`lifecycle-lint`、`lifecycle-rename`、`derived-paths`、`coverage`、`semantic-gherkin` 共 144 個測試通過；`tests/lifecycles.test.ts` 釘住的 schema sha256 沒有變 |
| Dockerfile（乾淨 clone `docker build`，`668c88fc`） | 建置成功；映像的 `node_modules` 沒有 `bedrock`、`@deviltea`；image smoke 通過；compose smoke 沒有跑 |
| `node docs/rfc/tools/check.mjs` | 通過 |
| 訂單付款 spike | `node docs/research/2026-12-07-order-payment-spike/run.mjs` 的輸出存在 `output.txt`；目錄改名和 review 修正之後重跑，輸出逐字相同 |
| review 的兩個 should-fix | 引用鏈和數值大小的 6 個新測試（`limits.unit.test.ts`），其中 5 個在修正前的程式上失敗（`RangeError: Maximum call stack size exceeded`、算 1677 萬位的大數要 3 秒以上） |

### Mutation testing（D311 和十進位搬移之後）

都是完整、非 incremental 的執行，concurrency 照設定檔（4），在乾淨 clone（`daf18752`；之後到 `31b3d4ff` 的 bedrock 修改只在 expression，不在 mutation 的範圍）。

| target | 分數 | killed | timeout | survived | no coverage | errors | 門檻 90 | 時間 | 遷移時（3f61d15f 以前） |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| lifecycle（4935 個 mutant） | 90.92% | 4453 | 34 | 427 | 21 | 0 | 通過 | 16 分 49 秒 | 90.92%、4453／34／427／21／0（concurrency 4，15 分 19 秒）：完全相同 |
| decision（5424 個 mutant，含搬到 core 的 `decimal.ts` 的 134 個） | 90.52% | 4845 | 52 | 475 | 38 | 14 | 通過 | 74 分 43 秒 | 90.54%、4845／53／474／38／14（concurrency 10，42 分 54 秒）：killed 相同，1 個 timeout 變成 survived |

- decision 這次照設定檔的 concurrency 4 跑（遷移時用 10）。差的 1 個 mutant 在 timeout 和 survived 之間換邊，killed 數相同；timeout 對負載和平行度敏感，這個差異是預期內的。不算 timeout 時，兩次都是 4845／5410 ＝ 89.56%，離門檻的距離沒有改善，遷移時的提醒照舊。
- decision 的 14 個 errors 照舊都在 `schema.ts`（Stryker 不計入分數）。
- expression 不是 mutation 的 target（owner 指定 lifecycle、decision 兩個）。

## F-05 的驗證紀錄

2026-12-08 在分支 `feat/f05-bedrock-capabilities`、本機（Linux，12 核，Node 24.20.0）實際執行的結果。F-05 把 11 §7.4 列的六項分析搬進 `bedrock/lifecycle`（`model-analysis.ts`、`model-fold.ts`、`model-replay.ts`），API 和 specdesk 的改用見 [bedrock-inventory.md](bedrock-inventory.md) 第 8 節。

| 檢查 | 結果 |
| --- | --- |
| bedrock `test`（含 coverage） | 46 個檔案、722 個測試通過（既有的 682 個測試內容沒有改）；新模組 `model-analysis.ts`、`model-fold.ts`、`model-replay.ts` 的 statements／branches／functions／lines 都是 100% |
| specdesk 改前改後的輸出 | `tests/lifecycle-analysis-outputs.test.ts` 的快照在改程式之前的 commit 產生（四份 fixture、cross 模型的完整輸出，400 份固定 seed 的隨機 Lifecycle 的 SHA-256），改用 bedrock 之後不改內容照樣通過；故意弄壞 bedrock 的折疊和反向找 final 時，這個測試和既有的 lint 測試共 7 個失敗 |

### Mutation testing（F-05）

都是完整、非 incremental 的執行，concurrency 照設定檔（4），`stryker.lifecycle.config.json` 的 `mutate` 加上三個新模組。

| 執行 | 分數 | mutant | killed | timeout | survived | no coverage | 新模組（analysis／fold／replay） | 時間 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 搬移後（`a9cdc0ea`、`c9119a82` 的 bedrock） | 91.32% | 5265 | 4771 | 37 | 434 | 23 | 96.31%／100%／96.97% | 18 分 12 秒 |
| 補測試後（`1f6d3ddc`） | 91.47% | 5265 | 4779 | 37 | 428 | 21 | 99.54%／100%／100% | 17 分 44 秒 |
| 參考：F-05 之前（D311 之後） | 90.92% | 4935 | 4453 | 34 | 427 | 21 | — | 16 分 49 秒 |

- 第一次在新模組存活的 9 個 mutant：每個快照、每一步扣的 1 單位（拿掉之後工作量少算），內部錯誤被當成上限用完，已驗證的邊求值失敗、走到索引外的快照（兩個防禦性的檢查沒有測試走到），可達圖的 `status` 字串，`ReachableAnalysisLimit`（F-05 review 前叫 `AnalysisLimit`）的訊息。前五類補了測試（預算的確切計數、用 spy 讓求值器回傳不該有的結果），`status` 改成只有 `complete` 才往下算。
- 剩下的 1 個是 `ReachableAnalysisLimit` 的錯誤訊息改成空字串：這個例外只在分析內部轉成 incomplete，訊息不會出現在任何結果裡，是等價的 mutant。
- 既有模組的存活數和 F-05 之前相同（428 減掉新模組的 1 個是 427）。

## W-03a 的驗證紀錄

2026-12-08 在分支 `test/w03a-decision-mutation`、本機（Linux，12 核，Node 24.20.0）實際執行的結果。W-03a 只補 `bedrock/decision` 的測試，讓不算 timeout 的 mutation 分數也達到 90%（D315）。正式程式、`stryker.decision.config.json` 和 vitest 設定都沒有改。

| 檢查 | 結果 |
| --- | --- |
| `dist/decision` 改前改後 | 在 `87cd8711` 和補完測試之後各 build 一次，`index.mjs`（`6e53d102…a9834`）和 `index.d.mts`（`210cd5ed…a49d`）逐位元相同（兩個檔案的完整 sha256 是 `6e53d102cabc5e60cdd545139b9b63ec1079288b29eaea49e61190977aca9834`、`210cd5ed06e5c77fcd3fe41cbc50264efb79da204fc4ef1b8212f7e95c9da49d`） |
| decision 的測試 | 282 個增加到 324 個（review 前 321 個），都放在原本模組旁邊的 `*.unit.test.ts`；既有測試的內容沒有改，只在 `schema.unit.test.ts` 的不合法清單加了 3 筆資料 |

### Mutation testing（W-03a）

都是完整、非 incremental 的執行，concurrency 照設定檔（4），每次先刪掉 `reports/mutation` 和 `.stryker-tmp`。mutant 總數 5424，其中 14 個 errors 都在 `schema.ts`，不計入分數，所以分母是 5410。

| 執行 | 算 timeout 的分數 | 不算 timeout 的分數 | killed | timeout | survived | no coverage | errors | 時間 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 補測試前（`87cd8711`） | 90.52% | 89.56% | 4845 | 52 | 475 | 38 | 14 | 67 分 54 秒 |
| 補測試後（`e77a2dec`） | 92.33% | 91.39% | 4944 | 51 | 385 | 30 | 14 | 75 分 41 秒 |

- 補測試前的結果和 D311 之後那次（4845／52／475／38／14）完全相同。
- 補測試後的執行在 `e77a2dec`。之後的 `07e3dc6a` 只在同一個測試補回一個 `inspectDecision` 的斷言，走的是已經被 killed 的路徑，所以沒有重跑；理論上只會讓 killed 變多。
- PR review 之後又改了測試（見下面「review 後的調整」），沒有重跑完整 mutation。上表是最後一次完整執行的數字；調整後的數字是用手動改壞原始碼逐一確認的估計。
- 變成 killed 的 99 個 mutant 來自 92 個 survived、6 個 no coverage 和 1 個 timeout（`lowering.ts` 的 `count === 0` 改成 `true`；這次由既有的測試在逾時之前偵測到，timeout 和 killed 之間的換邊和負載、執行順序有關，不是新測試的效果）；另外 2 個原本 no coverage 的變成 survived。新測試涵蓋的行為：
  - 分析目標的驗證：數字和字串的路徑片段不能混用、`invocationPath` 的項目不是路徑或指向不是 call 的位置時是 `query-error`、經過結果節點和 binding 的 call 都能當成目標、第一次求值的 binding 可以重放。
  - assertion 只有在求值失敗時才可行：結果是 `invalid`、`vacuous` 維持 `unknown`、報告是 `complete`，有限窮舉的結果相同。
  - 反事實只在目標所在的 branch 節點求值；反事實求值失敗時實際的求值照樣成功。
  - 比較：多一個輸入就是介面不相容、同一個 handle 比較時三個問題都是 `absent`、兩邊 root contract 都拒絕的輸入算相同的觀察、有限搜尋找到沒有要求的差異之後繼續找要求的差異。
  - 型別診斷的位置：predicate 的左右運算元、`in` 的主詞、巢狀投影、record 欄位、binding 宣告；result 在 assertion 以外不推論型別；經過另一個 binding 先走到的 binding 只回報一次；純量的義務沒有 `field`。
  - schema：陣列的每一項都檢查、`null` 不會讓變體判別出錯、沒有判別欄位時採用最深的錯誤、有判別欄位時不被更深的錯誤取代、schema 解讀有自己的工作量上限；布林 literal 的值必須是布林、enum 的值必須是字串。
  - 求值：INPUT_DOMAIN 附上 `inputPath`、後面的 call 失敗時只結束仍在執行的 invocation、每個布林 literal 和運算元都計費、`traceLimit` 不合法時的訊息、輸入過深或陣列過大時 `INPUT_INSPECTION_LIMIT` 的訊息。
  - 攤平：predicate 裡的 call（`all` 的參數、比較的右邊、`in` 的選項、被呼叫端的 branch 條件）的 `invocationPath`、root constraint 的 call 不當成節點的來源、record literal 的欄位投影直接換成值、assertion 用到的 binding（record 欄位名稱剛好是 `binding` 時也不誤判）。
  - 其他：十進位的錯誤訊息、各種零的寫法彼此相等、`getDecisionPaths` 的 condition 表和選項錯誤訊息、enum 值域不接受拼法相同的數字、有限和符號兩種證明的診斷完全相同，以及攤平和最佳化的原因字串。
- 最後一次完整執行剩下的 385 個 survived 和 30 個 no coverage 分成下面幾類（review 後的增減見下一節）。`lowering.ts`（68 個）、`numeric-theory.ts`（30 個）、`solver.ts`（22 個）只抽樣看過，沒有逐一證明等價。其他檔案的存活者逐一看過並判斷，但這個判斷不完整：review 時在 `analysis.ts` 又找到 4 處能用公開 API 分辨的存活者（下一節），所以「逐一看過」不代表剩下的都已證明等價。
  - 資源計數（約 120 個）：拿掉 `budget.tick()`、成本 ±1、上限從 `>` 改成 `>=`。結果只有在工作量剛好落在上限時才會不同；要殺掉只能把確切的計數寫進測試，等於測私有的成本模型，所以不補。
  - 防禦性的 invariant（約 15 個，多數是 no coverage）：`own()`、`scalar()`、`Lowering invariant`、`unresolved call` 這類檢查，已驗證的 definition 走不到。`execute()` 對結構不合法的 definition 丟出的 invariant（`structure.diagnostics.length` 的檢查和它的訊息）也屬於這一類：公開 API 只接受驗證過的 handle，走不到這裡。
  - 不會出現在任何公開結果裡的內部細節：例如 `InspectionLimit` 在 schema 解讀用完工作量時的訊息（公開結果只回報 `INSPECTION_LIMIT`）、`replayCounterfactual` 在反事實失敗時是否留下值是 `undefined` 的 `matches`、`parseNumeric` 對零的 `digits` 是 `'0'` 還是空字串（比較時零在讀 `digits` 之前就回傳）。
  - 前提已經保證的條件：例如 `sameScalar` 只在兩邊型別相同時檢查 enum，所以 `||` 改成 `&&` 沒有差別；比較的兩個輸出值域相同，record 和純量的判斷改寫沒有差別；`read()` 已經擋掉經過原始值的路徑，selector 的部分條件因此多餘；可選串連（`?.`）在值必定存在的位置。
  - 只影響效能：快取、`visited`、提早 `break`、多算一次 trace、對所有 unknown 都先試有限備援。
  - 啟發式和 witness 的選擇：`finite-theory.ts` 的排序、solver 的變數順序。換了之後 witness 可能不同，但仍然滿足條件，契約沒有規定是哪一個。
  - 化簡：`lowering.ts` 的 `and`／`or` 化簡、`left === right` 的 `eq` 化簡，在 solver 這一層等價。
- 51 個 timeout 幾乎都是改掉迴圈的前進條件（拿掉 `stack.pop()`、清空 `while` 的內容、`i--` 改成 `i++`）或停用預算（`Budget.tick` 的 `-=` 改成 `+=`），讓同步的程式進入無窮迴圈或沒有上限的計算。Vitest 的逾時中斷不了同一個執行緒裡的同步迴圈，不改正式程式就沒辦法用有界的測試讓它們變成 killed。
- 成本模型的例外：有兩個新測試依賴內部的成本常數，目的是確認資源有上界，不是固定成本模型。成本常數改了的話，這兩個測試要重新調整。
  - `evaluation.unit.test.ts` 的「charges every boolean literal and boolean operand」：100 個比較在 `EvaluationBudget(200)` 下必須用完預算。依據是每個 literal 和運算元至少計 1 單位；如果某一項變成不計費，或計費變成 `NaN`，預算就不會用完。
  - `shape.unit.test.ts` 的「bounds schema interpretation work separately from snapshot work」：4 萬個比較運算式的快照要在快照上限（1,000,000）內，schema 解讀的工作量要超過同樣的上限。資料量是照目前每個節點的檢查成本挑的；原本用 20 萬個 constraint，在 Stryker 插樁後超過 Vitest 預設的 5 秒，所以縮小資料量並把逾時放寬到 30 秒，斷言全部保留。

### review 後的調整（W-03a）

PR review 之後只改測試，沒有重跑完整 mutation。每一項都在本機手動改壞原始碼確認：新測試在改壞後失敗，原始碼還原後通過；拿掉的斷言則確認改壞後整組 decision 測試照樣通過。

- 補 4 個只用公開 API（`analyzeDecision`）的測試，估計多殺 8 個 mutant：
  - root constraint 裡的 call 呼叫的 callee 節點可以查 reachability（`analysis.ts` 的 `'constraints'` 改成空字串，1 個）。
  - `invocationPath` 有兩項、第一項不是 call 時回報 `query-error`，不會帶著不存在的範圍繼續解析第二項（`if (!next)` 改成 `false`，1 個）。
  - shadowing 的可行性查詢沒有結論時，退回有限分析得到 `shadowed`、報告是 `complete`（`possible.status === 'unknown'` 的條件和 block，3 個）。
  - assertion 證明成立但 vacuity 不明時，報告是 `incomplete`（summarize 的 `'vacuous' in item && item.vacuous === 'unknown'`，3 個）。
- 拿掉只在殺等價 mutant 的內部斷言，估計 5 個 mutant 從 killed 變回 survived，都歸在上面的「防禦性的 invariant」和「不會出現在任何公開結果裡的內部細節」：
  - schema 解讀上限的 `InspectionLimit` 訊息（1 個）。
  - 結構不合法時的 invariant 訊息和檢查（2 個）。
  - 反事實失敗時的 `matches`（1 個）。
  - 零的 `digits`（1 個；`values.unit.test.ts` 改成斷言各種零的寫法彼此 `compareNumeric` 為 0、`equalValues` 為 true）。
- 快照預算的兩個訊息改成透過 `evaluateDecision` 傳入過深或過大的輸入，斷言公開的 `INPUT_INSPECTION_LIMIT` 訊息；改壞任一個訊息時這個測試照樣失敗。
- 調整後的估計：killed 4944 − 5 + 8 ＝ 4947。不算 timeout 的分數是 4947／5410 ＝ 91.44%，算 timeout 的分數是（4947 ＋ 51）／5410 ＝ 92.39%。只算拿掉的 5 個、不算新增的 8 個時，分別是 4939／5410 ＝ 91.29% 和 4990／5410 ＝ 92.24%，都 ≥ 90%。

## W-03b1 的驗證紀錄

2026-12-09 在分支 `feat/w03b1-core-scalars`、本機（Linux，12 核，Node 24.20.0）實際執行的結果。

| 檢查 | 結果 |
| --- | --- |
| decision 改前改後（驗收第 1 點） | 用 `17e047c9`（main）和這個分支各 build 一次 `dist/decision`，對 1,063 份定義逐項比較 `inspectDecision`、`defineDecision`，以及合法的 982 份的 `getDecisionGraph`、`getDecisionPaths`、`evaluateDecision`、`traceDecision`（每份 12 組輸入）、`analyzeDecision`（reachability、shadowing、assertion）、`compareDecisions`（和自己、和介面相同的另一份）、`flattenDecision`、`optimizeDecision`，一共 33,446 項，結果的 JSON 全部相同。定義來自 `fixtures/decision`（3 份）、既有 decision 測試執行時傳給 `defineDecision` 的 660 份（暫時在 `defineDecision` 插樁收集，不在 commit 裡），和 400 份隨機產生的定義 |
| decision 的測試 | 既有 23 個測試檔的內容沒有改；新增 `scalar-domains.unit.test.ts`（28 個測試，含和 BigInt 整數單位 oracle、改寫成整數單位的定義比較的性質測試） |
| coverage | 每個模組都 ≥ 90%（core 100%、decision 99.15%、expression 99.66%、lifecycle 99.02%，statements） |

### Mutation testing（W-03b1）

都是完整、非 incremental 的執行，concurrency 照設定檔（4）。分數的分母不含 errors（schema 的 enum 變體和 TypeScript 型別錯誤）。

| 執行 | 算 timeout 的分數 | 不算 timeout 的分數 | killed | timeout | survived | no coverage | errors | 時間 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| decision（`f1c5bfb1`） | 91.86% | 90.98% | 5152 | 50 | 415 | 46 | 17 | 98 分 23 秒 |
| decision（`452c4084`，補測試之後） | 92.28% | 91.42% | 5177 | 49 | 407 | 30 | 17 | 87 分 57 秒 |
| expression（`85d3603b`） | 94.80% | 94.25% | 3063 | 18 | 168 | 1 | 1 | 9 分 57 秒 |

- decision 的 mutant 從 W-03a 的 5424 個增加到 5680 個（新程式 256 個）；W-03a 補測試後不算 timeout 的分數是 91.39%。`f1c5bfb1` 那次執行顯示 `compareDecisions` 比較 decimal、money 值域的程式沒有測試涵蓋（comparison.ts 的 17 個 no coverage），`452c4084` 補上比較、money 輸出的強制驗證和格點合併的測試（killed 多 25 個、no coverage 少 16 個）。

- expression 是新的 target（D325）：mutate `src/expression` 和 core 的 `lattice.ts`、`scalar.ts`、`unit.ts`。剩下的存活者大多是等價的 mutant：內部例外的訊息（`DivisionByZero`、`Limit` 不會出現在公開結果）、JSON Schema pattern 的寫法換成語意相同的 regex、`keys()` 的選填欄位清單多一個名稱、只影響遞迴深度的求值前置順序（本機的 Vitest 會用完呼叫堆疊而失敗，Stryker 的 runner 不會）、回報錯誤之後的回傳值，以及走不到的 0 邊界（例如 `< 0n` 改成 `<= 0n`，0 在那裡不可能出現）。
- decision 的存活者在既有模組的分類和 W-03a 相同；新程式的存活者主要是走不到的條件（例如不是 money 的值域讀不到 `currency`，所以 `type.type === 'money'` 改成 `true` 沒有差別）。

### review 之後的修正（W-03b1）

獨立 review 之後照 owner 的 D369、D370 和 review 的意見修改，兩個 target 都重跑完整的 mutation。

| 執行 | 算 timeout 的分數 | 不算 timeout 的分數 | killed | timeout | survived | no coverage | errors | 時間 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| decision（`07e33d0c`） | 92.09% | 91.23% | 5213 | 49 | 422 | 30 | 17 | 93 分 5 秒 |
| expression（`edefcefe`，之後的 commit 沒有改 expression） | 94.91% | 94.45% | 3082 | 15 | 165 | 1 | 1 | 8 分 57 秒 |

- D369：expression 的輸入、範圍端點和字面值依數學上的值判斷，JSON Schema 接受格點上的值的結尾零；decision 的 decimal 輸出值域把 integer、number 的值寫成 decimal。既有的值域原樣回傳。改前改後的比較重跑一次：1,068 份定義（這次收集到 665 份測試定義）、33,136 項，0 項不同。
- D370：單位名稱和 enum 值的字元規則。
- decision schema 的預算：decimal、money 的變體只在 `type` 相同時檢查，只用既有型別的定義花的預算和 main 相同。回歸測試 `schema-budget.slow.unit.test.ts` 固定 main 的門檻（52,627 個字面值合法、52,628 個用完預算），修正前是 45,451 個就用完；插樁後一次要幾十秒，所以 decision 的 mutation 設定排除 `*.slow.unit.test.ts`。
- BigInt oracle 的視窗改用公式裡最粗的格點步長（原本只看變數自己的步長，review 找到 `integral(x, 0) ∧ 0.2 < x` 的反例）。
- JSON Schema 和範圍端點檢查位數上限；比較的位置依文件順序；D344 的掃描涵蓋整個套件，既有的 SpecDesk 字樣列在 `format.unit.test.ts` 的 `KNOWN_MENTIONS`，只能變少。
- `.github/workflows/mutation-packages.yml` 另外用 `packages/scripts/mutation-score.mjs` 檢查不算 timeout 的分數 ≥ 90。

## W-03c1 的驗證紀錄

2026-12-09 在分支 `feat/w03c1-decision-tables`、本機（Linux，12 核，Node 24.20.0）實際執行的結果。

| 檢查 | 結果 |
| --- | --- |
| 決策圖改前改後（驗收第 5 點） | 用 `1626ce7e`（main）和這個分支各 build 一次 `dist/decision`，對 1,954 份定義逐項比較 `inspectDecision`、`defineDecision`，以及合法的 1,449 份的 `evaluateDecision`、`traceDecision`（每份 12 組輸入）、3 種 `getDecisionGraph`、`getDecisionPaths`、`analyzeDecision`（reachability、shadowing、assertion）、`compareDecisions`、`flattenDecision`、`optimizeDecision`，加上 `decisionSchema`，一共 51,764 項，結果的 JSON 全部相同。定義來自既有 decision 測試執行時傳給 `defineDecision` 的 1,354 份（暫時插樁收集，不在 commit 裡）和 600 份隨機產生的定義。對照組：把分支 build 的一個錯誤訊息改掉，比較找到 3,362 項不同 |
| schema 預算 | 決策圖的 schema 和 `checkShape` 沒有改；`schema-budget.slow.unit.test.ts`（52,627 個字面值合法、52,628 個用完預算）照樣通過 |
| 決策表和暴力 oracle | `table-oracle.unit.test.ts`：150 張隨機表，每張列舉全部輸入（至少 1,000 組），命中的規則、決定的那組規則、狀態、輸出和不可能的組合都和 oracle 相同 |
| coverage | 每個模組都 ≥ 90%（core 100%、decision 99.31%、expression 99.67%、lifecycle 99.02%，statements）；`table.ts`、`table-define.ts` 100% |

### Mutation testing（W-03c1）

完整、非 incremental 的執行，concurrency 照設定檔（4）。分數的分母不含 errors。

| 執行 | 算 timeout 的分數 | 不算 timeout 的分數 | killed | timeout | survived | no coverage | errors | 時間 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| decision（`222d8696`） | 93.00% | 92.25% | 6020 | 49 | 427 | 30 | 17 | 99 分 26 秒 |

- mutant 從 W-03b1 的 5731 個增加到 6543 個（新程式 812 個）。既有模組的結果和 W-03b1 最後一次（`07e33d0c`）逐項相同：killed 5213、timeout 49、survived 422、no coverage 30、errors 17。
- 新程式（`table.ts`、`table-define.ts`）807 個 killed、5 個 survived：4 個是選填欄位清單的 `[]` 換成 `["Stryker was here"]`（等價），1 個是 money 型別的檢查鏈 `&&` 改成 `||`，只在型別已經回報錯誤時影響要不要繼續檢查。
- 第一次只對新程式跑的分數是 89.86%：錯誤訊息沒有測試、編譯和檢查混在一起產生等價的 mutant。改成先檢查再編譯、拿掉多餘的判斷、斷言每個 diagnostic 的 message 之後是 98.40%。

### review 之後的修正（W-03c1）

照 owner 的 D371（落在不可能的組合裡的輸入是值域之外）和獨立 review 的意見修改（`33ad663a`）：enum 的成員檢查改用集合、define 加上工作量上限、oracle 的產生器補上 money 輸出、指向其他輸出的 deny、`-0` 和 number 的字面值、不可能的組合。

| 執行 | 算 timeout 的分數 | 不算 timeout 的分數 | killed | timeout | survived | no coverage | errors | 時間 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| decision（`33ad663a`） | 92.99% | 92.25% | 6079 | 49 | 432 | 30 | 17 | 99 分 12 秒 |

- 新程式 876 個 mutant，866 個 killed、10 個 survived。存活的有這幾類：
  - enum 集合的快取（每次重建集合結果相同，只有速度不同；計時測試在 `*.slow.unit.test.ts`，不在 mutation 範圍）；
  - 工作量計算裡 `+ 1` 改成 `- 1` 這類只改變數量、不改變結果的 mutant；
  - 選填欄位清單的 `[]`；
  - money 型別檢查鏈的 `&&`；
  - 重新丟出非預期例外的條件。
- 既有模組的結果和 W-03b1 最後一次逐項相同（killed 5213、timeout 49、survived 422、no coverage 30、errors 17）。
- 決策圖改前改後的比較重跑一次：1,954 份定義、51,764 項，0 項不同。
- 大 enum：300,000 個值、一格列出全部的值，修正前 define 要 59.05 秒，修正後不到 1 秒（`table-budget.slow.unit.test.ts`）。

## W-03c2 的驗證紀錄

2026-12-09 到 12-10 在分支 `feat/w03c2-box-analysis`、本機（Linux，12 核，Node 24.20.0）實際執行的結果。

| 檢查 | 結果 |
| --- | --- |
| 決策圖改前改後（D305、D310） | 用 `54972fe0`（main）和這個分支各 build 一次 `dist/decision`，照 W-03c1 的做法對同一批 1,954 份定義（既有測試收集的 1,354 份和 600 份隨機產生的）比較 51,764 項，結果的 JSON 全部相同。對照組：把分支 build 的一個錯誤訊息改掉，比較找到 3,362 項不同 |
| 決策表的 define、match 改前改後 | 同樣兩份 build，1,500 張隨機產生的表（包括寫錯的）比較 define 的結果，以及合法的表的每一組輸入和缺欄時的 match，一共 15,029 項，0 項不同；對照組（改兩個錯誤訊息）74 項不同 |
| 分析和暴力 oracle（驗收第 5 點） | `table-analysis-oracle.unit.test.ts`：200 張小的有限值域上的隨機表，加上隨機的排除區域，每一項的區域展開成輸入的集合都和 oracle 相同，區域裡的方塊互不相交，見證用 match 得到同樣的狀態 |
| 沒有界的數值欄（驗收第 5 點的性質） | 120 張拿掉 `min`、`max` 的隨機表，在每個儲存格和每個區域的端點和前後一格取樣（至少 5,000 點，涵蓋每一段）：缺口和各規則決定的區域互斥、聯集等於可能的值域，每一點命中、決定的規則和矛盾都和 oracle 相同 |
| 轉成 First Match 圖（驗收第 5 點） | 150 張隨機表（一半沒有界）轉成決策圖，`analyzeDecision` 的 reachability 判斷缺口和矛盾存不存在，和方塊代數、強制改用 solver 的結果都相同；solver 的見證用 match 得到同樣的狀態、不落在排除的區域。決策圖的強制驗證用完自己預算的少數幾筆不比較（測試要求少於 15 筆） |
| 比較和 mutant 對暴力 oracle | `table-compare.unit.test.ts`：60 張隨機表各和它的 mutant、換 hit policy、規則反過來、少一條規則、拿掉不可能的組合的版本比較，結果不同的輸入剛好落在一個差異的方塊裡、兩邊的結果相同，六種差異都出現。`table-mutants.unit.test.ts`：80 張隨機表，抓到、等價、存活的判斷和 oracle 一致，存活的見證真的分辨得出兩張表 |
| 結束條件 3 的兩張表 | 轉寫成 bedrock 格式的 fixture（見下面）之後，結果和 specdesk 測試記錄的 P1-20 檢查器、試作的結果相同：狀態 × 操作表 unique 下可能的組合 170、缺口 19、重疊 29、矛盾 48，deny-overrides 下缺口 19、沒有重疊和矛盾；git 失敗表加上後來的兩條規則之前缺 push × staleLease、refLocked，之後只剩 R8、R9 的矛盾，`projectEvent` 的區域是 credentialsFailed 8 組、none 9 組（和 P1-20 的 guard 結果 occurs 8、absent 9 相同） |
| 改壞實作 | 17 種改法，每一種都有測試失敗：complement 少減一格、相鄰的區間不合併、規則的區間不裁到欄的範圍、切割時漏掉後面的欄、deny-overrides 不看 deny 規則、重疊不限 unique、輸出值的區域只算決定的輸入、不可能的組合不從值域拿掉、solver 的「至少兩組」寫成「至少一組」、solver 不排除不可能的組合、solver 不寫數值的範圍、新增和失去覆蓋對調、比較不檢查 enum 的值的集合、mutant 的開閉互換寫錯、比較不完整也算等價、不一致的向量也拿來抓 mutant、方塊數不檢查 |
| benchmark（驗收第 8 點） | `pnpm --filter bedrock run benchmark:decision-table`，數字見 [決策表的分析](../../packages/bedrock/docs/decision/table-analysis.md)的「量測」：兩張實際的表 141 和 17 個方塊、2 ms 以內；1,000 條規則的級距表、權限矩陣、隨機 first 表都在預算內完成（31 到 41 ms）；隨機產生、條件互相重疊的 1,000 條規則 unique、deny-overrides 表超過 100,000 個方塊，0.6 秒內改用 solver 回答 |
| 大 enum | 300,000 個值的 enum 欄，分析和比較不到 1 秒（`table-budget.slow.unit.test.ts`） |

### 結束條件 3 的兩張表的 fixture

bedrock 不能引用 specdesk 的檔案（D344），所以把兩張表轉寫成 bedrock 決策表格式的中性 fixture，放在 `packages/bedrock/fixtures/decision/tables/`：

| fixture | 來源 | 轉寫 |
| --- | --- | --- |
| `project-state-operations.json` | `tests/fixtures/decision-tables/project-state-ops.json`（P1-20 的格式） | 條件改成 `inputs`：`op` 照原本的 domain 寫成 enum；引用 Lifecycle 的 `setup`、`cred`、`arch` 用測試 stub 的 `lifecycleStates` 寫成 enum。輸出 `allowed` 寫成 enum。規則 ID 不變；不可能的組合拿掉 `why`，ID 寫成 `infeasible1`。deny-overrides 的變體在測試裡加上原本的 `deny`（`allowed` 是 `no`） |
| `git-failure.json` | `tests/fixtures/decision-tables/git-failure.json` | 條件 `gitOp`、`signal` 和輸出 `projectEvent`、`action` 照原本的 domain 寫成 enum；規則 ID 不變；拿掉不可能的組合的 `why`；`guards` 不進 bedrock（D344）。「拿掉後來的兩條規則」的變體在測試裡拿掉 `d237RuleIds` 列的 `R1b-stale-lease`、`R1c-ref-locked` |

轉寫只改寫法，涵蓋的組合不變。W-03e 照 D365 改寫 specdesk 的兩張表之後，編譯出來的 bedrock 表（名稱是 ID 衍生的名稱）和這兩份 fixture 的結果應該相同。

### Mutation testing（W-03c2）

完整、非 incremental 的執行，concurrency 照設定檔（4）。分數的分母不含 errors。

| 執行 | 算 timeout 的分數 | 不算 timeout 的分數 | killed | timeout | survived | no coverage | errors | 時間 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| decision（`6e6cec74`） | 93.74% | 92.95% | 7335 | 62 | 464 | 30 | 16 | 124 分 0 秒 |

- mutant 從 W-03c1 的 6,607 個增加到 7,907 個。新模組（`table-box.ts`、`table-analysis.ts`、`table-compare.ts`、`table-mutants.ts`、`table-solver.ts`）1,276 個：killed 1,236、timeout 7、survived 33，不算 timeout 96.87%。`table-define.ts`（加上排除區域的檢查）757 個、survived 10，和 W-03c1 相同的那幾類；`table.ts` 全部 killed。
- 其他既有模組：killed 6,099、timeout 55、survived 431、no coverage 30、errors 16；和 W-03c1 的差別（timeout 多 6、errors 少 1）是插樁之後的計時差異，存活的 mutant 沒有增加。
- 新模組存活的 33 個都是等價的 mutant：
  - bigint 和 undefined 比較一定是 false，`>` 換成 `>=`、排序比較子裡相等的分支、合併區間時多餘的 `undefined` 判斷，結果都一樣；
  - 方塊的 key 和合併迴圈：key 裡的分隔字串、空欄位的寫法，以及合併迴圈多跑一輪或少一個提早結束的條件；
  - 決定結果的快取（只影響速度）、重新丟出非預期例外的條件、位元遮罩陣列的長度；
  - 輸出值 key 裡數值的標記、enum 型別 key 的標籤、solver 裡 `lte` 的字串（換成空字串之後仍然當成不嚴格的比較）、mutant 產生時跳過 boolean 欄（boolean 的條件沒有端點）。
- 第一次只對新模組跑的分數是 92.09%（存活 107 個）。多半是多餘的判斷產生的等價 mutant（first 的 label 本來就只有一位、solver 的常數不看型別、unique 不需要另外的矛盾 formula），改成直接的寫法；另外補上分組的順序、輸出依數學上的值比較、decimal 欄的 mutant、solver 後援保留欄的範圍、只有矛盾 unknown 的 incomplete 等測試，之後是 96.47%（算 timeout 97.02%）。

### review 之後的修正（W-03c2）

照獨立 review 的意見修改（`93d71546`）：

| 問題 | 修改 | 修正前失敗的測試 |
| --- | --- | --- |
| 計算量只算欄數：很多段的聯集是兩層迴圈，很大的 enum 遮罩用 `toString(36)` 建 key | 每一格照大小計（數值欄是兩邊的區間數，enum 欄每 1,024 個值一單位）；聯集的交集改成一次走完的線性做法；合併時遮罩換成編號 | `table-analysis.unit.test.ts` 的「charges unions of many points」（修正前在 2,000 單位內就算完）；`table-budget.slow.unit.test.ts` 的 300 × 300 個點（修正前 55.5 秒）、「charges large enum masks by their size」（修正前同樣的預算內就算完）和「merges boxes without turning enum masks into long strings」（修正前合併時呼叫 `toString(36)`） |
| 比較兩兩配對所有的方塊 | 先依結果分組、每組合併方塊，只拿結果不同的組取交集，每一次交集都計入預算 | 3 個 enum 欄各 44 個值、和自己比較（修正前 123 秒） |
| mutant 的判斷沒有整體預算、每個都重新 define 和完整比較 | 共用一份預算，用完之後沒被抓到的是 `unknown`；原表的可能的值域只算一次；每個 mutant 只看新舊條件的對稱差（用原本的規則切割、記下每一條命中的規則，mutant 的結果把那一位反過來），不重新 define；mutant 只產生到上限為止 | 級距表和隨機表各 200 個 mutant（修正前 20.3 秒，上限 10 秒）；300 × 300 個點的表的 mutant（修正前 21 秒，候選有 180,000 個） |
| 輸出區域只看單一值：同一個輸入上兩條規則給 A、B 時，A、B 的區域都是空的 | 依決定結果的規則在那個輸出上給出的值的集合分組；11 §8 的〔推得〕改寫成「集合 ⊆ values 算產生、沒有交集算不產生」，和 P1-20 在任意 `values` 下相同 | 「lists the inputs where the deciding rules give several values」；oracle 改成依集合比較 |
| 開閉互換和 ±格點的 mutant 重複 | 同一條規則、同一欄改完之後涵蓋的值（格點上、欄的範圍裡的閉區間）相同的只留第一個 | 「keeping one of each meaning」（修正前 15 個，修正後 11 個） |
| 測試向量的欄名、輸出名稱不檢查 | 缺 `inputs`、少欄、多欄、輸出名稱不存在是 `QUERY_INVALID` | 「rejects invalid vectors and options」 |
| mutant define 失敗時用 `!` 假設成功 | mutant 不再重新 define：直接換掉那條規則編譯後的條件（`compileWhen`），用 `matchCompiled` 判斷向量 | （沒有失敗路徑可以測） |

「修正前失敗」是把實作換回 `e7b3a715`、跑修正後新加的測試得到的結果（測試檔照新的版本）。

- 時間（2026-12-10 本機）：300 × 300 個點的表分析 0.6 秒（incomplete）、比較 0.35 秒、200 個 mutant 0.09 秒；300,000 值的 enum 20 + 20 條規則 0.44 秒、30 + 30 條規則 0.93 秒；3 × 44 的表和自己比較 1.2 秒。完整的數字見[決策表的分析](../../packages/bedrock/docs/decision/table-analysis.md)的「量測」。
- 決策圖和決策表改前改後重跑：1,954 份定義、51,764 項，0 項不同；決策表 define、match 15,029 項，0 項不同（match 抽出 `matchCompiled`，行為不變）。
- coverage：decision 99.24%（lines），新檔案 98.8%–100%。

完整、非 incremental 的 decision mutation（`93d71546`）：

| 執行 | 算 timeout 的分數 | 不算 timeout 的分數 | killed | timeout | survived | no coverage | errors | 時間 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| decision（`93d71546`） | 93.76% | 92.99% | 7478 | 62 | 472 | 30 | 16 | 126 分 25 秒 |

- mutant 8,058 個。新模組 1,426 個：killed 1,377、timeout 8、survived 41，不算 timeout 96.56%。既有模組（含 `table-define.ts` 757 個、survived 10，`table.ts` 144 個全部 killed）和上一次相同：survived 431、no coverage 30、errors 16。
- 新模組存活的 41 個，39 個是等價的：bigint 和 undefined 的比較、區間排序和線性交集裡相等時先走哪一邊、合併方塊的 key 字串和迴圈條件、空區域的 key、預算的預設欄位、決定結果的快取、預算用完之後是否再試一次（再試也會立刻用完）、重新丟出非預期例外、遮罩陣列的長度、輸出值 key 的標記、solver 的 `lte` 字串、跳過 boolean 欄。
- 另外 2 個不是等價的，跑完之後補上測試（這次的分數沒有包括）：
  - mutant 判斷時 first 下不記完整的命中規則（`refine(..., true)` 改成 `false`）：隨機測試剛好沒有產生「後面的規則輸出相同」的情形。補上「looks past the first matching rule under first」。
  - 輸出值集合的 key 拿掉分隔字串：要 13 個以上的值才會撞（`{v1, v2}` 和 `{v12}`）。補上「keeps value sets apart even when their positions read the same without separators」。
  - 兩個測試都確認過：把那一處改回 mutant 的寫法時失敗。

### owner 決定之後的修正（W-03c2，D372、D373）

2026-12-10 owner 在 W-03c2 的 review 確認兩點，記成 D372、D373，寫進 11 §6「微調的種類」：

- D372：mutant 不改不可能的組合，只改規則的儲存格。實作原本就是這樣，沒有改。
- D373：單一的值 v 當成閉區間 v～v 套用端點 ±格點，只產生 v−格點～v 和 v～v+格點。實作原本是整個值 ±格點（產生 v−格點、v+格點），改成只移一端：`decrease` 改成 `{ gte: v−格點, lte: v }`，`after` 是 `{ bound: 'gte' }`；`increase` 改成 `{ gte: v, lte: v+格點 }`，`after` 是 `{ bound: 'lte' }`。
- 同時：改完之後和原本的儲存格涵蓋的值相同的 mutant 不產生（v 是欄的 `min` 時往下的那一個、端點在欄的範圍外的區間）。原本會產生、再被判成等價。去重照舊。

| 檢查 | 結果 |
| --- | --- |
| 測試 | 「treats a single value v as v～v and moves only one end」：件數 = 3（欄 1～10）只產生 2～3 和 3～4；件數 3 的向量兩個都抓不到，件數 2、4 各抓到一個；v 是 `min`、`max` 時往外的那一個不產生；decimal scale 3 的 0.5 產生 0.499～0.5 和 0.5～0.501。既有測試照新的寫法改（例子表的 `3` 現在是 `2～3`、`3～4`，件數 3 的向量不再抓到） |
| 改壞的確認 | 改回整個值 ±格點：3 個測試失敗；拿掉「和原本相同的不產生」：2 個測試失敗 |
| `table-mutants.ts` 的 mutation（只 mutate 這個檔案） | 不算 timeout 98.66%（killed 368、survived 5、timeout 0、no coverage 0）。存活的 5 個都是等價的：空區域的 key、預算用完之後是否再試一次（再試也會立刻用完，3 個）、重新丟出非預期例外 |
| 其他 | `pnpm packages:check`、`pnpm typecheck`、`node docs/rfc/tools/check.mjs` 都 exit 0 |
- CI 的修正：`cc13819e` 的 Node 22 job 在「300,000 值的 enum，30 + 30 條規則」的計時測試超過 5 秒（5.7 秒，coverage 插樁之後）。牆鐘時間的上限在不同機器上不穩，也證明不了修正前會失敗（本機修正前 10.4 秒，換成 40 + 40 條規則也只要 19 秒）。所以這個計時測試改成 40 + 40 條規則、上限 20 秒，只當成不會退化成幾十秒的保險；修正前會失敗的證據改由兩個不靠時間的測試提供：「charges large enum masks by their size」（16,384 個值的遮罩一次 17 單位，同樣的表在 1,000 單位內算不完；修正前算完）和「merges boxes without turning enum masks into long strings」（合併方塊時不呼叫 bigint 的 `toString`；修正前呼叫 5 次 `toString(36)`）。

### 第二輪 review 之後的修正（W-03c2）

| 問題 | 修改 | 修正前（`9b693b14`）失敗的測試 |
| --- | --- | --- |
| mutant 去重對每個候選重新編譯、整理整格（一格 K 個條件是 O(K² log K)），被跳過的候選不算進上限，也不經過預算 | 去重只看被改的那一個條件：換成格點上、欄的範圍裡的閉區間，同一條規則、同一欄、同一個條件相同的只留第一個，和原本那個條件相同的不產生；每個候選常數時間。被聯集裡其他條件蓋住的 mutant 照樣產生、判斷時是 equivalent（去重是實作細節，RFC 不用改）。判斷時整理 mutant 的那一格照格子的大小計入預算 | 「dedupes each candidate by its own condition」：2,000 個相鄰的點和 2,000 個重疊的區間產生 mutant 時呼叫 `Array.prototype.sort` 的次數（修正前 4,001 次，修正後 0 次）；「charges the size of the changed cell」：同一張表在 50,000 單位內判斷不完（修正前判斷完） |
| 向量的檢查是 mutant × 向量 × 規則，不計預算 | 向量在原本的表上各 match 一次、記下命中規則；每個 mutant 只重新算被改的那一個條件是否命中（每個向量對每一格的快取），命中與否變了才用只差一條規則的命中規則重新判斷（`decideMatched`，和 `decide` 同樣的判斷）；先對全部的 mutant 做向量的檢查再做比較，兩步共用同一份預算 | 「checks the vectors against one changed rule each」：沒有向量時剛好夠用的預算，加上 300 個向量就不夠（修正前向量的檢查不計預算，照樣完成）；同一個測試也檢查段的邊界上的向量照樣抓得到 |
| 計時測試的餘裕 | 上限放寬：10 秒的改成 30 秒，大 enum 的 20 秒改成 60 秒；修正前會失敗的證據都在不靠時間的測試 | |

- 時間（review 的重現情境，2026-12-10 本機）：一格 K 個相鄰的點，K = 1,000／2,000／4,000／8,000 產生 mutant 從 0.49／1.9／7.6／31.2 秒降到 3～9 ms，判斷 20～96 ms；K 個重疊的區間 K = 2,000／4,000 從 20.7／83.5 秒降到 5／10 ms；1,000 段的級距表、200 個 mutant，500／2,000 個向量從 2.8／11.3 秒降到 0.11／0.24 秒。
- `vi.spyOn` 的 `mockRestore` 會清掉呼叫紀錄：第一次寫的計數測試在還原之後才讀，修正前也通過；改成還原之前先記下來之後，修正前失敗（4,001 次）。
- `table-mutants.ts` 的 mutation（只 mutate 這個檔案）：不算 timeout 95.93%（killed 471、survived 20、timeout 0、no coverage 0）。存活的 20 個：區間裁切的 `>`／`>=`（2）、條件 key 的字串（4）、快取（4）、預算的單位數（6：拿掉或加減某一步的計數，總量仍然超過測試的上限）、命中與否沒變時跳過重新判斷（1：不跳過結果相同）、用完預算之後是否再試一次和重新丟出非預期例外（3）。都不改變判斷的結果。
- 決策表 define、match 改前改後重跑：15,029 項，0 項不同（`table.ts` 沒有改）。
- `pnpm packages:check`（1,117 tests）、`pnpm typecheck`、`node docs/rfc/tools/check.mjs` 都 exit 0。

