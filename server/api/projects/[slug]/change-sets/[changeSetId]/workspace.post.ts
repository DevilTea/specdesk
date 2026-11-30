import { defineEventHandler } from 'h3'

import { configureWorkspaceSettingsForHttp } from '../../../../../../src/server/workspace-settings-http'

export default defineEventHandler(event => configureWorkspaceSettingsForHttp(event))
