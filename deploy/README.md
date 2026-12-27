# 用容器部署 specdesk

這個資料夾是 specdesk 平台的官方 compose 範例（25 §2、D117）。部署的是整個平台，不是某一個專案：一個平台集中管理多個專案，每個專案在建立時各自連接規格 repo（G0）。

| 檔案 | 用途 |
| --- | --- |
| `compose.yaml` | specdesk 加上處理 TLS 的 Caddy，資料庫用資料目錄裡的 SQLite |
| `compose.postgres.yaml` | 疊在 `compose.yaml` 上，改用 PostgreSQL |
| `Caddyfile` | reverse proxy 的設定 |
| `.env.example` | 複製成 `.env` 再修改 |

環境變數的完整清單和每個設定的細節在 repo 根目錄 [README](../README.md) 的 "Platform configuration"。這份文件只寫容器部署要注意的部分。

## 映像

映像名稱是 `ghcr.io/deviltea/specdesk`（D88），部署和 CI 共用同一個映像。映像還沒有發佈時，在 repo 根目錄自己建置：

```sh
docker build -t ghcr.io/deviltea/specdesk:dev .
```

映像的約定：

- **基底**：固定版本的 Playwright 官方映像（用 digest 鎖住），內含 Node.js 24、`git`、`ssh`、`ssh-keygen`、`ssh-keyscan` 和 Chromium（D96：第一版只提供完整映像）。
- **使用者**：UID/GID 固定是 `10001`，不是 root。資料目錄裡的檔案都屬於這個使用者，之後的版本也不會改。
- **資料目錄**：`/var/lib/specdesk`（`SPECDESK_HOME`），宣告成 volume。
- **網路**：容器內 listen `0.0.0.0:3000`，只提供 plain HTTP。因為 listen 在所有介面，一定要設定 `SPECDESK_PUBLIC_URL` 或 `SPECDESK_ALLOWED_ORIGINS`，否則伺服器拒絕啟動。
- **健康檢查**：映像內建 `HEALTHCHECK`，打 `/api/health`。資料庫開啟並完成 migration 之前回 503，之後回 200。
- **PID 1**：`tini`，負責轉送 `SIGTERM` 並回收子程序。預設指令是 `specdesk dev`，平台管理的 CLI 指令可以在執行中的容器裡用（D193）。
- **沒有內建任何機密**：`SPECDESK_SECRET_KEY` 一律在執行時提供（D190）。

## 第一次部署

以下指令都在這個資料夾執行。

1. 準備 `.env`：

   ```sh
   cp .env.example .env
   # 修改 SPECDESK_IMAGE（固定到明確的版本）和 SPECDESK_DOMAIN
   ```

   `SPECDESK_DOMAIN` 要先指向這台主機，主機的 80 和 443 port 要能從外部連進來，Caddy 才能用 ACME 自動取得憑證。HTTPS 改用 443 以外的 port 時，`compose.yaml` 裡的 `SPECDESK_PUBLIC_URL` 也要加上這個 port。

2. 產生機密檔。目錄只有部署的人能進入，檔案設成 `0444`，因為檔案會原樣掛進容器，容器裡的服務使用者（UID 10001）要能讀：

   ```sh
   install -d -m 0700 secrets
   openssl rand -base64 32 > secrets/specdesk_secret_key
   chmod 0444 secrets/specdesk_secret_key
   ```

   `SPECDESK_SECRET_KEY` 遺失時，資料庫裡每個專案的 Git 認證都解不開，只能逐一重新設定（29 §4）。把它另外保管，不要和資料目錄或資料庫的備份放在一起。

3. 建立資料目錄，擁有者設成 UID 10001：

   ```sh
   sudo install -d -m 0700 -o 10001 -g 10001 .specdesk-data
   # 沒有 sudo 時，可以用映像本身改擁有者：
   # mkdir -m 0700 .specdesk-data && docker run --rm -u 0 -v "$PWD/.specdesk-data:/data" --entrypoint chown "$SPECDESK_IMAGE" 10001:10001 /data
   ```

   資料目錄要放在本機磁碟，不要用網路檔案系統：SQLite 的 WAL 模式和實例守衛的檔案鎖都需要本機磁碟。

