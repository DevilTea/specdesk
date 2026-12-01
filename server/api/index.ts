import { defineEventHandler } from 'h3'
import { apiNotFound } from '../../src/server/api-not-found'

/** `/api` 和 `/api/` 本身沒有任何內容（`src/server/api-not-found.ts`）；`/api/**` 的 wildcard 比對不到它們。 */
export default defineEventHandler(event => apiNotFound(event))
