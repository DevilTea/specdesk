import { defineEventHandler } from 'h3'

import { getChangeSetWorkspaceSettingsForHttp } from '../../../../../../src/server/workspace-settings-http'

export default defineEventHandler(event => getChangeSetWorkspaceSettingsForHttp(event))