4. 啟動：

   ```sh
   docker compose up -d
   docker compose ps          # specdesk 變成 healthy 之後，Caddy 才會啟動
   ```

5. 建立第一位平台管理員（D433）。平台還沒有任何帳號時，服務啟動後會在 log 印出一次性連結，網址取自 `SPECDESK_PUBLIC_URL`：

   ```sh
   docker compose logs specdesk | grep -A1 'no platform accounts yet'
   ```

   打開 `…/setup-admin#specdesk_setup_…` 那一行的連結，填帳號名稱和密碼，建立的帳號就是平台管理員。拿到連結的人就能建立管理員，log 不要外流。連結 24 小時有效，用過或平台已經有帳號就作廢；過期或重新啟動時服務會印新的連結。也可以照舊在容器裡用 CLI 建立，指令會印出一次性的密碼設定連結，私下交給本人：

   ```sh
   docker compose exec specdesk specdesk account create alice --admin
   ```

6. 登入 Workbench 建立專案，在專案的設定精靈完成 G0：設定遠端 URL、確認 SSH 主機金鑰、設定認證、驗證、clone。服務一律自己 clone，不掛載主機上的 repo（D25）。

## 改用 PostgreSQL

```sh
DB_PASSWORD="$(openssl rand -hex 24)"
printf '%s\n' "$DB_PASSWORD" > secrets/postgres_password
printf 'postgres://specdesk:%s@postgres:5432/specdesk\n' "$DB_PASSWORD" > secrets/specdesk_database_url
chmod 0444 secrets/postgres_password secrets/specdesk_database_url
docker compose -f compose.yaml -f compose.postgres.yaml up -d
```

密碼含有 `@`、`/`、`:` 這類字元時，放進網址要先做百分比編碼；上面用 hex 產生的密碼不需要。之後每個 `docker compose` 指令都要帶這兩個 `-f`，或在 `.env` 設定 `COMPOSE_FILE=compose.yaml:compose.postgres.yaml`。

使用 PostgreSQL 時，資料目錄仍然只能有一個 specdesk 使用，clone 和 worktree 也還在資料目錄（D120）。

## 機密：`_FILE` 寫法

`SPECDESK_SECRET_KEY`、`SPECDESK_SECRET_KEY_PREVIOUS`、`SPECDESK_DATABASE_URL` 都可以改用 `<名稱>_FILE` 指向一個檔案（29 §4），specdesk 讀檔案內容，去掉結尾的一個換行；兩種寫法同時設定是錯誤。compose 範例全部用 `_FILE` 搭配 compose 的 `secrets`。

直接用環境變數傳機密時，同一台主機上的 root 和同一個使用者看得到程序的初始環境（Linux 的 `/proc/<pid>/environ`），用 `_FILE` 就不會有這個問題。

## 網路和 reverse proxy

