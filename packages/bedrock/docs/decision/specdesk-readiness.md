# Verdifold 0.1.0：SpecDesk 整合的準備度

**狀態：** owner 已接受 release 目標；下面的研究發現和提議的門檻不是新的公開 API 決策。這項工作沒有授權、也沒有修改 SpecDesk。

## 使用端的基準

以唯讀方式檢視 DevilTea/specdesk main 的 `66cb012d2706fbad9a21c63efd2dff49fed74b11`：

- `docs/rfc/domains/11-semantic-spec.md` §8（D235、D241、D250、D263、D282）：有限決策表是權威的 Rule/Clause 內容，包括還沒完成的草稿，hit policy 有 first、unique 和 deny-overrides。檢查器區分缺口、重疊、矛盾、不可達和永遠無效的規則、guard 的出現和缺席、不可行的組合、解析過的 Lifecycle 值域，以及不完整的分析。
- `src/platform/semantic/decision-table.ts`：最多 10,000 個組合、64 個條件、64 個輸出、1,000 條規則和不可行項目、64 個 guard。
- `src/platform/semantic/decision-table-check.ts`：目前的檢查器用 bit mask 列舉笛卡兒積；它的詳細報告包含組合和列的身分，不只是布林判定或一個 witness。
- Fixture `tests/fixtures/decision-tables/{git-failure,project-state-ops}.json`。後者用 fixture 的狀態字典解析 Lifecycle 引用；實際跨模型的可達組合仍然是 SpecDesk 的責任。

要不要、以及怎麼用決策圖取代決策表，由使用端決定。不要在這裡改它的 RFC、儲存格式、政策或診斷。Verdifold 應該提供可重用的推理原語，不要寫進 SpecDesk 專屬的 lifecycle、持久化、review 或權限規則。

## 實測的整合缺口（R0）

先對建置好的 R0 公開 API 執行暫時的探測，再在結構檢視成功之後，對獨立的具體求值器執行。所有時間都是在 agent-01 上的單次觀察，不是 benchmark 的保證。

| Fixture | 規則 | 原始組合 | 可行組合（依 fixture 的假設） |
| --- | ---: | ---: | ---: |
| git-failure | 12 | 22 | 17 |
| project-state-ops | 64 | 204 | 170 |

1. 結果固定的圖，加上對規則比對 predicate 的存在 assertion（缺口、輸出不同的組合、輸出相同的組合）。結構檢查和強制驗證都成功，但每個 fixture 的 R0 查詢*三個全部*回傳 unknown / ANALYSIS_INCOMPLETE。輸出相同的組合查詢是成對存在，不是使用端檢查器精確的分組重疊分類。
2. 組合的圖回傳一個 record，包含每條獨立規則的布林比對結果和一個不可行標記：兩次公開的 createDefinition 呼叫都回傳 unverified / VERIFICATION_LIMIT。
3. 同一個組合的圖經過結構解析後，直接在所有原始組合上求值：和獨立求值的表格比對結果相比，零個不符。Git failure：解析 10 ms、求值 9 ms；project-state-ops：解析 24 ms、求值 171 ms。這只是內部的可行性實驗；絕對不要公開沒有檢查的求值。
4. 變通做法：每一列一個另外驗證的布林圖，加上不可行標記。公開的 createDefinition 和 evaluate 在全部 226 個原始組合和所有比對欄位上都成功，零個不符。Git failure：建立 17 ms、求值 14 ms；project-state-ops：建立 30 ms、求值 335 ms。這個變通做法不是想要的組合式介面；它證明底層的 wire 表示有足夠的表達力。

目前的 solver 連這些小的有限值域組合圖都沒辦法可靠處理。只提高預算不是令人滿意的解法。有限輸入提供一條精確的替代驗證路線：窮舉求值有限根值域的乘積，同時對組合數和求值器的總 work 保留明確的預算，數值或更大的值域則用符號後端。研究兩個後端交叉檢查和保留 witness 重播；確保部分搜尋不會被回報成證明。不要悄悄改變 valid、unverified 的公開意義，也不要改變「求值需要已驗證 handle」的規則。

## 提議的 release 驗收條件

- **使用端的表達能力：** 真實的 SpecDesk 規模決策、enum 輸入、多欄位輸出、組合、可達性和類似 guard 的性質。明確為草稿的缺口和衝突結果建模（例如帶標籤的輸出或另外的分析檢視），而不允許沒有檢查的 runtime 執行。把「所有輸入都不可行」當成刻意、獨立的結果處理。
- **規模：** 那些釘住版本的 fixture 必須在預設預算下得到確定的驗證和分析結果，包括加入和移除缺陷的代表性編輯。用文件記載的上限測試更大的有限案例；和基準比較，記錄延遲、記憶體和 incomplete 的結果。不要保證使用端最大大小上限的所有組合。
- **語意比較：** 有意義、有方向的值域和行為 diff，witness 可以用公開 API 重播。涵蓋組合、enum 重新排序、精確的數值語意、record 欄位、限制條件，並另外回報不支援的值域改變。分析不完整時不能誤判等價。
- **轉換：** 有界的攤平和保守的最佳化，搭配可信的語意驗證、明確的限制和來源。不要為了最佳化犧牲撰寫的圖。
- **使用端契約：** 從另外的使用端測試最終打包的 tarball（視情況用 Node 22/24、TypeScript 6、瀏覽器）。使用實際、真實的 fixture、獨立的有限 oracle 比較、性質測試和完整的 mutation 門檻 >=90%；檢討退步和存活的關鍵 mutant。絕對不要為了通過而降低門檻。
- **交接：** 記錄公開 API、wire format、不變量、後端分派和證明邊界、診斷和上限、撰寫草稿和已驗證圖的做法、等價轉換的範例、測試和 benchmark 的重現方式，以及已知的限制。提供釘住版本的 release candidate，得到明確授權之後才做第一個有功能的 release。
