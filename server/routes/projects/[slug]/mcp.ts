import { defineEventHandler } from 'h3'

import { handleProjectMcp } from '../../../../src/server/mcp-http'

/** 專案的 MCP 端點（P0-17；29 §1、§3）。驗證在存取守衛，處理在 `src/server/mcp-http.ts`。 */
export default defineEventHandler(event => handleProjectMcp(event))