- specdesk 只提供 plain HTTP，TLS 由 reverse proxy 處理（25 §2）。compose 範例的 specdesk 沒有對外開 port，只有 Caddy 連得到，所以 `SPECDESK_TRUST_PROXY=true`：登入頻率限制改用 `X-Forwarded-For` 最右邊的位址。specdesk 的 port 對外開放時，不要設成 `true`。前面有好幾層 proxy，或別的容器也連得到 specdesk 的 port 時，改成列出每一層 proxy 的位址（IP 或 CIDR，逗號分隔；根目錄 README 的 "Sign-in rate limiting"）。
- proxy 必須原封不動轉送用戶端的 `Host`（含 port）。specdesk 用 `Host` 比對設定的 origin，其他的 `Host` 回 `421`。Caddy 預設就是這樣；nginx 的設定見根目錄 README 的 "Network access"。
- 專案的 MCP 端點（`/projects/<slug>/mcp`）的回應可能是 server-sent events，proxy 不能緩衝回應（Caddyfile 的 `flush_interval -1`）。
- specdesk 啟動時會對「wildcard bind、只有 https origin」印出警告，提醒 plain port 也在聽。容器裡這是預期的情況，只要 specdesk 的 port 沒有對外開放即可。
- 容器要能連到 Git 遠端：SSH 通常是 22 port，HTTPS 是 443 port。企業網路擋 22 port 時，GitHub 可以用 `ssh.github.com:443`，gitlab.com 可以用 `altssh.gitlab.com:443`（23 §7.1）。
- 要經過 proxy 才連得到遠端時，在 `.env` 設定 `HTTPS_PROXY`、`NO_PROXY`，`compose.yaml` 已經把這兩個傳進容器。specdesk 也會把 `HTTP_PROXY`、`ALL_PROXY`、小寫的 proxy 變數，以及自訂 CA 的 `SSL_CERT_FILE`、`SSL_CERT_DIR`、`GIT_SSL_CAINFO`、`GIT_SSL_CAPATH` 交給 git（23 §2），但 `compose.yaml` 沒有預先列出：需要時取消 `compose.yaml` 裡那段註解（或自己加進 `environment`），CA 檔要另外掛進容器。
- 實測結果（23 §7.1，#21）：`HTTPS_PROXY`、`NO_PROXY` 對 G0 和定期 fetch 都有作用。Git over HTTPS 要信任私有 CA，請用 `GIT_SSL_CAINFO` 指定 CA 檔（實測有效）；`SSL_CERT_FILE` 會不會被 git 採用取決於 git 的 TLS 後端，macOS 的 Homebrew git 2.51 上沒有作用，Linux 還沒驗證（#64）。

## 同一個資料目錄只能有一個 specdesk

伺服器啟動時獨占資料目錄，資料庫裡也放一筆實例租約；同一個資料目錄或同一個資料庫已經有實例在執行，第二個會拒絕啟動（D191、D194）。所以：

- 不要用 `docker compose up --scale specdesk=2`，也不要讓兩份 compose 掛同一個資料目錄或連同一個資料庫。
- **更新一律先停掉舊的、再啟動新的**。`docker compose up -d` 換映像時就是這樣做，不會讓新舊重疊。Kubernetes 用 `strategy: Recreate` 和 `replicas: 1`，不要用 rolling update。
- 正常停止（`SIGTERM`）會釋放租約，新的容器可以立刻啟動。還有工作時最多約 24 秒：先中斷正在算的檢查和建索引、停下還沒推的 merge，最多等連線 12 秒，再用最多 12 秒收尾；推到一半被中斷的 merge 下次啟動照遠端 Git 確定。所以停止的寬限時間（`compose.yaml` 的 `stop_grace_period`、Kubernetes 的 `terminationGracePeriodSeconds`）至少要 30 秒；`NITRO_SHUTDOWN_TIMEOUT`（毫秒，預設 12000）是這兩段各自的上限。程序異常結束時，新的容器要等舊租約到期（最多 60 秒）才能啟動，期間會以狀態碼 2 結束、由 `restart: unless-stopped` 重新啟動。

## 更新

1. 先備份（見下一節）。資料庫的 schema migration 只會往前：新版升級過的資料庫，舊版會拒絕使用，要退回舊版只能還原升級前的備份。
2. 把 `.env` 的 `SPECDESK_IMAGE` 改成新版本。
3. `docker compose pull && docker compose up -d`。compose 會先停掉舊容器，再用同一個資料目錄啟動新容器；新容器啟動時完成資料庫的 migration，`/api/health` 回 200 之後 Caddy 才會轉送。

### 加入 Asset 之前建立的專案

從加入 Asset 的版本（第 1 階段 P1-07）起，服務的 clone 對 Workspace 資料夾關掉 Git 的內容轉換：規格 repo 的 `.gitattributes` 裡的換行（`text`、`eol`）、`filter`、`ident`、`working-tree-encoding` 不再改寫 Workspace 的檔案（20 §8）。新建立的專案從 clone 的第一次取出就是原樣。

