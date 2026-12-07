# Slice B 來源

- D197 之前的文字：`git show a62dd05b:docs/rfc/cross-cutting/29-platform-accounts.md` 的 §7、§8（D181、D136 當時的寫法）。
- 最終文字：main c936989a 的 29 §7、§8，D185、D197、D200、D202、D227。
- 操作清單（要對每個狀態回答「能不能做」的事件）取自 22 §1.1 的權限 key：分類的 write／approve／finalize、
  `changeset.merge`、`branch.merge`、`branch.create`、`release.tag`、`handoff.deliver`、`project.admin`（拆成成員、token、G0 設定、封存），
  加上讀取、留言、定期 fetch、平台管理員的刪除。

`01-cells.json` 的每一格有兩個值：`pre`（D197 之前的文字讀得出來的答案）和 `final`（最終文字）。
值是 `yes`、`no` 或 `?`（文字沒有回答）。`pre` 那一欄是我讀 a62dd05b 文字後的判讀，屬於推論，不是工具輸出。
