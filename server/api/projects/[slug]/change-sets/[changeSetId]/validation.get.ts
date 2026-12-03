import { defineEventHandler } from 'h3'

import { getChangeSetValidationForHttp } from '../../../../../../src/server/semantic-http'

export default defineEventHandler(event => getChangeSetValidationForHttp(event))
