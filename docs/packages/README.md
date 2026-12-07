# packages/：merifold 和 verdifold 的遷移與交接

`@deviltea/merifold` 和 `@deviltea/verdifold` 從 2026-12-07 起在這個 repo 的 `packages/` 開發。依 owner 的決定（D308），兩者暫時不發布到 npm，只在 specdesk 使用，但保留之後獨立發布的可能：各自的 `package.json`、名稱、版本、exports 不動，不依賴 specdesk app，CI 照樣打包並在 workspace 外安裝、匯入和執行。這份文件記錄遷移的來源和範圍、開發指令、specdesk 發佈物的風險，以及恢復發布時才需要的 Trusted Publisher 切換步驟。

依 D309，`packages/` 也照 D19 的語言規則：文件和程式碼註解用台灣繁體中文，識別名稱、錯誤訊息和執行時輸出的字串維持原文。遷移時只翻譯新寫的內容（`packages/README.md`、新加的設定和註解）；從 labs 匯入的 README、docs 和註解在之後的 PR 翻譯完成，範圍、沒翻的部分和術語對照見「語言和術語對照」。

**合併這個分支時一定要用 merge commit。** squash 或 rebase 會丟掉匯入的歷史和每個 commit 的 `Source-Commit` 對應；這份文件也引用匯入的 merge commit `941a5243`。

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
git log --follow packages/merifold/src/core/index.ts   # 一路追到 2023-12-07 的 Initial commit
git log --grep 'Source-Commit: DevilTea/deviltea-labs@<sha>'
```

labs 的 tag（`merifold@0.1.0`、`merifold@0.2.0` 等）沒有匯入，留在 labs repo。

## 搬了什麼、放在哪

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
pnpm packages:check                 # build、lint、typecheck、test（coverage）、tarball 驗證
pnpm packages:lint
pnpm packages:mutation:merifold     # 完整的 Stryker 執行（約 15 分鐘）
pnpm packages:mutation:verdifold
pnpm --filter specdesk-packages run typecheck:merifold
pnpm --filter @deviltea/merifold test
pnpm --filter specdesk-packages run test:packages   # 兩個套件打包後在 workspace 外安裝、匯入和執行
```

- workspace 的每個專案（root 的 specdesk、`packages/`、`packages/merifold`、`packages/verdifold`）各有自己的 `pnpm-lock.yaml`（`pnpm-workspace.yaml` 的 `sharedWorkspaceLockfile: false`）。共用一份 lockfile 時，套件工具帶進來的 vite 8.4.1、rolldown 1.3.4、Babel 8 等版本會被 pnpm 拿去解析 specdesk 的 peer dependency，改變 app 的相依套件；分開之後 specdesk 的 lockfile 除了 merifold 改成 `link:packages/merifold` 以外沒有變。
- specdesk 用 `"@deviltea/merifold": "workspace:*"`。`build`、`dev`、`typecheck` 會先 `pnpm run build:merifold`；`test`、`test:postgres`、`prepack` 都經過 `build`。
- `pnpm pack` 會把 `workspace:*` 改寫成具體版本（目前 `0.2.0`）；`npm pack` 不會，所以 specdesk 的打包（`scripts/smoke-package.mjs`、`Dockerfile`）改用 `pnpm pack`。smoke 把 specdesk 和 merifold 的 tarball 一起裝進 workspace 外的目錄，並確認裝到的 merifold 是本機 tarball、`dist` 和 `packages/merifold/dist` 相同。容器映像裝完正式環境的相依套件後，把 merifold 換成同一個 commit 打包的 tarball，建置時檢查版本一致。
- 套件的 lint、mutation 和 tarball 驗證要透過 `packages/` 的工具專案執行：pnpm 執行套件的 script 時只把套件自己和 repo root 的 `node_modules/.bin` 放進 `PATH`，`stryker`、`publint`、`eslint 10.15` 在 `packages/node_modules`。直接在 `packages/verdifold` 執行 `pnpm test:mutation`、`pnpm test:package` 會找不到 `stryker`、`publint`；改用 `pnpm packages:mutation:verdifold`、`pnpm --filter specdesk-packages run test:packages`。`packages/scripts/verify-release-tarball.mjs` 執行套件的 consumer contract 時會把 `packages/node_modules/.bin` 加進 `PATH`，所以 CI 和 publish workflow 直接用 `node` 執行它也可以。直接執行套件的 `typecheck` script 時，pnpm 先找到 repo root 的 `tsc`（specdesk 的 TypeScript）；所以 `packages:check` 和 CI 改用工具專案的 `typecheck:merifold`、`typecheck:verdifold`，照套件的 script 呼叫 `packages/node_modules` 的 `tsc`。
- verdifold 的 `tests/oracles/generate.ts` 和 `z3_oracle.py` 需要 Python 和 z3，只在開發時產生 oracle 用，不在任何 script 或 CI 裡。specdesk 不需要 Python。

