import { defineEventHandler } from 'h3'
import { branchOverviewForHttp } from '../../../../src/server/branch-merges-http'

export default defineEventHandler(event => branchOverviewForHttp(event))