更早建立的專案只會補上設定，不會把已經照 `.gitattributes` 轉換取出的檔案重新取出。如果那個專案的規格 repo 的 `.gitattributes` 會轉換 Workspace 裡檔案的換行或編碼（例如 `* text=auto eol=crlf`），服務的 clone 會看到沒有人寫過的修改：主要 worktree 跟不上遠端，變更集的下一次寫入也可能 commit 這些轉換。這種專案請重新建立：先 merge 或放棄開著的變更集，刪除專案，再用同一個 repo 重新建立並完成 G0。規格 repo 沒有 `.gitattributes`，或沒有轉換 Workspace 裡的檔案時，不必處理。

## 備份和還原

資料庫（帳號、成員、職責、token、加密的 Git 認證、進行中的留言串、操作紀錄）不在遠端的變更集備份裡（D87、D134），要定期備份：

- **SQLite**：資料庫在資料目錄裡，備份整個資料目錄。WAL 模式下直接複製執行中的資料庫可能不一致，先停掉 specdesk：

  ```sh
  docker compose stop specdesk
  sudo tar --numeric-owner -cpzf specdesk-data-$(date +%Y%m%d).tar.gz .specdesk-data
  docker compose start specdesk
  ```

  使用 SQLite 時，資料目錄的備份是機密：裡面有 session、token 的雜湊和加密的 Git 認證。

- **PostgreSQL**：要備份的狀態集中在資料庫，資料目錄大部分可以從遠端和變更集的備份重建（D120）。

  ```sh
  docker compose -f compose.yaml -f compose.postgres.yaml exec -T postgres pg_dump -U specdesk -Fc specdesk > specdesk-$(date +%Y%m%d).dump
  ```

- **`SPECDESK_SECRET_KEY` 另外保管**，不和上面的備份放在一起。

**還原時保留檔案的擁有者。** 資料目錄裡的 clone 和 worktree 必須屬於 UID 10001（見下面的「Git 的擁有者檢查」）。用 `sudo tar --numeric-owner -xpzf …` 還原，或還原後執行 `sudo chown -R 10001:10001 .specdesk-data`。

**變更集的遠端備份用分支時**：平台不接受 `refs/specdesk/…` 這類自訂 ref 時，還沒 merge 的變更集會備份到 `specdesk/<id>` 分支（D87）。讓規格 repo 的 CI 略過這些分支，例如：

```yaml
# GitHub Actions
on:
  push:
    branches-ignore: ['specdesk/**']
```

```yaml
# GitLab CI
workflow:
  rules:
    - if: '$CI_COMMIT_BRANCH =~ /^specdesk\//'
      when: never
    - when: always
```

## 金鑰輪替

產生新的金鑰，舊的移到 `SPECDESK_SECRET_KEY_PREVIOUS`，重新啟動（29 §4、D187）：

```sh
openssl rand -base64 32 > secrets/specdesk_secret_key.new
mv secrets/specdesk_secret_key secrets/specdesk_secret_key_previous
mv secrets/specdesk_secret_key.new secrets/specdesk_secret_key
chmod 0444 secrets/specdesk_secret_key secrets/specdesk_secret_key_previous
```

在 `compose.yaml` 的 specdesk 加上 `SPECDESK_SECRET_KEY_PREVIOUS_FILE: /run/secrets/specdesk_secret_key_previous`，並在 `secrets` 加上對應的項目，然後 `docker compose up -d`。所有人會被登出（session 只接受目前的金鑰）；Git 認證用舊金鑰解開後會改用新金鑰重新加密，確定都換過之後才拿掉舊金鑰。

## 在 Git 平台上給 specdesk 的權限

specdesk 自己執行 merge 並 push 到目標分支，所以它用的認證必須能 push 到目標分支，包括繞過分支保護（D24）；第一版不提供「開 PR 由平台 merge」的做法。能不能繞過分支保護，要到第一次 merge 才知道（23 §2）。

建議的設定（D119，各平台機制的比較見 [23 §7.1](../docs/rfc/cross-cutting/23-git-team-server.md)）：