### 相依套件版本和 labs 的差異

catalog 的 specifier 和 labs 相同（只搬用到的項目）。直接相依套件解析出來的版本，除了下面兩項以外都和 labs 的 `pnpm-lock.yaml` 相同（ajv 8.20.0、fast-check 4.11.0、tsdown 0.23.7、vitest 5.1.1、vue 3.5.46、eslint 10.15.0、typescript 6.0.3、Stryker 10.1.1、publint 0.3.25、tsx 4.23.15 等）：

| 套件 | labs | specdesk | 說明 |
| --- | --- | --- | --- |
| `@deviltea/eslint-config` | workspace（9.0.0） | npm 9.0.0 | labs 用自己 workspace 裡的版本 |
| `@deviltea/tsconfig` | workspace（1.0.0） | npm 1.0.0 | 同上 |

間接相依套件沒有 lockfile 可以沿用，pnpm 選了範圍內較新的版本，例如 merifold、verdifold 的 vitest 用的 vite 8.4.1（labs 8.3.8）、rolldown 1.3.4（labs 1.3.3）、nanoid 3.3.20（labs 用 overrides 固定 3.3.18）。這些版本建置出來的 merifold、verdifold `dist` 和 labs 逐 byte 相同。

## CI

`.github/workflows/ci.yml`：

- 原本的 `check`、`postgres`、`image` 不變，只加上多份 lockfile 的 cache key。`pnpm check` 會先建置 merifold，所以 merifold 的修改也會跑 specdesk 的測試；沒有 path filter。
- `packages`：matrix（merifold、verdifold）×（Node 24、22）。安裝一律用 Node 24（specdesk 的 engines 只接受 Node 24），之後換成矩陣的 Node 版本；Node 22 的矩陣關掉 `engine-strict`，否則 pnpm 會因為 root 的 engines 拒絕執行 script。接著執行 lint（只在 Node 24）、typecheck（經過 `specdesk-packages`）、build、test（含 coverage 門檻）、`pnpm pack` 再用 `packages/scripts/verify-release-tarball.mjs` 在 workspace 外安裝、匯入和執行。
- `packages-tooling`：`packages/` 共用檔案的 lint、`packages/scripts` 的 typecheck 和 unit test。

`.github/workflows/mutation-packages.yml`：只能手動執行（`workflow_dispatch`，選 merifold、verdifold 或兩者）。

## 發布

### 現況（2026-12-07）

- 依 D308，merifold 和 verdifold 暫時不發布到 npm，沒有時程。恢復發布之前，下面的 Trusted Publisher 切換、verdifold 的 placeholder 註冊都不做。
- `@deviltea/merifold`：npm 上有 0.0.0-stage、0.0.1（手動註冊用的 placeholder）、0.1.0、0.2.0；labs 有 tag `merifold@0.1.0`、`merifold@0.2.0`。npm 的 Trusted Publisher 目前應該仍指向 labs 的 `publish.yml`（依 labs 的 release-cutover.md；npm 上的實際設定這次沒有核對）。之後發布的版本必須大於 0.2.0。
- `@deviltea/verdifold`：npm 上沒有這個套件（還沒註冊）。source 的 version 是 0.1.0。
- `packages/scripts/release-package.ts` 擋掉 placeholder 版本的 tag：`merifold@0.0.1`、`verdifold@0.0.0`。
- specdesk 的 `publish-packages.yml` 保留著，但 repo variable `PACKAGES_PUBLISH_ENABLED` 沒有設定，tag 推上來時第一個步驟就會失敗。這次沒有打 tag、沒有發布、沒有改 npm 上的任何設定。

### 風險：specdesk 的發佈物和 registry 上的 merifold

specdesk 的 `package.json` 寫 `"@deviltea/merifold": "workspace:*"`，`pnpm pack` 打包時改寫成 workspace 的版本，目前是 `"0.2.0"`。所以：

