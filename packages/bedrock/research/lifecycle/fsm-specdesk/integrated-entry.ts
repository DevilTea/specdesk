import { defineWithStrategy } from '../../../src/lifecycle/model-definition'

export * from '../../../src/lifecycle/index'

export const defineExplicit = (config: unknown) => defineWithStrategy(config, {}, 'explicit')