| 平台 | 建議 |
| --- | --- |
| GitHub | 用 specdesk 產生的 SSH 金鑰（G0 精靈顯示公鑰），在 repo 註冊成 deploy key 並勾選 write access，再把這把 deploy key 加進保護目標分支的 ruleset 的 bypass 名單 |
| GitLab 自架版 | project access token（HTTPS，Maintainer 角色），或由 service account 建立的 deploy key，並加進受保護分支的「Allowed to push and merge」 |
| gitlab.com Free | 由 service account 建立的 deploy key（project access token 需要 Premium 以上） |

- GitHub classic 分支保護：write deploy key 和管理員同樣對待，沒有把單一 deploy key 列為例外的選項。沒打開「Include administrators」（新介面是「Do not allow bypassing the above settings」，API 的 `enforce_admins`）時，deploy key 可以直接推受保護分支；打開就會被擋。用 ruleset 時，把 `DeployKey` 加進 bypass 對象（已在 github.com 用 REST API 驗證）。GitHub Free 的 private repo 不能用 ruleset 和分支保護。
- GitLab 的 deploy key 屬於建立它的人，建立者被封鎖或移除時 key 就失效，所以建議由 service account 建立。deploy key 也帶著建立者在專案裡的權限：project 搬到建立者不是成員的 group 之後，所有 push 都會被拒，所以 service account 要一直是成員。
- GitLab 的「Allowed to push and merge」可以個別加入 deploy key（用 API 時要用 POST；CE 的 PATCH 會忽略 `allowed_to_push`）；project access token 的 bot user 在 Free 方案不能個別加入，改用 Maintainer 角色。
- GitHub 撤銷的 fine-grained PAT 回 401（"Invalid username or token"），specdesk 會把專案標成認證失效。
- HTTPS token 會過期，設定時填入到期日，快到期時 specdesk 會提醒專案管理者。
- 建議長期分支只開放 bot push；有人直接 push 改到 Workspace 的 commit，分支合併時要另外核准（D180）。
- **實測狀況**（23 §7.1，#21）：上面的 GitHub 分支保護、ruleset 和 GitLab 推送名單已經實測。還沒確認的：github.com 的 ruleset 網頁介面有沒有 deploy key 這個 bypass 選項（REST API 可以設定）、GHES 和 gitlab.com 的行為，以及社群討論提到 GitHub 必要的 status check 可能仍會擋下直接 push。
- **repo 改名之後**：只靠 git 偵測不到遠端在平台上改名，所以改名後的新 URL 可以再被另一個 specdesk 專案綁定（舊 URL 對原本的專案照樣能用）。

## SSH 主機金鑰

specdesk 不會自動信任第一次連線（D201）。G0 精靈連到遠端取得主機金鑰後顯示指紋，專案管理者對照平台公布的指紋確認，specdesk 才儲存；也可以直接貼上 known_hosts。之後主機金鑰改變時，specdesk 停止連線，專案進入「認證失效」，要重新確認（D202）。

平台公布指紋的位置：GitHub 是 "GitHub's SSH key fingerprints" 文件，gitlab.com 是 "SSH host keys fingerprints" 文件；自架的 GitLab 或 GHES 向管理者索取。

## Git 的擁有者檢查

git 會拒絕在「擁有者不是目前使用者」的 repo 裡執行（`detected dubious ownership`）。specdesk 不設定 `safe.directory`，不放寬這個檢查（D215）。specdesk 的 clone 和 worktree 都由容器裡的服務使用者（UID 10001）建立，資料目錄本身也要屬於這個使用者；只要執行 specdesk 的始終是同一個 UID，就不會遇到這個檢查（25 §2，P0-19 的 CI 驗證過）。

從主機掛載進來、擁有者是其他 UID 的本機 repo 當遠端時（只在打開 `SPECDESK_ALLOW_LOCAL_REMOTES` 試用或測試時才會用到），git 一樣會拒絕，G0 的驗證不會通過（失敗分類 `local`）。這種 repo 要先改成 UID 10001 擁有，或在容器裡以服務使用者建立。