- **specdesk 的 npm tarball**：單獨安裝時，npm 會從 registry 拿 `@deviltea/merifold@0.2.0`。現在 registry 上的 0.2.0 和 workspace 的 build 逐 byte 相同（遷移時比對過），所以裝得起來、內容也一樣。workspace 的 merifold 一旦和 0.2.0 分歧，就會出問題：升了版本卻沒有發布，specdesk tarball 會因為 registry 上沒有那個版本而裝不起來；改了程式碼卻沒有升版本，裝起來的是 registry 上舊的 0.2.0，和 specdesk 測試過的不一樣，而且不會報錯。`scripts/smoke-package.mjs` 把 specdesk 和同一個 commit 的 merifold tarball 一起裝，檢查裝到的是本機 tarball、`dist` 和 `packages/merifold/dist` 相同，所以 smoke 測的是 workspace 的 merifold；它不代表 specdesk tarball 單獨安裝也拿得到同樣的 merifold。
- **容器映像**：不從 registry 拿 merifold。`Dockerfile` 在建置階段從原始碼建置 `packages/merifold` 並用 `pnpm pack` 打包，正式環境的 `node_modules` 照 lockfile 裝完（lockfile 裡是 `link:packages/merifold`，不經過 registry）之後，把 merifold 換成這個 tarball 的內容，三個階段都檢查版本和 specdesk 要求的一致。映像跟著 workspace 走，merifold 分歧也不受影響。review 時從乾淨 clone 實際 `docker build` 過：三個階段的版本檢查通過，merifold 也已經 inline 進 Nitro 的 chunks。
- **「0.2.0」不再代表固定的內容**：改成 `workspace:*` 之後，改了 `packages/merifold` 的程式碼卻沒有升版本，specdesk 也會用到新的程式碼，版本號還是 0.2.0。`docs/plan/phase-1.md` 寫的「固定依賴 0.2.0」（第 48、73 行）是當時的計畫敘述，計畫不改，以這裡為準。
- **之後的處理**：specdesk 本身要發布到 npm、而 merifold 又不發布時，specdesk 的發佈物要把 workspace 套件一起帶著（例如 `bundledDependencies`，或讓 Nitro 的輸出內含 merifold），不能再依賴 registry。這輪沒有處理，留給決定 specdesk 發佈方式的時候。

### 恢復發布時的流程

和 labs 相同：從乾淨的 main 執行 `pnpm --dir packages run release <merifold|verdifold> <patch|minor|major|版本>` 開 release PR，merge 之後執行 `pnpm --dir packages run release:tag <套件>` 推 annotated tag `<套件>@<版本>`。`publish-packages.yml` 檢查 tag 指向的 commit 在 main 上、tag 和 `package.json` 的版本相同、這個 commit 在 main 上的 CI（`.github/workflows/ci.yml`，workflow 名稱 `CI`）成功，然後 build、`pnpm pack`、驗證 tarball，最後 `npm publish --provenance`。release 的流程細節見 `packages/docs/release-cutover.md`。

### Trusted Publisher 切換清單（恢復發布時才做）

| 項目 | 現在（labs） | 切換後（specdesk） |
| --- | --- | --- |
| npm 套件 | `@deviltea/merifold`（verdifold 註冊後同樣設定） | 同左 |
| Publisher | GitHub Actions | GitHub Actions |
| Organization／user | `DevilTea` | `DevilTea` |
| Repository | `deviltea-labs` | `specdesk` |
| Workflow filename | `publish.yml` | `publish-packages.yml` |
| Environment | 無（labs 的 publish.yml 沒有用 environment） | 無 |
| GitHub repo variable | 無 | `PACKAGES_PUBLISH_ENABLED=true`（設在 `DevilTea/specdesk`） |

套件 `package.json` 的 `repository.url` 已經是 specdesk；provenance 要求它和發布的 repo 一致，所以 labs 之後不能再用這份 manifest 發布。

### 恢復發布前要先處理的事

- **publish 的守門只在 workflow 檔裡**：有寫入權限的人可以在拿掉守門的 commit 上推 tag。目前真正擋住發布的，是 npm 的 Trusted Publisher 仍然只信任 labs。恢復發布時，建議用 GitHub environment（deployment 規則限定 tag），並讓 npm 的 Trusted Publisher 綁定這個 environment，下面切換清單的 Environment 也跟著改。
- **`release.ts` 的 auto-merge**：它用 `gh pr merge --auto --squash`，但 specdesk repo 的 `allow_auto_merge` 是 false、main 沒有 branch protection，而且 squash 和 specdesk 用 merge commit 的慣例不同。release PR 的英文 commit message 也和 specdesk 的慣例不同。
- **`release.ts` 提示的指令**：訊息裡的 `pnpm release:tag <套件>` 在 repo root 不存在，要用 `pnpm --dir packages run release:tag <套件>`。
- 這輪都不改，只記在這裡。

