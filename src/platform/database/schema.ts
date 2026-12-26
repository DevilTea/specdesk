/**
 * 平台資料庫的表格型別（29 §5、D120），給 Kysely 的 query builder 檢查欄位名稱和型別。
 *
 * 之後的工作項目（P0-07 token、P0-09 G0 的連線設定、P0-16 操作紀錄）新增 migration 時，在這裡加上對應的表格。
 * 命名和型別的慣例（兩種資料庫都得到相同的結果）見 `connection.ts` 開頭的說明。
 *
 * P0-05 的帳號表格時間一律存成 Unix 毫秒的 `bigint`（`*_at`）；`schema_migrations.applied_at` 例外，是 ISO 8601 字串。
 */
export interface PlatformSchema {
	schema_migrations: SchemaMigrationsTable
	instance_lease: InstanceLeaseTable
	accounts: AccountsTable
	account_passwords: AccountPasswordsTable
	account_identities: AccountIdentitiesTable
	account_setup_links: AccountSetupLinksTable
	account_sessions: AccountSessionsTable
	audit_log: AuditLogTable
	projects: ProjectsTable
	project_roles: ProjectRolesTable
	project_role_permissions: ProjectRolePermissionsTable
	project_members: ProjectMembersTable
	project_member_roles: ProjectMemberRolesTable
	project_tokens: ProjectTokensTable
	project_token_roles: ProjectTokenRolesTable
	project_token_permissions: ProjectTokenPermissionsTable
	project_repositories: ProjectRepositoriesTable
	project_git_credentials: ProjectGitCredentialsTable
	change_sets: ChangeSetsTable
	change_set_authors: ChangeSetAuthorsTable
	change_set_conflicts: ChangeSetConflictsTable
	change_set_approvals: ChangeSetApprovalsTable
	change_set_approval_roles: ChangeSetApprovalRolesTable
	change_set_external_commits: ChangeSetExternalCommitsTable
	branch_merges: BranchMergesTable
	workspace_last_valid_settings: WorkspaceLastValidSettingsTable
	review_threads: ReviewThreadsTable
	review_messages: ReviewMessagesTable
	review_decisions: ReviewDecisionsTable
	review_tombstones: ReviewTombstonesTable
	review_archive_slots: ReviewArchiveSlotsTable
	review_archive_objects: ReviewArchiveObjectsTable
	review_mentions: ReviewMentionsTable
	inbox_items: InboxItemsTable
	rejection_counts: RejectionCountsTable
	rejection_count_backfills: RejectionCountBackfillsTable
}

/**
 * 寫入和 merge 被拒的計數表（D270 的 dogfood 統計；26 §3〔共識：D283、D462〕；`src/platform/rejections/counts.ts`）。只記原因代碼 ×
 * 日期 × 專案的次數，不記內容（請求、訊息、資源 ID 都不記）。一次被拒在 `detail` 是空字串的那一列加 1；回應的診斷裡和頂層代碼不同的
 * 診斷碼，每種另外在 `detail` 是那個診斷碼的那一列加 1（同一次被拒裡同一種只算一次）。
 */
export interface RejectionCountsTable {
	/** 專案的內部 ID（不設外鍵，專案刪除後照樣留著）。 */
	project_id: string
	/** 被拒的日期，UTC 的 `YYYY-MM-DD`。 */
	day: string
	/** 回應的頂層代碼，例如 `semantic.invalid_node`、`merge.restrictions`。 */
	code: string
	/** 空字串：這個代碼被拒的次數。其他：這個代碼底下出現這個診斷碼的次數，例如 `semantic.expression_invalid`。 */
	detail: string
	count: number
}

/** 從轉移紀錄回填過的計數（D456 (3)）：一份回填一列，同一份不會再回填（`src/platform/rejections/backfills.ts`）。 */
export interface RejectionCountBackfillsTable {
	/** 回填的名稱，例如 `spec-migration-2026-12-17`。 */
	id: string
	/** 回填到哪個專案。 */
	project_id: string
	/** Unix 毫秒。 */
	applied_at: number
}

/**
 * 訊息 mention 的對象（P1-12、27 §5、D150；`src/platform/reviews/mentions.ts`）：一則訊息 mention 了哪些成員或職責，依 `position`
 * 排列。記下送出當時的名稱，之後成員離開、職責改名或刪除時照樣看得出當時 mention 的是誰。mention 是訊息內容：跟著訊息歸檔（P1-11），
 * 歸檔落地之後從這裡刪掉。
 */
export interface ReviewMentionsTable {
	project_id: string
	/** 訊息：留言串 ID 和位置（不設外鍵，比照收件匣）。 */
	thread_id: string
	message_position: number
	/** 在這則訊息的 mention 裡的順序，從 0 開始；`(thread_id, message_position, position)` 不重複。 */
	position: number
	/** `account`（成員）或 `role`（職責）。 */
	target_kind: string
	/** 帳號 ID 或職責 ID。 */
	target_id: string
	/** 送出當時的顯示名稱（成員）或職責名稱。 */
	target_name: string
}

/**
 * 收件匣（P1-12、27 §5、D150）：一個帳號在一個專案收到的一則通知，對應一則 mention 到他的訊息。mention 職責時在送出的當下展開成
 * 擁有它的成員，每人一列；同一則訊息同時 mention 本人和他的職責時只有一列，`direct`、`via_roles` 記下原因。
 */
export interface InboxItemsTable {
	/** UUIDv7（收件匣依它排列）。 */
	id: string
	project_id: string
	/** 收到通知的帳號。 */
	account_id: string
	/** 訊息：留言串 ID 和位置（不設外鍵：留言串歸檔之後從資料庫刪掉，通知照樣留著，P1-11）。 */
	thread_id: string
	message_position: number
	/** 1：直接 mention 這個成員。 */
	direct: number
	/** 經由哪些職責收到（職責 ID 的 JSON 陣列），沒有時是 `[]`。 */
	via_roles: string
	/** 已讀的時間；未讀是 null。 */
	read_at: number | null
	created_at: number
}

