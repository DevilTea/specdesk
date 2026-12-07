# specdesk 平台的容器映像（P0-19；25 §2、D88、D96、D117、D120、D121、D191）。
#
# 建置：docker build -t specdesk:local .
# 部署方式、環境變數和資料目錄見 deploy/README.md。
#
# - 基底是固定版本的 Playwright 官方映像，用 digest 鎖住（25 §2、D96：完整映像，含 Chromium 和 Playwright）。
#   這個版本裡有 Node.js 24.20.0、git 2.43.0、OpenSSH 9.6p1（ssh、ssh-keygen、ssh-keyscan）。換版本時 tag 和
#   digest 一起改，版本要和 package.json 的 playwright 相同（下面的建置會檢查）。
# - 相依套件照 pnpm-lock.yaml 安裝（--frozen-lockfile），pnpm 的版本固定；套件內容和 npm 發佈的套件相同
#   （pnpm pack，依 package.json 的 files）。
# - bedrock 來自 workspace 的 packages/bedrock（private、不發布，D310），只是 specdesk 的 devDependency：建置 Nuxt
#   之前先建置它，Nitro 把用到的程式 inline 進 .output 的 chunk。執行時的 node_modules 只裝 dependencies，裡面沒有
#   bedrock，也沒有任何從 registry 裝的 bedrock 或 @deviltea 套件，下面三個階段都會檢查。workspace 的每個專案各有
#   自己的 pnpm-lock.yaml（pnpm-workspace.yaml 的 sharedWorkspaceLockfile: false），新增 packages/ 底下的專案時要一起
#   加進下面的 COPY 和 .dockerignore。
# - 映像裡沒有任何機密：SPECDESK_SECRET_KEY 一律在執行時提供（環境變數或 _FILE，D121、D190）。

ARG BASE_IMAGE=mcr.microsoft.com/playwright:v1.63.0-noble@sha256:eff16c30e6f3f4af0a03fa4b706120d5e9b0891c344a27d64559aff5900a4a27

# ---- 建置：安裝全部相依套件、建置 Nuxt，打包成和 npm 套件相同的內容 ----
FROM ${BASE_IMAGE} AS build
ARG BASE_IMAGE
ENV npm_config_store_dir=/pnpm-store \
	CI=true
WORKDIR /build
RUN npm install --global --prefix /opt/pnpm --no-audit --no-fund pnpm@10.34.4 \
	&& ln -s /opt/pnpm/bin/pnpm /usr/local/bin/pnpm \
	&& pnpm --version
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY packages/package.json packages/pnpm-lock.yaml packages/
COPY packages/bedrock/package.json packages/bedrock/pnpm-lock.yaml packages/bedrock/
# 基底映像的 Node.js 要符合 package.json 的 engines（Node 24 系列 24.11 以上；.npmrc 的 engine-strict 也會擋）。
RUN node -e " \
	const [major, minor] = process.versions.node.split('.').map(Number); \
	if (major !== 24 || minor < 11) throw new Error('Node.js ' + process.version + ' does not satisfy ' + require('./package.json').engines.node); \
	"
RUN --mount=type=cache,id=specdesk-pnpm-store,target=/pnpm-store \
	pnpm install --frozen-lockfile
# 基底映像的 Playwright 版本要和 package.json 的 playwright 相同，映像裡也要有這個版本用的 Chromium，之後的階段
# （正式證據、縮圖，D96）才能直接用映像裡的瀏覽器。
RUN node -e " \
	const { dirname, join } = require('node:path'); \
	const want = require('./package.json').devDependencies.playwright; \
	if (!process.env.BASE_IMAGE.includes(':v' + want + '-')) throw new Error('BASE_IMAGE ' + process.env.BASE_IMAGE + ' is not Playwright ' + want); \
	const core = dirname(require.resolve('playwright-core/package.json', { paths: [dirname(require.resolve('playwright/package.json'))] })); \
	const chromium = require(join(core, 'browsers.json')).browsers.find(browser => browser.name === 'chromium'); \
	if (!require('node:fs').existsSync('/ms-playwright/chromium-' + chromium.revision)) throw new Error('The base image has no Chromium ' + chromium.revision + ' for Playwright ' + want); \
	"