### 切換步驟（恢復發布、owner 確認後執行）

1. main 上的 CI 全部成功。
2. 在 npmjs.com 的 `@deviltea/merifold` → Settings → Trusted Publisher，把 repository 改成 `specdesk`、workflow 改成 `publish-packages.yml`，environment 留空。
3. 在 `DevilTea/specdesk` 設定 repo variable `PACKAGES_PUBLISH_ENABLED=true`。
4. 從 specdesk 發布下一個 merifold 版本（> 0.2.0），確認 npm 上的 provenance 指向 `DevilTea/specdesk` 和 `publish-packages.yml`，並用 `npm install @deviltea/merifold@<版本>` 驗證 registry 上的套件（有 Vue 和沒有 Vue 兩種）。
5. 確認之後才做來源 repo 退役裡和發布有關的項目（下一節）。順序是先改 npm 的 Trusted Publisher，再移除 labs 的 tag 觸發。

### verdifold 第一次發布（恢復發布時才做）

1. 先完成 R0.5 的 mutation gate（完整、非 incremental 的 Stryker 執行，分數至少 90%；這次遷移的結果見最後一節）。
2. 照 `packages/docs/release-cutover.md` 的「Verdifold registration placeholder」手動發布 `@deviltea/verdifold@0.0.0`：在 workspace 外的暫時目錄打包只有 manifest、MIT LICENSE 和說明是 placeholder 的 README，檢查 tarball，用互動式 npm 驗證發布，不打 tag、不改 workspace 的版本。
3. 在 npm 上設定 Trusted Publisher（同上表，repository `specdesk`、workflow `publish-packages.yml`）。
4. 用正常的 tag 流程發布第一個功能版本（`verdifold@0.1.0`）。

### 回復步驟

切換之後 specdesk 的發布出問題，要回到 labs 發布時：

1. 在 `DevilTea/specdesk` 刪除或改掉 `PACKAGES_PUBLISH_ENABLED`，`publish-packages.yml` 就不會再發布。
2. 把 npm 的 Trusted Publisher 改回 repository `deviltea-labs`、workflow `publish.yml`。
3. labs 的套件 `package.json` 的 `repository.url` 仍然是 deviltea-labs；如果 labs 那邊已經刪掉套件或 tag 觸發，要先還原那些 commit。
4. 在 labs 發布時，要把 specdesk 這邊同時期的修改同步回去，兩邊的版本號不能重複。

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

依 D309，從 labs 匯入的英文內容已經翻成台灣繁體中文（分支 `docs/packages-zh-tw`）。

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

- 恢復發布前，處理上面「恢復發布前要先處理的事」。

## 待決事項

- **supply-chain 設定**：labs 的 `pnpm-workspace.yaml` 有 `minimumReleaseAge: 4320`（加上對 `@deviltea/eslint-config`、`@deviltea/tsconfig` 的例外和 `minimumReleaseAgeExcludePrune`）、`blockExoticSubdeps`、`trustPolicy: no-downgrade`、`strictDepBuilds`、`shellEmulator`、`overrides: nanoid 3.3.18`、`ignoredBuiltDependencies`、`onlyBuiltDependencies: []`。這些放進 specdesk 的 `pnpm-workspace.yaml` 會影響整個 specdesk 的安裝，這次沒有套用。
- **release 流程的慣例**：`release.ts` 開的 release PR 用英文 commit message（`chore(merifold): release vX`）並開啟 auto-merge（squash）；specdesk 的 commit message 和 PR 用中文、merge 時用 merge commit。這次照原樣搬，沒有改。
- `release-ci.ts` 的 `classify`、`record-pr` 和 `ci-gate.ts` 是 labs CI 的 version-only 快速路徑，specdesk 的 CI 沒有用到；`publish-packages.yml` 和 `release.ts` 只用 `verify-main`。要不要刪掉。
- verdifold 的 `package.json` 沒有 `homepage`、`bugs`，要不要補。
- `packages/verdifold/docs/` 裡的歷史紀錄（例如 `m4-solver.md`、`m6-validation.md` 的指令、`r0-spec.md` 的「DevilTea Labs monorepo」）照原樣保留，沒有改成 specdesk 的指令。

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
