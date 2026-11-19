# 20 Workspace 配置、檔案格式、ID、儲存引擎

[← 索引](../README.md)

## 1. 已確認〔共識，2026-11-18〕

- **一個 Workspace、一套儲存引擎**，沿用 uiux 的引擎：
  - 每個資源一個 revision；
  - 跨程序鎖；
  - 交易日誌，崩潰後可以復原；
  - impact acknowledgement。
- **檔案格式**：
  - 語意檔案保留 Markdown + frontmatter 和 Gherkin；
  - 結構化資源用 pretty-printed JSON，key 固定排序，拿掉 `-merge`，讓 Git 能做行層級的合併。
- **Git-native**：所有權威內容都是 Git 管理的檔案，不用資料庫當權威來源；資料庫只能當作可重建的衍生快取。

## 2. Workspace 檔案配置〔草案〕

```text
<repo>/<workspace>/                 # 目錄名稱待定
├── workspace.json                  # manifest
├── semantic/
│   ├── stories/<uuid>.md
│   ├── features/<uuid>.md          # Rule 內嵌
│   ├── contracts/<uuid>.md         # Clause 內嵌
│   └── scenarios/<uuid>.feature
├── design/                         # Design System（見 13）
│   ├── DESIGN.md
│   ├── tokens/…                    # 格式待討論
│   └── design-system.json          # 主題、viewport、Adapter 設定
├── ui/
│   ├── views/<uuid>.view.json      # 含 stage、links
│   └── flows/<uuid>.flow.json
├── ideas/<uuid>/                   # 想法與草圖主題（是否合併待討論，見 10、12）
├── proposals/<uuid>.json
├── api/<name>.yaml
├── reviews/<uuid>.review.json      # 是否放在這裡見 open-questions E9
├── assets/<uuid>/
├── artifacts/sha256/…              # 衍生、不可變
└── kits/sha256/<hash>              # 上傳的 kit 單檔（D30；存放位置待討論，見 13 §5）
```

i18n 字典的位置待討論（見 [15 i18n](../domains/15-i18n.md)）。

## 3. ID〔草案〕

- 所有資源共用同一個 UUID 空間。新資源一律由工具配發 UUIDv7，呼叫端不能指定。
- 從 uiux 複製過來的 v4 ID，讀取時仍然有效。
- 非 UUID 的識別保留：Locale 用 BCP 47 標籤、Variant 用 View 內的名稱、Widget ID 是 View 內唯一的字串、viewport 和主題用 Design System 裡的 key、證據用 sha256。
- 有固定用途的檔案保留原名，例如 `workspace.json`、`DESIGN.md`。

## 4. 並行與一致性〔草案〕

- 每個資源各自用 revision 做 CAS。
- 跨資源寫入（例如套用一份 Proposal）走交易日誌，一次原子寫入。
- 語意圖的完整性（關係合法、ID 唯一）在 validate 時檢查。

## 5. 共用資源：Asset

- **歸屬**〔共識，2026-11-19，D31〕：Asset 由本章負責，是各區塊共用的資源，不另外開區塊。
- **誰會引用**〔草案〕：想法的參考資料、草圖的手繪稿、View 裡的圖片、交接時列出的 Asset。
- **撰寫**〔草案〕：沿用 uiux 的 Asset 撰寫工具，和其他寫入一樣落在變更集裡。
- 〔待討論〕沒有任何資源引用的 Asset 要不要清理？uiux 對證據有 `artifacts gc`，Asset 是否比照，留到實作前確認。

## 6. 待討論

1. Workspace 目錄的名稱。
2. 交易日誌和鎖要放在 Workspace 內（uiux 現在的做法），還是 `.git` 底下？