/**
 * resolve 時記錄的 Decision（P1-11、27 §4 第 4 點；D76、D265）：一個留言串最多一筆，跟著留言串歸檔。帶記錄當下看到的版本和錨點的
 * digest（D247，和交接的 pin 相同）：P1-16 的豁免綁定這個 digest，內容改變時失效。等待時間內可以修改或撤回（D75，撤回就是刪掉這一列）。
 */
export interface ReviewDecisionsTable {
	thread_id: string
	project_id: string
	body: string
	/** 記錄的人（透過 token 的算擁有者，D85）和當時的顯示名稱、token 的名稱。 */
	author_account_id: string
	author_via: string
	author_name: string
	author_token_name: string | null
	author_agent: number
	/** 記錄當下看到的版本（欄位的意思同 `review_messages.seen_*`）；錨定在已經關閉的變更集上時全是 null。 */
	seen_change_set_id: string | null
	seen_branch: string | null
	seen_commit: string | null
	seen_write_sequence: number | null
	seen_anchor: string | null
	seen_digest: string | null
	created_at: number
	/** 最後一次修改的時間（D75）。 */
	edited_at: number | null
	/** 歸檔前被標記刪除、說明清掉的時間（D297、D298）：說明清成空字串，錨點的 digest 和效力不變。 */
	redacted_at: number | null
	/**
	 * 種類和綁定（W-03h2；11 §7.4，D278、D329）：JSON，`{ kind, binds[], finding? }`（`src/platform/reviews/decision-binding.ts`）。
	 * 沒有種類的一般 Decision 是 null；說明被標記刪除時這一欄不變（D298）。
	 */
	binding: string | null
}

/**
 * 歸檔之後的刪除標記（P1-11、27 §4 第 6 點；D75），還沒寫進 Git 的那些：下一次歸檔寫成 `reviews/<留言串>/tombstones/<ID>.json`
 * 之後刪掉這一列。同一個對象只有一筆。
 */
export interface ReviewTombstonesTable {
	/** UUIDv7。 */
	id: string
	project_id: string
	/** 已經歸檔的留言串。 */
	thread_id: string
	/** 標記刪除的訊息位置；`-1` 是 Decision。 */
	target_position: number
	author_account_id: string
	author_via: string
	author_name: string
	author_token_name: string | null
	author_agent: number
	created_at: number
	/** 正在進行的歸檔（同 `review_threads.archive_claim`）。 */
	archive_claim: string | null
	/** 上一次歸檔沒有寫進 Git 的原因（診斷碼的 JSON 陣列）。 */
	archive_held: string | null
	/**
	 * 1：還沒清掉內容（D297）。留言串有前一次結果不明的歸檔留下的標記時，先不清：下一次歸檔照遠端確定，已經落地就是歸檔後的刪除（只是
	 * 不顯示，D292），沒有落地時先清掉內容再重新產生。
	 */
	redact_pending: number
}

/**
 * 歸檔寫進本機 clone 的、帶留言內容的 blob（D297）：寫之前先記下 ID 和檔案（崩潰也不會留下沒有紀錄的內容）。那個檔案的內容被清掉、修改或
 * 撤回時，同一個交易只把那個檔案的紀錄標成 `doomed`（訊息是 `messages/<位置>.json`，Decision 的說明是 `thread.json`），之後只刪這些
 * loose 物件（不做整個 clone 的 prune，也不碰其他東西）；刪不掉的（例如被打包了）紀錄留著，之後再試。同一個 blob 又被寫進來時取消標記。
 * 歸檔落地之後沒有標成 `doomed` 的紀錄刪掉（內容已經在 Git 裡，D292）。
 */
export interface ReviewArchiveObjectsTable {
	project_id: string
	oid: string
	thread_id: string
	/** 檔案在 Workspace 裡的路徑（`reviews/<留言串>/messages/<位置>.json` 或 `reviews/<留言串>/thread.json`）。 */
	path: string
	/** 1：要從 clone 刪掉。2：被打包了、一個一個刪不掉（終止狀態，記過 log；之後不再處理，也不算歸檔的工作）。 */
	doomed: number
	created_at: number
}

/**
 * 每個專案上一次處理過的離峰時段（D99、D291）：那個 UTC 整點的時間。離峰時段過了就算處理過，不論有沒有東西要歸檔；重新啟動之後照這裡判斷，
 * 同一個時段不會跑兩次。
 */
export interface ReviewArchiveSlotsTable {
	project_id: string
	last_slot: number
}

/**
 * 進行中的 Review 留言串（P1-10、27 §2–§4；`src/platform/reviews/store.ts`）。留言串不綁分支（27 §1）；resolve、dismiss 之後也
 * 先留在這裡，等待時間過後由 P1-11 的定期歸檔寫進 Git（D73、D74、D99），落地之後整列刪掉（D72）。
 */
