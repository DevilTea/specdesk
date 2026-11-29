import { defineEventHandler } from 'h3'

import { abandonChangeSetForHttp } from '../../../../../../src/server/change-sets-http'

export default defineEventHandler(event => abandonChangeSetForHttp(event))