COPY . .
# pnpm run build 先建置 packages/bedrock 再建置 Nuxt；pnpm pack 會再跑一次 prepack（同一個 build），所以這裡
# 直接用 pack 觸發建置。打包出來的 specdesk 執行時不能需要 bedrock：dependencies 裡不能有它。
RUN mkdir -p /pack/specdesk /package \
	&& pnpm pack --pack-destination /pack/specdesk \
	&& tar -xzf /pack/specdesk/specdesk-*.tgz -C /package --strip-components=1 \
	&& node -e " \
		const dependencies = Object.keys(require('/package/package.json').dependencies ?? {}); \
		const found = dependencies.filter(name => name === 'bedrock' || name.startsWith('@deviltea/')); \
		if (found.length > 0) throw new Error('Packed specdesk depends on workspace packages at runtime: ' + found); \
		"

# ---- 執行時的相依套件：只裝 dependencies，同樣照 lockfile ----
FROM build AS production-dependencies
WORKDIR /dependencies
RUN cp /build/package.json /build/pnpm-lock.yaml /build/pnpm-workspace.yaml /build/.npmrc ./ \
	&& for project in packages packages/bedrock; do \
		mkdir -p "$project" && cp "/build/$project/package.json" "/build/$project/pnpm-lock.yaml" "$project/"; \
	done
RUN --mount=type=cache,id=specdesk-pnpm-store,target=/pnpm-store \
	pnpm install --frozen-lockfile --prod --filter specdesk
# bedrock 是 devDependency，--prod 不會裝；確認執行時的 node_modules 沒有它，也沒有 @deviltea 的套件。
RUN test ! -e node_modules/bedrock && test ! -e node_modules/@deviltea

# ---- 執行 ----
FROM ${BASE_IMAGE} AS runtime
# tini 當 PID 1：轉送 SIGTERM 給 specdesk，並回收 git、ssh 留下的子程序。版本取自 Ubuntu noble 的 Release
# pocket（不會再變動）。
ARG TINI_VERSION=0.19.0-1
RUN apt-get update \
	&& apt-get install -y --no-install-recommends tini=${TINI_VERSION} \
	&& rm -rf /var/lib/apt/lists/*
# 服務使用者的 UID/GID 固定是 10001，是映像對外的約定：資料目錄裡的 clone 和 worktree 都屬於這個使用者，git 的
# 擁有者檢查（safe.directory）才會通過。升級映像時不能改。
RUN groupadd --system --gid 10001 specdesk \
	&& useradd --system --uid 10001 --gid 10001 --home-dir /home/specdesk --create-home --shell /usr/sbin/nologin specdesk \
	&& install -d -m 0700 -o 10001 -g 10001 /var/lib/specdesk
# 程式碼屬於 root，服務使用者只能讀。下面的檢查逐一確認執行時需要的指令（dash 的 `command -v` 只看第一個參數）。
COPY --from=build /package /opt/specdesk
COPY --from=production-dependencies /dependencies/node_modules /opt/specdesk/node_modules
RUN chmod 0755 /opt/specdesk/bin/specdesk.mjs \
	&& ln -s /opt/specdesk/bin/specdesk.mjs /usr/local/bin/specdesk \
	&& specdesk --version \
	&& test ! -e /opt/specdesk/node_modules/bedrock && test ! -e /opt/specdesk/node_modules/@deviltea \
	&& git --version \
	&& for tool in ssh ssh-keygen ssh-keyscan tini; do command -v "$tool" >/dev/null || { echo "missing $tool" >&2; exit 1; }; done

# 平台設定的預設值（29 §4）：容器內 listen 0.0.0.0（25 §2），所以一定要另外設定 SPECDESK_PUBLIC_URL 或
# SPECDESK_ALLOWED_ORIGINS，沒有設定時伺服器拒絕啟動。SPECDESK_SECRET_KEY 一律在執行時提供。
ENV SPECDESK_HOME=/var/lib/specdesk \
	SPECDESK_LISTEN_HOST=0.0.0.0 \
	PORT=3000
WORKDIR /home/specdesk
USER 10001:10001
# 唯一的資料目錄（25 §2、D88）：每個專案的 clone 和 worktree、交易日誌，使用 SQLite 時還有資料庫。要持久化。
VOLUME ["/var/lib/specdesk"]
EXPOSE 3000
# 平台資料庫開啟並完成 migration 之前，/api/health 回 503；start-period 留 90 秒給 migration。崩潰後重新啟動時，上一個
# 實例的資料庫租約還沒到期（最多 60 秒，D194）的話，伺服器以狀態碼 2 結束，由容器的重新啟動機制（例如 compose 的
# restart: unless-stopped）再試，不在這裡等待。
HEALTHCHECK --interval=10s --timeout=5s --start-period=90s --retries=3 \
	CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.NITRO_PORT || process.env.PORT || 3000) + '/api/health').then(r => process.exit(r.status === 200 ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["/usr/bin/tini", "--", "specdesk"]
CMD ["dev"]