export interface ReviewThreadsTable {
	/** UUIDv7。 */
	id: string
	project_id: string
	/** `review`（一般的留言串）或 `impact`（P1-14 的影響確認串，27 §3.1）。 */
	kind: string
	/** 錨點的寫法（27 §3）：`node`、`topic`、`change_set`、`resource`。 */
	anchor_kind: string
	/** 錨點的內部 ID（D57、D73）：語意節點（Rule 是自己的資源，D321）、主題、變更集或資源的 ID。 */
	anchor_id: string
	/** 開的時候解析到的種類（例如 `rule`、`feature`、`topic`、`fixture`、`asset`；變更集是 `change-set`）：定案權限照它的分類判斷（22 §1.1、D167）。 */
	anchor_node_kind: string
	/** 錨定在例子表的列上時（W-03f，27 §3、D357）：列的 ID；`anchor_id` 是 Scenario 的 ID。其他錨點是 null。 */
	anchor_row: string | null
	/** `open`、`ready`、`resolved`、`dismissed`（27 §2、D165）。 */
	state: string
	/** 1：阻擋性（D126）。只由人設定：人開的預設是 1；Agent 開的開的時候是 0，之後只有定案權限能改（D288）。 */
	blocking: number
	/**
	 * 屬於哪個變更集（D126）：錨定在 `{changeSetId}` 上的是那個變更集；在變更集的版本上開的是那個變更集；在長期分支的內容上開的是
	 * null（不擋 merge，改成擋 G2）。
	 */
	change_set_id: string | null
	/** 在長期分支的內容上開的：那個分支的名稱。 */
	opened_branch: string | null
	/** 發起人的帳號 ID（透過 token 的算擁有者，D85）。 */
	opened_by: string
	/** `''`、`agent-token:<id>` 或 `personal-token:<id>`（D129）。 */
	opened_via: string
	/** 1：Agent token 開的（D125：發起人自己 resolve 不適用；D126：開的時候不是阻擋性）。 */
	opened_by_agent: number
	/** 訊息的數量（下一則訊息的位置）。 */
	message_count: number
	/** resolve 或 dismiss 的時間和執行的帳號。 */
	closed_at: number | null
	closed_by: string | null
	created_at: number
	updated_at: number
	/**
	 * 正在進行的歸檔（P1-11）：歸檔讀取內容之前寫上這次的 ID，結束時清掉（落地的留言串整列刪掉）。有值的時候不能修改、撤回（D75），
	 * 歸檔讀到的內容就是寫進 Git 的內容。同一個專案的歸檔一次一個，所以下一次歸檔開始時還留著的都是中斷的那一次留下的。
	 */
	archive_claim: string | null
	/** 上一次歸檔沒有自動歸檔它的原因（診斷碼的 JSON 陣列，27 §4 第 5 點：違反條件的退回，需要人處理）；歸檔成功或條件恢復時清掉。 */
	archive_held: string | null
	/**
	 * 歸檔看到這個留言串的內容已經在遠端的 Git 歷史裡的時間（D292、D297）：結果不明的歸檔其實落地了，之後歸檔分支上的檔案又被改掉，所以
	 * 留言串照「既有檔案不同」退回、還在資料庫。有值時算已經歸檔：不能修改、撤回，之後的刪除標記只是不顯示，不清內容。
	 */
	archive_landed: number | null
	/**
	 * 影響確認串的資料（P1-14，27 §3.1；`src/platform/reviews/impact-threads.ts` 的 JSON）：分類、開的時候系統帶入的受影響節點清單和
	 * 上游節點，D152 自動開的另外帶被取代的舊確認，resolve 時記下確認的時間點和兩組結果（D151）。一般的留言串是 null。跟著留言串
	 * 歸檔（寫進 `thread.json`），落地之後和那一列一起刪掉。
	 */
	impact: string | null
}

/**
 * 留言串的訊息（27 §4 第 2 點、D73）：留言、狀態的改變和阻擋性的改變，依 `position` 排列。每則訊息記下留言當下看到的版本：
 * 哪個變更集或分支、哪個 commit，錨點是節點或資源時另外記它在那個版本的 digest（D247，`pinDigests`）。
 */
export interface ReviewMessagesTable {
	/** UUIDv7。 */
	id: string
	thread_id: string
	project_id: string
	/** 在留言串裡的位置，從 0 開始；`(thread_id, position)` 不重複。 */
	position: number
	/** `comment`（留言）、`state`（狀態改變，`state` 是新的狀態）、`blocking`（阻擋性改變，`blocking` 是新的值）。 */
	kind: string
	/** 內容；狀態或阻擋性的改變可以不附說明（空字串）。 */
	body: string
	state: string | null
	blocking: number | null
	/** 留言的人（透過 token 的算擁有者，D85）和當時的顯示名稱、token 的名稱（22 §1.2：token 的名稱是它在留言裡的顯示名稱）。 */
	author_account_id: string
	author_via: string
	author_name: string
	author_token_name: string | null
	/** 1：Agent token。 */
	author_agent: number
	/** 看到的版本：變更集（`seen_change_set_id`、寫入序號）或長期分支（`seen_branch`），和那個 commit。沒有記版本的狀態改變全是 null。 */
	seen_change_set_id: string | null
	seen_branch: string | null
	seen_commit: string | null
	seen_write_sequence: number | null
	/** 錨點在那個版本：`present`、`deleted`（軟刪除，D58）、`missing`；錨定在變更集上時是 null。 */
	seen_anchor: string | null
	/** 錨點在那個版本的 digest（`sha256:…`，D247）；不存在或錨定在變更集上時是 null。 */
	seen_digest: string | null
	created_at: number
	/** 歸檔前最後一次修改內容的時間（D75，P1-11）。 */
	edited_at: number | null
	/** 歸檔前撤回的時間（D75，P1-11）：內容清成空字串，歸檔時只留位置、作者和時間。 */
	withdrawn_at: number | null
	/** 歸檔前被標記刪除、內容清掉的時間（D297）：內容清成空字串，歸檔時不寫內容。 */
	redacted_at: number | null
}

/**
 * 每個分支最後一份有效的 Workspace 設定（D225、23 §2；`src/platform/workspace/last-valid-settings.ts`）。只記遠端追蹤分支
 * （最近一次 fetch 的 `refs/remotes/origin/<分支>`）的最新 commit 上讀到的有效設定，不記變更集的內容。
 */
