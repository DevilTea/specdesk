# bedrock

SpecDesk 共用的語意規格基礎套件。依 D310，原本兩個獨立的套件 `@deviltea/merifold` 和 `@deviltea/verdifold` 併成這一個 private 套件（`private: true`、版本 `0.0.0`），只在這個 repo 使用，不發布到 npm。每個功能是一個 subpath：

| subpath | 內容 | 原本的套件 | 文件 |
| --- | --- | --- | --- |
| `bedrock/lifecycle` | 有限行為規格：狀態機、composition、驗證、assertion、測試計畫、可達圖上的分析（可用事件表、折疊、限定事件的可完成性、投影、重放）、行為比較、改名 | `@deviltea/merifold`（根進入點） | [docs/lifecycle/README.md](docs/lifecycle/README.md) |
| `bedrock/lifecycle/vue` | lifecycle 加上 Vue adapter（`useLifecycleRuntime`）；`vue` 是選用的 peer | `@deviltea/merifold/vue` | 同上 |
| `bedrock/lifecycle/schema.json` | lifecycle Config 的 draft-07 JSON Schema | `@deviltea/merifold/schema.json` | 同上 |
| `bedrock/decision` | 可以驗證的決策圖 | `@deviltea/verdifold` | [docs/decision/README.md](docs/decision/README.md) |
| `bedrock/expression` | 有型別的名詞、Formula 和 Predicate，精確十進位求值和依賴圖 | 新增（D307、D310） | [docs/expression/README.md](docs/expression/README.md) |
| `bedrock/transitions` | 給起點和下一步，走過狀態，回答 `invariant`、`reachability`、`recoverability`、`absence` | 新增（D344、D553） | [docs/transitions/README.md](docs/transitions/README.md) |

API 和行為：D310 的搬移只改位置；D311 把同名或泛用的公開名稱加上模組前綴（例如 `defineLifecycle`、`DecisionDefinition`，完整對照表見 [docs/packages/bedrock-inventory.md](../../docs/packages/bedrock-inventory.md) 第 6 節），diagnostic code 和所有字串值不變。兩次修改之後，`dist` 的程式碼把新名稱換回舊名稱、export 清單排序之後，和搬移前逐字相同（比對方法見 [docs/packages/README.md](../../docs/packages/README.md)）。共用的型別（`DeepReadonly`、`SourcePath`、`DiagnosticBase`）在內部的 `src/core/`，由各 subpath re-export。

## 目錄

- `src/core/`：模組共用的型別和精確十進位（`decimal.ts`，decision 和 expression 共用；不是公開的 subpath）。
- `src/lifecycle/`、`src/lifecycle/vue/`、`src/decision/`、`src/expression/`、`src/transitions/`：原始碼和放在旁邊的 `*.unit.test.ts`。lifecycle 的貢獻指南在 [src/lifecycle/AGENTS.md](src/lifecycle/AGENTS.md)。
- `schemas/lifecycle.json`：`bedrock/lifecycle/schema.json` 的內容。
- `tests/decision/`：decision 的打包使用端檢查、benchmark 和 solver oracle。`tests/expression/`、`tests/transitions/`：expression 和 transitions 的打包使用端檢查。lifecycle 的打包使用端檢查在 `packages/scripts/test-fsm-package.mjs`。
- `fixtures/decision/`：decision 測試用的範例。
- `docs/lifecycle/`、`docs/decision/`、`docs/expression/`、`docs/transitions/`：各模組的文件和驗證紀錄。
- `research/lifecycle/`：lifecycle 的 benchmark 和凍結的研究證據。

## 指令

從 repo root：

```bash
pnpm --filter bedrock build        # 建置 dist/lifecycle、dist/decision、dist/expression 和 dist/transitions
pnpm --filter bedrock test         # 所有模組的測試和 coverage（整體和每個模組都要 90%）
pnpm --filter specdesk-packages run typecheck:bedrock
pnpm packages:check                # build、lint、typecheck、test 和打包後的使用端檢查
pnpm packages:mutation:lifecycle   # Stryker（stryker.lifecycle.config.json）
pnpm packages:mutation:decision    # Stryker（stryker.decision.config.json）
pnpm packages:mutation:expression  # Stryker（stryker.expression.config.json）
pnpm packages:mutation:transitions # Stryker（stryker.transitions.config.json）
```

交接、驗證紀錄和 specdesk 發佈物的處理見 [docs/packages/README.md](../../docs/packages/README.md)。
