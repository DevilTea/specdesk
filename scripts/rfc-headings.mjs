// RFC 文件的標題結構檢查（docs/rfc/tools/check.mjs 用）：一個檔案只有一個 H1，H2 的章節編號（`## 2.`）不重複。放在 scripts/，測試引用它時不讀 docs/（ci-scope 的 DOCS_READ_BY_CODE）。
// 用來抓到整段內容被誤插進檔案（例如 String.replace 把 $` 當成「符合處之前的全部文字」，檔頭被複製進中間）。

/** 一份 Markdown 文字的標題問題；`line` 是從 0 開始的行號。程式碼區塊裡的 `#` 不算。 */
export function headingProblems(text) {
  const problems = []
  const h1 = []
  const numbers = new Map()
  let fence = false
  text.split('\n').forEach((line, i) => {
    if (/^```/.test(line)) { fence = !fence; return }
    if (fence) return
    if (/^# /.test(line)) {
      if (h1.length > 0) problems.push({ line: i, message: `重複的 H1（第一個在第 ${h1[0] + 1} 行）：${line.slice(2).trim()}` })
      h1.push(i)
      return
    }
    const h2 = line.match(/^## (\d+(?:\.\d+)*)\.?(?:\s|$)/)
    if (!h2) return
    const first = numbers.get(h2[1])
    if (first !== undefined) problems.push({ line: i, message: `重複的 H2 編號 ${h2[1]}（第一個在第 ${first + 1} 行）` })
    else numbers.set(h2[1], i)
  })
  return problems
}