export interface WorkspaceLastValidSettingsTable {
	project_id: string
	/** 分支名稱（不含 `refs/heads/`）。 */
	branch: string
	/** 讀到這份設定的 commit。 */
	commit_id: string
	/** 驗證過的整份設定（`WorkspaceSettings`），JSON 字串。 */
	settings: string
	/** 第一次讀到這個 commit 上的有效設定的時間（Unix 毫秒）；同一個 commit 再讀到不更新。 */
	recorded_at: number
}

/**
 * 分支合併時在來源分支上找到的外部 commit（P0-14、23 §5.1、D180）：不是 specdesk 產生（Kind 和簽章都對，〔推得：D180、D216〕）、
 * 又改到 Workspace 的 commit，照 `rev-list` 的順序。`paths` 是 JSON 陣列：和每一個 parent 都不同的 Workspace 路徑
 * （〔推得：D180〕），Workspace 裡的相對路徑。合併變更集的核准範圍包括這些路徑（〔推得：D127、D180〕）。
 */
export interface ChangeSetExternalCommitsTable {
	change_set_id: string
	position: number
	commit_id: string
	paths: string
}

/**
 * 分支合併（P0-14、23 §5.1、D83）正要推、或已經推上去的 merge commit（〔推得：D183〕：先記下再 push，以遠端是否含有這個
 * commit 為準）。`state`：`pending`（結果還沒確定）、`merged`、`refused`（確定沒有落地）。合併變更集的 merge 走變更集的紀錄，
 * 不在這裡。
 */
export interface BranchMergesTable {
	/** UUIDv7。 */
	id: string
	project_id: string
	source_branch: string
	target_branch: string
	/** 這次合併固定下來的來源 commit（merge commit 的第二個 parent）。 */
	source_commit: string
	/** 目的分支當時的 commit（merge commit 的第一個 parent，push 的租約）。 */
	base_commit: string
	merge_commit: string
	state: string
	/** 執行的人：帳號 ID。 */
	merged_by: string
	created_at: number
	settled_at: number | null
}

/**
 * 專案的 token（P0-07、22 §1.2；D85、D123、D179、D186、D198–D200）。一個 token 只屬於一個專案和一個帳號；選定的權限
 * 在 `project_token_permissions`，每次請求和擁有者目前的上限取交集重新計算（`src/platform/projects/tokens.ts`）。
 */
export interface ProjectTokensTable {
	/** UUIDv7：內部 ID，audit log 和 D23、D178 的作者紀錄用它。 */
	id: string
	/** token 字串裡公開的查詢 ID（10 個 base32 字元），不重複；遮罩後的顯示也用它。 */
	public_id: string
	project_id: string
	/** 擁有者（22 §1.2：名冊上只有人）。 */
	account_id: string
	/** `agent` 或 `personal`，建立時決定，之後不能改。 */
	type: string
	/** 擁有者取的名稱，例如「筆電上的 Claude Code」。一行，最多 80 個字元。 */
	name: string
	/** 整個 token 字串的 `sha256:<hex>`。 */
	secret_hash: string
	/** 1：Agent token 限定了職責（D179），權限上限是 `project_token_roles` 裡、擁有者目前仍然擁有的職責的聯集。 */
	role_scoped: number
	created_at: number
	/** 建立時指定的到期時間；平台的最長效期另外在每次請求時檢查（D186）。 */
	expires_at: number
	/** 最近一次驗證成功的時間（最多每分鐘寫一次）。 */
	last_used_at: number | null
	revoked_at: number | null
	/** 撤銷的人：帳號 ID、`cli:<作業系統使用者>` 或 `system`（最長效期調低，D199）。 */
	revoked_by: string | null
	/** 撤銷的原因（`TokenRevocationReason`）：`owner`、`project_admin`（D200）、`cli`、`max_lifetime`（D199）、`member_removed`、`account_deactivated`。 */
	revoked_reason: string | null
}

/** 限定職責的 Agent token 代表的職責（D179）。 */
export interface ProjectTokenRolesTable {
	token_id: string
	role_id: string
}

/** token 選定的權限（D198）：建立時明確選定、之後由擁有者調整；實際權限是它和擁有者目前上限的交集。一個 key 一列。 */
export interface ProjectTokenPermissionsTable {
	token_id: string
	permission: string
}

/**
 * 實例守衛的資料庫租約（D194），整個平台只有一列（`id` 固定是 `platform`）。伺服器在 migration 之前就讀寫
 * 這個表格，所以建立之後不能修改（`src/platform/instance-guard/database-lease.ts`）。
 */
export interface InstanceLeaseTable {
	id: string
	instance_id: string
	/** 持有者的說明（pid、主機、資料目錄、啟動時間），JSON。 */
	holder: string
	/** 毫秒時間戳記，資料庫的時鐘。 */
	acquired_at: number
	heartbeat_at: number
	expires_at: number
}

/** 已經套用的 migration，一個版本一列（`migrator.ts`）。 */
export interface SchemaMigrationsTable {
	version: number
	name: string
	/** 套用時間，ISO 8601 UTC 字串。 */
	applied_at: string
}

/**
 * 平台帳號（29 §2、§3，D117、D118）。帳號有內部 ID；登入方式另外連結（`account_passwords`、
 * `account_identities`），換登入方式時帳號不動。帳號不刪除，只停用（D187）。
 */
export interface AccountsTable {
	/** UUIDv7。 */
	id: string
	/** 登入名稱：小寫，`^[a-z0-9][a-z0-9._-]{0,31}$`，不重複。 */
	username: string
	display_name: string
	/** 小寫；沒有時為 null。不重複。 */
	email: string | null
	/** 平台管理員：1 或 0。 */
	is_admin: number
	/** 停用的時間；啟用中為 null。 */
	deactivated_at: number | null
	/**
	 * 最近一次停用的時間，恢復後也保留：這個時間以前發出的憑證一律失效，恢復後也不會回來（29 §2）。
	 * session 另外直接作廢；專案的 token（P0-07）靠這個欄位判斷。從來沒停用過時為 null。
	 */
	credentials_revoked_at: number | null
	created_at: number
	updated_at: number
}

