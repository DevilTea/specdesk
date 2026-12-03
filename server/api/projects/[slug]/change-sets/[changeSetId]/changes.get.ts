import { defineEventHandler } from 'h3'

import { getChangeSetChangesForHttp } from '../../../../../../src/server/semantic-http'

export default defineEventHandler(event => getChangeSetChangesForHttp(event))
