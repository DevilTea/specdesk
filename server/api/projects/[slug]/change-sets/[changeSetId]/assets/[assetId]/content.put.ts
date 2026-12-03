import { defineEventHandler } from 'h3'

import { replaceAssetForHttp } from '../../../../../../../../src/server/assets-http'

export default defineEventHandler(event => replaceAssetForHttp(event))