/** 本機帳號密碼提供者的密碼：argon2id 的 PHC 字串，參數和 salt 一起存。一個帳號最多一列。 */
export interface AccountPasswordsTable {
	account_id: string
	password_hash: string
	set_at: number
}

/**
 * 外部身分（D118）：提供者加 subject 連結到帳號，一個帳號可以連結多個。第一版只有本機密碼，這個表格
 * 還沒有資料；之後的 OIDC、LDAP 提供者寫進這裡，不必改 schema。
 */
export interface AccountIdentitiesTable {
	id: string
	account_id: string
	/** 提供者的 ID，例如 `oidc`、`ldap`。 */
	provider: string
	/** 提供者那邊的穩定識別，例如 OIDC 的 `sub`。`(provider, subject)` 不重複。 */
	subject: string
	created_at: number
}

/** 一次性的密碼設定連結（29 §3、D187）。只存權杖的 SHA-256。 */
export interface AccountSetupLinksTable {
	id: string
	account_id: string
	/** `sha256:<hex>`，不重複。 */
	token_hash: string
	created_at: number
	expires_at: number
	/** 使用的時間；用過就不能再用。 */
	used_at: number | null
	/** 重新產生連結時，舊連結的作廢時間。 */
	revoked_at: number | null
}

/** 平台自己發的登入 session（D118、D186）。cookie 帶 session ID 和一段隨機值；這裡只存隨機值的 SHA-256。 */
export interface AccountSessionsTable {
	id: string
	account_id: string
	/** `sha256:<hex>`。 */
	secret_hash: string
	/** 登入時用的提供者，例如 `local`。 */
	provider: string
	/** 登入時的 origin；session 只在這個 origin 有效（loopback 的 origin 彼此通用）。 */
	origin: string
	user_agent: string
	created_at: number
	last_seen_at: number
	expires_at: number
	/** 登出、停用帳號、重新產生設定連結或設定新密碼時的作廢時間。 */
	revoked_at: number | null
}

/**
 * 平台層級的 audit log 和專案的操作紀錄（29 §2、§3、§7、§8，22 §4；D72、D128、D187；P0-16）：同一個表格，
 * `scope` 區分平台（`platform`）和專案（`project`），`project_id` 指向專案。事件的清單和寫入、查詢的規則見
 * `src/platform/accounts/audit.ts`。專案層級的紀錄在刪除專案時跟著刪掉，平台層級的保留。
 */
export interface AuditLogTable {
	/** UUIDv7，依配發順序遞增。 */
	id: string
	occurred_at: number
	/** `platform` 或 `project`。 */
	scope: string
	project_id: string | null
	/** `account`（登入的帳號）、`cli`（主機上的 CLI）、`anonymous`（例如拿著設定連結的人）、`system`。 */
	actor_kind: string
	actor_account_id: string | null
	/** CLI 時是作業系統的使用者名稱；透過專案的 token 時是 `token:<id>`；其他情況為 null。 */
	actor_label: string | null
	/** 透過專案的 token 操作時，token 的內部 ID（P0-16，D129）。 */
	actor_token_id: string | null
	/** 透過 token 操作時 token 的類型（`agent`、`personal`）；寫入當時記下，token 刪掉之後照樣保留。 */
	actor_token_type: string | null
	/** 專案層級的紀錄透過 token 時，token 當時的名稱（22 §4〔推得：§1.2〕）；平台層級的紀錄不記。 */
	actor_token_name: string | null
	/** 事件，例如 `account.created`。 */
	action: string
	target_kind: string | null
	target_id: string | null
	/** 事件的細節，JSON 物件的文字；不放機密。 */
	details: string | null
}

/**
 * 專案（29 §1、§6–§8，D117、D136、D181）。一個專案對應一個規格 repo 和一個 Workspace（D70）；G0 的連線設定
 * （遠端 URL、認證、Workspace 路徑）由 P0-09 另外加表格或欄位。
 *
 * 狀態由 `phase`、`credentials_failed_at`、`archived_at` 組成（`src/platform/projects/state.ts`）；
 * `deleting_at` 不是 null 時刪除正在進行，端點已經消失，完成後整列和專案的資料一起刪掉（29 §7）。
 */
export interface ProjectsTable {
	/** UUIDv7。過渡期的單一 Workspace 專案（P0-09 移除）例外，是 `local-` 加雜湊。 */
	id: string
	/** 端點用的識別（`/projects/<slug>/mcp`，29 §1）：`^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$`，不重複，建立後不能改。 */
	slug: string
	/** 專案名稱：一行，最多 100 個字元。刪除時要輸入它確認（29 §7）。 */
	name: string
	/** `setup`、`uninitialized` 或 `ready`。 */
	phase: string
	archived_at: number | null
	credentials_failed_at: number | null
	deleting_at: number | null
	/** 建立專案的帳號；CLI 或系統建立時為 null。 */
	created_by: string | null
	created_at: number
	updated_at: number
}

/**
 * 專案的職責（22 §1.1、D122）：一組權限 key 加上給 Agent 的撰寫指引，每個專案自訂。核准規則用 `id` 引用職責
 * （D124、D173），所以 `id` 是持久的內部 ID，改名不影響。
 */
export interface ProjectRolesTable {
	/** UUIDv7。 */
	id: string
	project_id: string
	/** 一行，最多 50 個字元；同一個專案裡不重複。 */
	name: string
	/** 透過 MCP 交給這個人的 Agent 的撰寫指引（軟約束），沒有時是空字串。 */
	guidance: string
	/** 從哪個平台範本建立（`ROLE_TEMPLATE_IDS`）；自訂的職責為 null。只是紀錄，權限以 `project_role_permissions` 為準。 */
	template: string | null
	created_at: number
	updated_at: number
}

