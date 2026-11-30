import { defineEventHandler } from 'h3'

import { getWorkspaceSettingsForHttp } from '../../../../src/server/workspace-settings-http'

export default defineEventHandler(event => getWorkspaceSettingsForHttp(event))
