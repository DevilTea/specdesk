import { defineEventHandler } from 'h3'

import { renameAssetForHttp } from '../../../../../../../src/server/assets-http'

export default defineEventHandler(event => renameAssetForHttp(event))
