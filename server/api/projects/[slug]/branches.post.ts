import { defineEventHandler } from 'h3'

import { createBranchForHttp } from '../../../../src/server/branch-merges-http'

export default defineEventHandler(event => createBranchForHttp(event))