/** 職責點亮的權限 key（`PROJECT_PERMISSION_KEYS`），一個 key 一列。 */
export interface ProjectRolePermissionsTable {
	role_id: string
	permission: string
}

/**
 * 專案成員（22 §1.1、29 §2）：帳號屬於平台，成員關係屬於專案。帳號停用時成員關係失效，恢復後回來：這裡不刪也
 * 不改，查詢時排除停用中的帳號（`accounts.deactivated_at`）。
 */
export interface ProjectMembersTable {
	project_id: string
	account_id: string
	created_at: number
}

/** 成員擁有的職責；一個成員可以有多個，實際權限是聯集。 */
export interface ProjectMemberRolesTable {
	project_id: string
	account_id: string
	role_id: string
}

/**
 * 專案綁定的規格 repo（23 §2、§2 第 4 點的「存放位置」表格，P0-09）。一個專案最多一列，G0 設定遠端時建立；
 * 存在就算綁定（29 §7：封存中的專案仍然算綁定），專案刪除時跟著刪掉。
 */
export interface ProjectRepositoriesTable {
	project_id: string
	/** 使用者填的遠端 URL（去掉前後空白），也是交給 git 的 URL。不含機密：帶密碼的 URL 一律拒絕。 */
	remote_url: string
	/** 正規化後的遠端 URL（`src/platform/git/remote-url.ts`）。 */
	normalized_url: string
	/**
	 * 綁定（D136）：讀寫驗證通過時寫入 `normalized_url` 的 SHA-256（hex），唯一索引；還沒有證明有權限時是 null，
	 * 只填 URL 不佔住 repo（23 §2〔推得：D136〕）。
	 */
	bound_key: string | null
	/** Workspace 資料夾在 repo 裡的路徑（D70），`/` 分隔、不含結尾的 `/`，預設 `.specdesk`（D89）。 */
	workspace_path: string
	/** SSH 遠端信任的主機金鑰（known_hosts 格式，專案管理者在 G0 填入）；不是機密。 */
	known_hosts: string | null
	/** 驗證連線時從遠端的 HEAD 偵測到的預設分支（23 §2 第 4 點）。 */
	default_branch: string | null
	/** 預設分支的覆寫（23 §2 第 4 點、D166）；有的話以它為準。 */
	default_branch_override: string | null
	/**
	 * G0 的寫入測試決定的變更集備份方式（D87）：`ref`（`refs/specdesk/...`）或 `branch`（`specdesk/...` 分支）。
	 * clone 時定下，之後重新驗證不會改（23 §2〔推得：D87〕）。
	 */
	backup_ref_kind: string | null
	/**
	 * 最近一次用目前的遠端、認證和主機金鑰通過讀寫驗證的時間；任何一項改變時清掉。G0 的 clone 要求它不是 null。
	 */
	verified_at: number | null
	/**
	 * 連線設定的版本：遠端、Workspace 路徑、主機金鑰、預設分支的覆寫或認證有任何改變就加一。驗證開始時記下，寫入
	 * 驗證結果時比對，驗證進行中設定被改過就不算通過；定期 fetch 也用它判斷失敗是不是舊設定造成的。
	 */
	connection_version: number
	/** 定期 fetch 的間隔（秒）；null 時用預設的 5 分鐘（D204）。 */
	fetch_interval_seconds: number | null
	/** 變更集的遠端備份開關（D87、D117，P0-11）：0 關閉、1 開啟，null 是預設（開啟）。 */
	change_set_backups: number | null
	/**
	 * bot 的 commit 身分（23 §2 第 4 點、D27、D128）：merge 產生的 commit 的 author 和 committer。null 時用服務內部的身分
	 * （`SERVICE_COMMIT_IDENTITY`）。
	 */
	bot_name: string | null
	bot_email: string | null
	created_at: number
	updated_at: number
}

/**
 * 變更集（P0-11、23 §3；D21、D132、D182）。內容在 Git：變更集的 ref（`refs/specdesk/change-sets/<id>`）和 worktree
 * （`src/server/projects/change-sets.ts`）；這裡是營運用的狀態（D72）。
 */
