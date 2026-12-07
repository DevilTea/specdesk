# packages/

這個目錄放在這個 repo 開發、但不依賴 SpecDesk app 的套件：

| 套件 | 目錄 | 說明 |
| --- | --- | --- |
| [`bedrock`](bedrock/README.md) | `bedrock/` | private 套件（D310），subpath `bedrock/lifecycle`（原 `@deviltea/merifold`）、`bedrock/lifecycle/vue`、`bedrock/lifecycle/schema.json`、`bedrock/decision`（原 `@deviltea/verdifold`）、`bedrock/expression`（實驗性）。SpecDesk 透過 `workspace:*` 使用 workspace 裡的 build。 |

merifold 和 verdifold 連同 Git 歷史從 [`DevilTea/deviltea-labs`](https://github.com/DevilTea/deviltea-labs) 的 `1cf5f8c9396902b2f22cf5549829fb602b46171c` 搬過來，D310 之後用 `git mv` 併進 `bedrock/`。每個檔案的來源對照和交接寫在 [docs/packages/README.md](../docs/packages/README.md)。

## 規則

- 套件不能 import SpecDesk app 的程式碼（`app/`、`server/`、`src/`、`bin/`），也不能依賴 repo root 的設定。
- `bedrock` 只有 SpecDesk 用，可以改 API；但行為和語意（decision 的精確數值語意、lifecycle 的分析結果）不能變，呼叫端一起改（D310）。
- 文件和程式碼註解用台灣繁體中文（D19、D309）；識別名稱、錯誤訊息和其他執行時輸出的字串維持原文。術語對照見 [docs/packages/README.md](../docs/packages/README.md#語言和術語對照)。
- workspace 的每個專案各有自己的 `pnpm-lock.yaml`（`pnpm-workspace.yaml` 的 `sharedWorkspaceLockfile: false`），套件的工具不會改變 SpecDesk app 解析相依套件的結果。

## 配置

這個目錄本身也是一個 private 的 workspace 專案 `specdesk-packages`（`package.json`），取代 deviltea-labs 的 root：

- `package.json`：共用的開發工具（ESLint 加 `@deviltea/eslint-config`、`@deviltea/tsconfig`、TypeScript、Vitest coverage、StrykerJS、publint）和下面的 scripts。
- `eslint.config.js`：這個目錄底下所有檔案的 lint 規則。
- `tsconfig.json`：沒有被套件的 tsconfig 涵蓋的檔案用它。
- `scripts/`：打包後的使用端檢查（`ci-packages.mjs`、`verify-tarball.mjs`、lifecycle 的 `test-fsm-package.mjs` 和它的 `fixtures/`）和 lifecycle 的 benchmark。decision 和 expression 的使用端檢查在 `bedrock/tests/decision/package-smoke.mjs`、`bedrock/tests/expression/package-smoke.mjs`。
- `docs/release-cutover.md`：deviltea-labs 的發布程序，留作參考。
- 只屬於 bedrock 的設定放在 `bedrock/`：`vitest.config.ts`（coverage 門檻 90%）、`stryker.lifecycle.config.json` 和 `stryker.decision.config.json`（mutation 的 break 門檻 90）。

pnpm 執行套件的 script 時，只把套件自己和 repo root 的 `node_modules/.bin` 放進 `PATH`，而且 root 排在前面。所以要用到這些工具的檢查（lint、typecheck、mutation、打包後的使用端檢查）都經過這個專案執行：`typecheck:bedrock` 直接呼叫這裡的 `tsc`，`verify-tarball.mjs` 把 `packages/node_modules/.bin` 加進使用端檢查的 `PATH`。

## 指令

從 repo root：

```bash
pnpm packages:check                # build、lint、typecheck、test（coverage）和打包後的使用端檢查
pnpm packages:lint
pnpm packages:mutation:lifecycle   # 完整的 StrykerJS 執行
pnpm packages:mutation:decision
pnpm --filter specdesk-packages run typecheck:bedrock
pnpm --filter specdesk-packages run test:packages
pnpm --filter bedrock test
```

在這個目錄裡，`pnpm run <script>` 執行同一份 `package.json` 的 scripts（`build`、`lint`、`typecheck`、`test`、`test:packages`）。

`bedrock` 是 private 套件，不發布到 npm（D310）；發布用的 workflow 和工具已經移除，恢復發布的方式見 [docs/packages/README.md](../docs/packages/README.md)。打包後的使用端檢查照樣要一直通過。
