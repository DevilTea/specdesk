# Release 切換

workspace 裡的套件各自管理版本，但 release 流程是集中的。已經建立的套件只在 GitHub Actions 裡透過 npm Trusted Publishing（OIDC）發布；一次性的 registry 初始化程序寫在下面。這個 repo 不保存任何 npm 憑證或長期有效的 npm token。

版本升級由本機的 `pnpm release` 驅動。原因有兩個：GitHub Actions 不能在這個 repo 開 pull request（「Allow GitHub Actions to create and approve pull requests」設定是關閉的）；而且用 `GITHUB_TOKEN` 建立的 branch、tag 和 pull request 不會再觸發其他 workflow。從工作站驅動版本升級，release pull request 就會照一般的 CI 跑，publish workflow 也會由真正的 tag push 觸發。

## Trusted Publishing

Trusted Publisher 的設定使用 owner `DevilTea`、repository `deviltea-labs`、workflow `publish.yml`，不使用 GitHub environment。Spec Tool 和 Verdifold 的 Trusted Publisher 在它們第一次發布到 registry 之後再設定：

| npm 套件 | Release 識別名稱 | Tag 範例 |
| --- | --- | --- |
| `@deviltea/eslint-config` | `eslint-config` | `eslint-config@9.0.1` |
| `@deviltea/tsconfig` | `tsconfig` | `tsconfig@1.0.1` |
| `@deviltea/vue-router-middleware` | `vue-router-middleware` | `vue-router-middleware@0.0.5` |
| `vue-temp-var` | `vue-temp-var` | `vue-temp-var@2.0.2` |
| `@deviltea/merifold` | `merifold` | `merifold@<version>`（初始化之後） |
| `@deviltea/spec-tool` | `spec-tool` | `spec-tool@0.0.2`（第一個一般的 tag release） |
| `@deviltea/verdifold` | `verdifold` | `verdifold@0.1.0`（第一個有功能的 release） |