export interface ChangeSetsTable {
	/** UUIDv7。從遠端備份還原時沿用備份 trailer 裡的 ID（D87、D184）。 */
	id: string
	project_id: string
	/** 開的時候必填，merge 前可以改（D128）；一行，最多 200 個字元。 */
	title: string
	/** 目標分支的短名稱（D21）；改目標時更新（D83）。 */
	target_branch: string
	/** 變更集目前的 base：目標分支上的 commit，同步（D133、D176）後換成新的 base。 */
	base_commit: string
	/**
	 * 這個寫入序號對應的 head（變更集的 ref 指向的 commit）。ref 是內容的權威來源；兩者不同時（例如 git 已經 commit、
	 * 資料庫還沒更新就崩潰）服務把它當成一次沒有記到的寫入，寫入序號加一。
	 */
	head_commit: string
	/** `open`、`merged`、`abandoned`（D132）。 */
	state: string
	/** 1：草稿（D132、D145）；標成「可以審查」之後是 0，之後的寫入不會回到草稿。從備份還原的一律是 1（D184）。 */
	draft: number
	/** 寫入序號（D182）：內容寫入和解衝突時加一，沒有衝突的同步不加。核准帶的序號不符就拒絕（P0-12）。 */
	write_sequence: number
	/** 改目標的次數（D182：改目標讓核准全部作廢，但不是內容寫入，不加寫入序號）。P0-12 的核准同時比對它。 */
	target_generation: number
	/** 同步過幾次；有衝突時保留同步前 head 的 ref 用它編號（`refs/specdesk/conflicts/<id>/<n>`）。 */
	sync_count: number
	/** 建立者的帳號 ID；從備份還原時是 trailer 裡的帳號 ID，可能對應不到這個平台的帳號（D184）。 */
	created_by: string | null
	/** 建立當時的顯示名稱（trailer 的 `Created-By`，D129）。 */
	created_by_name: string
	/** 透過哪個管道建立：`''`（Workbench 的 session）、`agent-token:<id>`、`personal-token:<id>`（D129）。 */
	created_via: string
	/** 最近一次推上去的備份內容（head 和 trailer）的雜湊；null 是遠端沒有備份（或已經刪掉）。 */
	backup_digest: string | null
	backed_up_at: number | null
	/**
	 * 這個服務最後推上去（或還原時採用）的備份 commit（23 §3 第 7 點「備份的來源」）：重建時遠端的備份不是它（也不是
	 * `backup_pending_commit`）就當成外來的備份，不默默採用。
	 */
	backup_commit: string | null
	/** 正要推的備份 commit（推之前記下）：推了但還沒記下就崩潰時，重建照樣認得它。 */
	backup_pending_commit: string | null
	/**
	 * `backup_commit`、`backup_pending_commit` 推出去時的寫入序號（D182）：重建時資料庫的寫入序號比採用的備份大，才是最後的
	 * 寫入沒推上去（D208）；只有沒有衝突的同步（寫入序號不變）時，head 不同也不算內容丟失。
	 */
	backup_sequence: number | null
	backup_pending_sequence: number | null
	/**
	 * 遠端的備份和本機分歧（不是這次要推的 commit 的祖先，或重建時是外來的備份）的時間：停止備份，Workbench 標出來，由
	 * 建立者或有 `changeset.merge` 的人決定用本機的內容重新備份（23 §3 第 7 點）。
	 */
	backup_diverged_at: number | null
	/** 分歧時遠端備份 ref 指向的 commit（重新備份時只覆蓋它，`--force-with-lease`）。 */
	backup_diverged_commit: string | null
	/**
	 * 進行中的寫入（JSON：寫入者的身分和這次新記下的作者分類）：寫入完成或放棄時清掉。崩潰後 worktree 留下沒有 commit 的
	 * 變更時，照它判斷是誰寫的、重新檢查權限（P0-11）；沒有它的變更不知道是誰寫的，丟掉不 commit。
	 */
	pending_writer: string | null
	ready_at: number | null
	/** 從遠端備份還原的時間（D87、D184）。 */
	restored_at: number | null
	/**
	 * 資料目錄遺失時沒有遠端備份、內容丟失的時間（D208）：變更集保持開啟，內容回到目標分支的版本。Workbench 和操作紀錄
	 * 據此標明內容丟失，由人決定重寫或放棄。之後不清掉（紀錄當時發生過）。
	 */
	content_lost_at: number | null
	/**
	 * clone 壞掉重新 clone 時，原本的 worktree 搬到這裡保留，不刪掉（專案資料目錄裡的相對路徑，例如
	 * `salvage/<id>-<時間>`；不對外顯示絕對路徑）。裡面的 Workspace 照它自己的 base 算出差異，replay 進重建的變更集（23 §6）。
	 */
	salvaged_path: string | null
	/**
	 * merge 正要推上去的 squash commit（P0-13，23 §5 第 5 點）：push 之前記下，merge 完成或確定沒有推上去時清掉。崩潰或 push 的
	 * 結果不明時，以遠端 Git 為準：目標分支有這個 commit 就標成已 merge，確定沒有就清掉。還沒清掉的期間不接受寫入（D182）。
	 */
	merge_pending_commit: string | null
	/** `merge_pending_commit` 推往的目標分支。 */
	merge_pending_target: string | null
	/**
	 * `merge_pending_commit` 的 parent（push 的租約只在目標分支還是它時更新）。本機找不到記下的 commit（例如重新 clone 之後）時，
	 * 照它判斷目標分支是不是還在 base（23 §5 第 5 點〔推得：D183〕）。
	 */
	merge_pending_base: string | null
	/** 記下 `merge_pending_commit` 時的寫入序號。 */
	merge_pending_sequence: number | null
	merge_pending_at: number | null
	/** merge 進目標分支的 squash commit（D86）。 */
	merged_commit: string | null
	/**
	 * 目標分支上自稱是這個變更集的 merge（trailer 對得上）、卻不是服務推的那個 commit（P0-13）：不採用，記下來讓 Workbench 標出，
	 * 由人判斷（偽造的 trailer、或資料庫來自比較舊的備份）。
	 */
	merge_claim_commit: string | null
	/**
	 * 人看過、確認不是這個變更集 merge 而解除的自稱 merge（D218，JSON 陣列的 commit）：之後的 fetch 再看到同一個 commit 不再擋住
	 * merge；新的自稱 merge 照樣擋住。
	 */
	merge_claims_dismissed: string | null
	/**
	 * 「算完後 merge」（D506，JSON：{@link import('../change-sets/store').MergeWait}）：誰按的、按的時候的寫入序號和目標世代，由伺服器等主張算完再 merge。停下來時留著原因給
	 * Workbench 顯示；取消、merge 或重新按時清掉或換掉。寫入序號或目標世代和現在不同，就是等的時候內容換了，不再 merge。
	 */
	merge_wait: string | null
	/**
	 * `change-set`（一般的變更集），或 `merge-change-set`（分支合併的合併變更集，23 §5.1、D83、D180）。合併變更集 merge 時產生
	 * 兩個 parent 的 merge commit（第二個是 `source_commit`），不 squash。
	 */
	kind: string
	/** 合併變更集的來源分支和建立時固定的來源 commit（23 §5.1〔推得：D182〕）；一般的變更集是 null。 */
	source_branch: string | null
	source_commit: string | null
	/**
	 * 資料目錄遺失時沒有任何可以採用的備份（也沒有保留下來的 worktree），內容整個回到目標分支的版本的時間（D208）。`content_lost_at`
	 * 另外也涵蓋只少了最後幾次寫入（備份比較舊）和衝突的我方版本找不到。合併變更集只有這種情況不能 merge（23 §5.1〔推得：D208〕）。
	 */
	content_reset_at: number | null
	closed_at: number | null
	/** 放棄或 merge 的人：帳號 ID，或 `system`。 */
	closed_by: string | null
	/**
	 * 關閉時改到的分類（P1-10，D167）：JSON `{ categories: [分類 ID], assets: boolean }`，和開啟中用的 `changedCategories` 同一個判斷（合併變更集
	 * 照它的核准範圍）。關閉之後 base 到 head 的 commit 可能不在，錨定在這個變更集上的留言串照它判斷誰能定案；算不出來或關閉早於這個欄位時是 null。
	 */
	closed_categories: string | null
	created_at: number
	updated_at: number
}

