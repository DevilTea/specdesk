# 獨立的 npm 套件

這個目錄放在這個 repo 開發、但可以脫離 SpecDesk app 單獨使用的 npm 套件：

| 套件 | 目錄 | 說明 |
| --- | --- | --- |
| [`@deviltea/merifold`](merifold/README.md) | `merifold/` | 有限行為規格。SpecDesk 透過 `workspace:*` 使用 workspace 裡的 build。 |
| [`@deviltea/verdifold`](verdifold/README.md) | `verdifold/` | 可以驗證的決策圖。還沒在 npm 註冊。 |

兩個套件連同 Git 歷史從 [`DevilTea/deviltea-labs`](https://github.com/DevilTea/deviltea-labs) 的 `1cf5f8c9396902b2f22cf5549829fb602b46171c` 搬過來。每個檔案的來源對照和發布的交接寫在 [docs/packages/README.md](../docs/packages/README.md)。

## 規則

- 套件不能 import SpecDesk app 的程式碼（`app/`、`server/`、`src/`、`bin/`），也不能依賴 repo root 的設定。
- 發布版本以外，不要改套件的名稱、版本、exports、files、engines 和 peer dependencies。
- 文件和程式碼註解用台灣繁體中文（D19、D309）；識別名稱、錯誤訊息和其他執行時輸出的字串維持原文。從 deviltea-labs 匯入的 README、docs 和註解已經翻譯，術語對照見 [docs/packages/README.md](../docs/packages/README.md#語言和術語對照)。
- workspace 的每個專案各有自己的 `pnpm-lock.yaml`（`pnpm-workspace.yaml` 的 `sharedWorkspaceLockfile: false`），套件的工具不會改變 SpecDesk app 解析相依套件的結果。

## 配置

這個目錄本身也是一個 private 的 workspace 專案 `specdesk-packages`（`package.json`），取代 deviltea-labs 的 root：

- `package.json`：共用的開發工具（ESLint 加 `@deviltea/eslint-config`、`@deviltea/tsconfig`、TypeScript、Vitest coverage、StrykerJS、publint、發布工具）和下面的 scripts。
- `eslint.config.js`：這個目錄底下所有檔案的 lint 規則。
- `tsconfig.json`：沒有被套件的 tsconfig 涵蓋的檔案用它；`tsconfig.scripts.json` 檢查 `scripts/` 的型別。
- `scripts/`：打包後的 consumer 檢查（`ci-packages.mjs`、`verify-release-tarball.mjs`、`test-fsm-package.mjs` 和它的 `fixtures/`）、發布工具（`release.ts`、`release-package.ts`、`release-ci.ts`、`ci-gate.ts`）和 Merifold 的 benchmark。
- `docs/release-cutover.md`：deviltea-labs 的發布程序，留作參考。
- 只屬於單一套件的設定放在套件裡：`vitest.config.ts`（coverage 門檻 90%）、`stryker.config.json`（mutation 的 break 門檻 90）。

pnpm 執行套件的 script 時，只把套件自己和 repo root 的 `node_modules/.bin` 放進 `PATH`，而且 root 排在前面。所以要用到這些工具的檢查（lint、typecheck、mutation、打包後的 consumer 檢查）都經過這個專案執行：`typecheck:merifold`、`typecheck:verdifold` 照套件的 `typecheck` script 直接呼叫這裡的 `tsc`，`verify-release-tarball.mjs` 把 `packages/node_modules/.bin` 加進 consumer 檢查的 `PATH`。

## 指令

從 repo root：

```bash
pnpm packages:check                # build、lint、typecheck、test（coverage）和打包後的 consumer 檢查
pnpm packages:lint
pnpm packages:mutation:merifold    # 完整的 StrykerJS 執行
pnpm packages:mutation:verdifold
pnpm --filter specdesk-packages run typecheck:verdifold
pnpm --filter specdesk-packages run test:packages
pnpm --filter @deviltea/merifold test
```

在這個目錄裡，`pnpm run <script>` 執行同一份 `package.json` 的 scripts（`build`、`lint`、`typecheck`、`test`、`test:scripts`、`test:packages`、`release`、`release:tag`）。

依 owner 的決定（D308），目前暫停發布到 npm：套件只在 SpecDesk 使用，但每個都要保持能獨立發布，所以 manifest、名稱、版本和 exports 不動，打包後的 consumer 檢查要一直通過。恢復發布時，由 `.github/workflows/publish-packages.yml` 從 `merifold@<版本>`、`verdifold@<版本>` 的 tag 發布，而且 repo variable `PACKAGES_PUBLISH_ENABLED` 要是 `true` 才會發布。動手之前先看 [docs/packages/README.md](../docs/packages/README.md)。
