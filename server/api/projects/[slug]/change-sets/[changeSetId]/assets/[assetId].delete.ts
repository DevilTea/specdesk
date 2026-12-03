import { defineEventHandler } from 'h3'

import { deleteAssetForHttp } from '../../../../../../../src/server/assets-http'

export default defineEventHandler(event => deleteAssetForHttp(event))