/**
 * 寫入過變更集的人（22 §4.1 的 `Author`、D23、D178：依分類判斷作者；D85：token 寫的算擁有者寫的）。同一個人透過
 * 同一種管道、在同一個分類只有一列。從備份還原的寫入者沒有分類的資訊，`category` 是 `*`（P0-12 的說明）。
 */
export interface ChangeSetAuthorsTable {
	change_set_id: string
	account_id: string
	/** `''`、`agent-token:<id>` 或 `personal-token:<id>`（D129）。 */
	via: string
	/** 分類 ID（D130），或 `*`（還原時不知道）。 */
	category: string
	/** 第一次寫入時的顯示名稱；還原時是 trailer 裡的名稱（D184：對應不到帳號時用它顯示）。 */
	display_name: string
	first_written_at: number
}

/**
 * 同步時以資源為單位的衝突（D133、D176）。雙方的版本都在 Git ref 裡：`ours_ref` 是同步前的變更集 head
 * （`refs/specdesk/conflicts/<id>/<n>`），對方的版本是變更集目前的 base（`refs/specdesk/bases/<id>`）。重新撰寫
 * 那個資源（一次寫入，D133）就解決，這一列刪掉。
 */
export interface ChangeSetConflictsTable {
	change_set_id: string
	/** Workspace 裡的相對路徑（`/` 分隔）。 */
	path: string
	/** 儲存引擎的資源種類和 key（`classifyResourcePath`）；不屬於任何資源的檔案是 `file` 和路徑。 */
	resource_kind: string
	resource_key: string
	ours_ref: string
	ours_commit: string
	/** 偵測到衝突時的 base（之後再同步時跟著更新成新的 base）。 */
	theirs_commit: string
	detected_at: number
}

/**
 * 進行中的核准（P0-12、22 §2.1；D124、D177、D182）。一位成員在一個變更集最多一份，再核准一次就取代原本的。核准帶審查人
 * 看到的寫入序號和目標世代（23 §3 第 8 點）；變更集之後又被寫入、解衝突、改目標或重建時，在同一個交易裡刪掉，記一筆
 * `change_set.approvals_invalidated`（`src/platform/change-sets/approvals.ts` 的 `invalidateApprovals`）。merge 時所有核准人
 * 寫進 trailer（22 §4.1），之後這些列跟著變更集關閉刪掉。帳號不設外鍵，比照寫入者。
 */
export interface ChangeSetApprovalsTable {
	/** UUIDv7。 */
	id: string
	change_set_id: string
	project_id: string
	/** 核准的人（透過 token 的核准算擁有者本人，D85）。`(change_set_id, account_id)` 不重複。 */
	account_id: string
	/** `''`（Workbench 登入）或 `personal-token:<id>`（D129；Agent token 不能核准，22 §1.2）。 */
	via: string
	/** 核准當時的顯示名稱（trailer 的身分，D129）。 */
	display_name: string
	/** 核准時審查人看到的寫入序號和目標世代（D182）；和變更集目前的不同就不算。 */
	write_sequence: number
	target_generation: number
	created_at: number
}

/**
 * 核准時勾選的職責（D177），一個職責一列。`role_name` 是核准當時的名稱（22 §4.1：trailer 的 `as` 記下當時的名稱）。
 * 職責不設外鍵：職責被刪掉時這一列只是對不到任何職責，merge 時重新計算就不算進去（D177）。
 */
export interface ChangeSetApprovalRolesTable {
	approval_id: string
	role_id: string
	role_name: string
}

/**
 * 專案的 Git 認證（23 §7、D27、D119、D120、D171），一個專案最多一列。
 *
 * - `kind`：`ssh_generated`（服務產生的 ed25519 金鑰）、`ssh_imported`（匯入的私鑰）、`https_token`，或
 *   `none`（本機的 repo 不需要認證，D26）。
 * - `sealed_secret`：私鑰或 token，用 `SPECDESK_SECRET_KEY` 導出的子金鑰以 AES-256-GCM 加密（`secret-key.ts`），
 *   context 綁定專案 ID 和認證種類，所以搬到別的列或改種類都解不開。`none` 時為 null。
 * - `public_key`、`fingerprint`：SSH 的公鑰和指紋，可以顯示；token 的指紋是以 `SPECDESK_SECRET_KEY` 導出的子金鑰做的 HMAC，只用來辨認。
 * - `username`：HTTPS token 搭配的使用者名稱。`expires_at`：token 的到期日，由人填入（23 §7）。
 */
export interface ProjectGitCredentialsTable {
	project_id: string
	kind: string
	sealed_secret: string | null
	public_key: string | null
	fingerprint: string | null
	username: string | null
	expires_at: number | null
	created_at: number
	updated_at: number
}
