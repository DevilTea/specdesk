import { defineEventHandler } from 'h3'
import { apiNotFound } from '../../src/server/api-not-found'

/** `/api/*` 裡沒有對應路由的路徑或方法（`src/server/api-not-found.ts`）。不具名的 wildcard 才會對每個方法生效。 */
export default defineEventHandler(event => apiNotFound(event))
