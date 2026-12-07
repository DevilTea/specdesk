import { defineWithStrategy } from '../../src/core/model-definition'

export * from '../../src/core/index'

export const defineExplicit = (config: unknown) => defineWithStrategy(config, {}, 'explicit')
