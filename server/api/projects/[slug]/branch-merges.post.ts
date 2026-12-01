import { defineEventHandler } from 'h3'

import { mergeBranchesForHttp } from '../../../../src/server/branch-merges-http'

export default defineEventHandler(event => mergeBranchesForHttp(event))
