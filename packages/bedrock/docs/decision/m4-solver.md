# M4：同步的 solver

內部的 solver 接受有型別的純量 formula，回傳具體的 SAT witness、UNSAT，
或 UNKNOWN（work 預算用完）。它刻意和圖的求值器分開，不是公開 API。

布林搜尋 lazy 地展開帶正負號的 formula 目標。數值的不等式拆成兩個嚴格的
順序選項。數值的合取會把順序圖的強連通元件收縮起來；元件內的嚴格邊和
相等矛盾。收縮之後，只有順序的理論用一趟拓樸排序的下界傳遞就夠了。
整數元件把傳進來的下界往上取整（在整數上的嚴格不等表示要下一個整數）；
數字元件用符號化的正無窮小，傳遞精確的十進位下界。一個小到能保住所有
不同下界的有限十進位 epsilon，就能把 witness 具體化。有限值域的合取使用
相等類別、成員資格的交集，以及不等關係的著色加上有界的搜尋。

正式環境不使用浮點數近似，也不用外部的 solver。預算用完不能推論成 UNSAT。

## 獨立驗證

單元測試包含 2,000 次和獨立、窮舉的有限模型的比較。另外有一個選用的開發用
oracle，把隨機產生的混合理論 formula 拿去和 Z3 比較，包括代入精確的 witness。
從 repo root：

```sh
python3 -m venv /tmp/verdifold-z3-oracle
/tmp/verdifold-z3-oracle/bin/pip install z3-solver
pnpm exec tsx packages/bedrock/tests/decision/oracles/generate.ts \
  | /tmp/verdifold-z3-oracle/bin/python packages/bedrock/tests/decision/oracles/z3_oracle.py
```

最初 1,500 個查詢的 seed 從 Z3 得到 162 個 SAT 和 1,338 個 UNSAT，
沒有 unknown 結果，也沒有不一致，162 個 witness 全部重播成功。
這是經驗上的交叉驗證，不是 solver 的形式證明。

圖的 lowering 和已驗證的公開執行寫在[強制驗證](m4-verification.md)。M6 加上分支內帶正負號 formula 的 memoization；見[驗證紀錄](m6-validation.md)。