`@deviltea/widget-core` 和 `@deviltea/widget-vue` 已經搬到 [`DevilTea/widget`](https://github.com/DevilTea/widget)，不再從這個 repo 發布。

## 第一次發布 `@deviltea/spec-tool`

`@deviltea/spec-tool@0.0.1` 是「只透過 Trusted Publishing 發布」的初始化例外，因為這個 npm 套件還不存在。初始化只能在乾淨、最新、已 merge 的 `main` 上進行，而且要先 build 再打包：

```bash
pnpm check
destination="$(mktemp -d)"
pnpm --filter @deviltea/spec-tool build
pnpm --dir packages/spec-tool pack --pack-destination "$destination"
tarball="$(find "$destination" -maxdepth 1 -name '*.tgz' -print -quit)"
test -n "$tarball"
for path in \
  package/package.json \
  package/dist/cli.mjs \
  package/skills/maintain-spec-workspace/SKILL.md \
  package/skills/review-spec-workspace/SKILL.md
do
  tar -tf "$tarball" | grep -Fx "$path"
done
npm publish "$tarball" --access public
```

發布的必須是**那一個驗證過的 tarball**。不要在新的 checkout 上還沒 build 就直接執行 `pnpm pack`：`dist/` 是產生出來的，裡面有發布的 `spec` 執行檔。這次初始化發布不能帶 npm provenance，因為 provenance 需要支援的雲端 CI runner。之後把 `publish.yml` 設成 Trusted Publisher；後續從 GitHub Actions 發布時會自動帶 provenance。手動的 `0.0.1` 初始化刻意**不打 tag**：`spec-tool@0.0.1` 這個 tag 會觸發 `publish.yml`，再發布一次已經存在的版本。Trusted Publishing 設定好之後，Spec Tool 的下一個版本用一般的 tag 驅動 release 流程。

## Merifold 的遷移和第一次發布

Merifold 把兩個 Tiny State Machine 套件換成一個套件，加上選用的 Vue peer。既有的舊 tag 和 npm 版本都不動。第一個版本和發布需要 owner 另外授權。在使用一般的 tag workflow 之前，先用明確授權的首次發布程序建立新的 npm 套件，驗證從 registry 安裝的成品（有 Vue 和沒有 Vue 都要），再為新名稱設定 Trusted Publishing。新的 registry 成品通過驗證之前，不要把任何一個舊套件標成 deprecated。不要為已經手動發布的版本建立 tag。

## Verdifold 的名稱註冊佔位版本

手動發布的 `@deviltea/verdifold@0.0.0` 是為了 Trusted Publishing 先註冊 npm 套件名稱。它只有最小的套件 manifest、MIT 授權，以及說明這個套件只是沒有功能的佔位版本的 README。從 workspace 外面一個隔離的暫時目錄打包，檢查那個 tarball，再用互動式的 npm 驗證以公開存取發布。不要改 workspace 裡套件的版本，也不要為佔位版本打 tag。確認 registry 上的版本，再用上面的設定建立 Trusted Publisher。

有功能的 Verdifold 套件在 workspace 裡維持 `0.1.0`。先完成 R0.5，再透過一般的 tag workflow 和成功的 main CI 授權第一個有功能的 release。註冊用的佔位版本不代表授權有功能的 release。

## Release CI 政策

只有 release 的修改，是在剛好一個已知套件的 manifest 裡，把版本往前升成穩定版。分類器比較實際的 Git tree，只接受版本欄位的替換（檔案模式、lockfile、相依套件和其他所有位元組都不變）。prerelease、格式修改和其他任何編輯，在 PR 上都走完整的 CI。base 的確切 SHA 在 push 到 main 時必須有成功的 CI workflow 執行紀錄。證據缺少、失敗或取不到時都走完整的 CI；branch 名稱不算證據。PR 的 merge tree 和 main 的 push 適用同樣的規則。一般的 PR 和手動觸發的 CI 保留完整的 Linux 驗證計畫。分類成功時會輸出一個明確的模式：`full`、`version-only` 或 `verified-merge`。

在這個 repo 內、目標是 main 的 PR 上，分類器把實際的合成 merge checkout、Git tree、PR head、run ID 和 run attempt 記錄在一個 GitHub Actions artifact 裡。在 main 上單一的 merge 或 squash push 時，只有同時符合下面的條件，CI 才可以重用最新一次相符的 PR 執行：GitHub API 指出那個確切的 main commit 對應的 merge PR、證據屬於那次 run 和 attempt、測試過的 Git tree 等於 main 的 tree，而且整個來源 workflow 都成功。這包括所有自動的驗證工作，但不包括另外的選用 workflow。如果那次 PR 執行還在跑，分類器會等同一個 attempt 最多五分鐘，而不是再開一套重複的測試。證據缺少或過期、attempt 改變、tree 不符、fork、一次 push 多個 commit、CI 失敗或逾時，都會退回完整的 Linux CI。等待時會佔用一個輕量的 Linux runner；連這個成本都要避免的話，等 PR 的 CI 跑完再 merge。必要的 `CI Gate` 一律評估分類器和所有驗證工作的結果。full 模式下每個驗證工作都必須成功；在驗證過的重用模式下，三個驗證工作都必須被略過，而且事件必須符合那個模式的資格。分類器失敗、非預期的略過、失敗、取消或未知的模式，都不能通過門檻。唯一必要的 check 是 `CI Gate`；其他所有 branch protection 都照樣有效。

Node 24 執行 `pnpm check`：workspace 的 build（包括 Docs）、lint、套件、Docs 和 root script 的 typecheck、含覆蓋率的單元測試、所有註冊的可發布套件的確切打包使用端檢查、Spec Tool 編譯後的整合測試，以及 ESLint 和 TypeScript 的基準和最新支援版本的使用端契約。每個套件在這個工作裡只 build 和打包一次；驗證過的 Spec Tool tarball 會上傳。Node 22 執行 `pnpm check:runtime`：可發布套件的 build、不含覆蓋率和 typecheck 回報的 runtime 單元測試、基準的打包使用端契約，以及 Spec Tool 編譯後的整合測試。套件 build 內部必要的 typecheck 仍然會執行。另一個 Node 22 工作安裝並測試 Node 24 產生的那個 Spec Tool tarball。一般的 CI 門檻會驗證這三個工作。

成功的快速路徑 main 執行，可以當成後續只改版本的修改的證據，因為它驗證過前一次的 main CI。release tag 指令和 publish workflow 各自要求那個確切 main commit 有成功的 CI 證據。缺少證據會擋住發布；它不會觸發重複的 workspace 測試。

發布時只 build 目標套件（只有 JSON 的套件不需要 build），只打包一次，檢查那個 tarball 的 manifest 和 exports，對那個 tarball 執行 Publint，再對同一份位元組執行目標套件的打包使用端契約。Spec Tool、Merifold、Verdifold、ESLint config 和 tsconfig 重用既有的使用端契約；兩個 Vue 工具套件把打包的成品連同 peer 一起安裝，檢查公開的 runtime 進入點。之後透過 OIDC 發布驗證過的 tarball。

## 選用的 mutation testing

mutation testing 只透過獨立、手動的 `mutation.yml` workflow 或本機的 `pnpm test:mutation` 指令執行。它不屬於自動的 PR 和 main CI、手動觸發的一般 CI、merge 門檻或 release 證據。Stryker 設定、90% 的失敗門檻、報告上傳和 40 分鐘的工作逾時都不變。行為模型有重大修改、測試策略改變，或要針對存活的 mutant 做 review 時執行。一般的 CI 執行成功，不代表做過 mutation testing。

## 平台相容性

Linux 是必要的自動 CI 平台。macOS 和 Windows 的打包使用端 CLI 檢查只透過另外的 `compatibility.yml` workflow 手動觸發，可以選平台和 Node 22、24（或兩者）。它們不是 branch protection 的門檻，也不是 release CI 的證據。修改 Spec Tool 的檔案系統、路徑、symlink、process、CLI、打包或支援的 runtime 契約時執行。這個手動 workflow 建置同一個由 Linux 產生的 Spec Tool tarball，並在選定的平台上執行既有的安裝後使用端 smoke 測試。

## Release 程序

一般的 release 指令需要本機安裝 [GitHub CLI](https://cli.github.com)，並用 `gh auth login` 登入。

1. 在乾淨、最新的 `main` 上執行 `pnpm release <package> <release>`，`<release>` 是 Bumpp 的 release 類型（`patch`、`minor`、`major`、`prerelease`）或確切的版本。這個指令升級套件版本，commit 到 `release/<package>/v<version>`，push 那個 branch，開它的 pull request，啟用 auto-merge（squash），再切回 `main`。
2. 等 pull request。因為它是由真正的帳號而不是 `GITHUB_TOKEN` 建立的，所以會觸發 CI。證明只改版本的修改走快速路徑；否則跑完整的 CI。必要的 check 通過之後，auto-merge 會把 PR squash 進 `main`。如果需要人工 review，就在 pull request 上關掉 auto-merge。
3. 執行 `pnpm release:tag <package>`。它把本機的 `main` fast-forward，拒絕重用既有的 tag，也拒絕為沒有成功 main CI 的 commit 打 tag，然後 push 加上套件前綴的 annotated tag，例如 `eslint-config@9.0.1`。
4. **Publish package**（`publish.yml`）確認打 tag 的 commit 在 `main` 上，確認 tag 和套件版本相符，檢查那個確切 commit 有成功的 main CI，build 目標套件，驗證它打包後的使用端成品，然後帶著 provenance 發布到 npm。

兩個指令都接受 `--yes` 來略過確認提示。工作目錄有未提交的修改、目前的 branch 不是 `main`、`main` 和 `origin/main` 不同步，或目標 tag 或 release branch 已經存在時，`pnpm release` 會拒絕執行。確認之前不會 push 任何東西；拒絕確認時會還原所有升級過的 manifest。

`scripts/release-package.ts` 仍然是套件表唯一的權威來源，`publish.yml` 也把它當 CLI 呼叫。

對已經建立的套件來說，第一次自動 release 仍然是 Trusted Publisher 設定和 npm provenance 最後的實際檢查。`@deviltea/spec-tool` 則由手動的 `0.0.1` 初始化先建立套件；下一次 GitHub Actions 的 release 才做 Trusted Publisher 和 provenance 的檢查。trusted publishing 失敗時，不要改用 npm token 當備案。
