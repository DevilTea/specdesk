/**
 * 支援 `_FILE` 的機密變數（P0-03）。CLI 在打包、啟動任何子程序之前就要用到這份清單，
 * 所以放在不必打包的純 JavaScript 檔；內容必須和 `src/platform/config.ts` 的 `SECRET_VARIABLES`
 * 相同（`tests/platform-config.test.ts` 會比對）。
 */
export const SECRET_VARIABLES = Object.freeze(['SPECDESK_SECRET_KEY', 'SPECDESK_SECRET_KEY_PREVIOUS', 'SPECDESK_DATABASE_URL'])