specdesk 自己也會檢查（D215）：

- **啟動時**：資料目錄本身、`projects/` 和每個專案目錄、每個 clone（和其中的 `.git`、`.git/HEAD`、`.git/config`）、每個變更集的 worktree 都要屬於執行 specdesk 的使用者而且讀得到，否則拒絕啟動（狀態碼 2），訊息列出有問題的路徑和修正方法；不逐一檢查每個物件檔（25 §2）。所以 bind mount 的資料目錄一定要先改成 UID 10001，只是讓 10001 可以寫入還不夠。以 root 執行時，訊息會要求改用擁有資料目錄的使用者執行，不會建議把資料目錄改成 root 的。
- **執行中**：git 回應 dubious ownership，或因為本機檔案權限失敗（`Permission denied`、讀不到設定檔）時，當成本機的設定錯誤：fetch 記成失敗（分類 `local`），變更集的操作回應 `change_set.local_configuration`，log 說明原因；specdesk 絕不搬開 worktree、不刪掉 clone 重新 clone。修正擁有者或權限之後就恢復。

要避免的做法：

- **用其他 UID 執行容器**（`user:`、`docker run -u`、Kubernetes 的 `runAsUser`）：資料目錄不屬於新的 UID，specdesk 會拒絕啟動。一律用映像預設的 UID 10001；Kubernetes 設定 `runAsUser: 10001`、`runAsGroup: 10001`、`fsGroup: 10001`。
- **用 root 執行**：D215 不禁止 root。資料目錄已經屬於 UID 10001 時，specdesk 會拒絕啟動；資料目錄是全新的（或屬於 root）時，specdesk 照常啟動，建立的資料都屬於 root，之後要換回映像預設的 UID 10001，得先把整個資料目錄 `chown -R 10001:10001`。映像預設就不用 root，不要加 root 的覆寫。
- **還原備份沒有保留擁有者**：見上面的「備份和還原」。
- **用 root 進容器手動操作 git**（`docker compose exec -u 0 specdesk git …`）：會被 git 的檢查擋下。需要手動檢查時用預設的使用者。

## Kubernetes

這個資料夾沒有附 Kubernetes 的 manifest。自己撰寫時注意：

- `replicas: 1`、`strategy: { type: Recreate }`（D191）。
- 資料目錄用 `ReadWriteOnce` 的 PersistentVolumeClaim，放在支援檔案鎖的本機磁碟類型。
- `securityContext`：`runAsUser: 10001`、`runAsGroup: 10001`、`fsGroup: 10001`、`fsGroupChangePolicy: OnRootMismatch`（只在根目錄的群組不對時才遞迴改群組，資料目錄很大時啟動不會變慢）、`runAsNonRoot: true`。
- volume 的根目錄通常屬於 root（`fsGroup` 只改群組），擁有者檢查會拒絕啟動（D215）。把 `SPECDESK_HOME` 設成 volume 裡一個還不存在的子目錄（例如 volume 掛在 `/var/lib/specdesk`，`SPECDESK_HOME=/var/lib/specdesk/data`），由 specdesk 以 UID 10001 建立；或用 initContainer 執行 `chown 10001:10001`。
- 機密用 Secret 掛成檔案，搭配 `SPECDESK_SECRET_KEY_FILE`。
- 加一個 startupProbe：資料庫的 migration 完成之前 `/api/health` 回 503，startupProbe 給足時間（例如 `periodSeconds: 5`、`failureThreshold: 36`），通過之後才開始 liveness probe，migration 期間不會被重新啟動。
- startup、readiness 和 liveness probe 都用 `GET /api/health`。kubelet 的 `httpGet` 從節點連進來，預設的 `Host` 是 Pod 的 IP，不是設定的 origin，會被回 `421`；改用 `exec` probe（和映像的 `HEALTHCHECK` 同一個指令，從容器裡連 `127.0.0.1`），或在 `httpGet` 的 `httpHeaders` 把 `Host` 設成 origin 的主機名稱。
- `terminationGracePeriodSeconds` 至少 30 秒。
