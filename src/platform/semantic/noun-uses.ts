import { isUuidV7 } from '../../domain/uuid-v7'

import { FIXTURE_NOUN_FIELD, FIXTURE_RESOURCE_KIND } from '../fixtures/fixture'

import { anchorAssumeReferences } from './anchors'
import { decisionTableReferences } from './decision-table'
import { EXAMPLES_FIELD, examplesReferences } from './examples'
import { expressionReferences } from './expression-format'
import type { ExpressionWorld } from './expression-world'
import { nounFieldReferences, refReferences } from './noun-type'
import { OPERATION_CHANGES_RELATION, OPERATION_PARAMS_RELATION, OPERATION_RETURNS_RELATION, operationReferences } from './operation'

/**
 * 只當型別用的名詞（11 §7.4〔共識：D520〕）：別的名詞的欄位、公式或決策表的輸出沿用它的型別，規格裡卻沒有任何地方用到它的值。這種名詞不當成存著的資料，不問它的 ref 指不指得到，改問沿用它的
 * 名詞。用到值的地方：
 *
 * - 操作的 `params`、`changes`、`returns`。
 * - Rule 的公式、Predicate、性質、`effect`、錨點的 `assume` 和決策表的欄。沿定義讀到的也在裡面：定義本身就寫在某一條 Rule 裡。
 * - 例子表的欄（包括 after 欄），和以它為型別的範例資料。
 * - 別的名詞有 ref 指到它：ref 指到的是它的一筆資料，不是沿用型別。指到自己的不算；沿用它的名詞、公式和決策表的輸出裡同一個 ref 指到的還是它，所以算。
 *
 * 沒有當型別用、也沒有地方用到值的名詞照舊當成存著的資料。實際上已刪除的資源都不算。
 */
export function typeOnlyNouns(world: ExpressionWorld): ReadonlySet<string> {
	let found = cache.get(world)
	if (!found) cache.set(world, found = computeTypeOnly(world))
	return found
}

const cache = new WeakMap<ExpressionWorld, ReadonlySet<string>>()
const OPERATION_NOUNS: ReadonlySet<string> = new Set([OPERATION_PARAMS_RELATION, OPERATION_CHANGES_RELATION, OPERATION_RETURNS_RELATION])

function computeTypeOnly(world: ExpressionWorld): ReadonlySet<string> {
	const typed = new Set<string>()
	const used = new Set<string>()
	for (const noun of world.nouns()) {
		if (noun.deleted) continue
		for (const { target } of nounFieldReferences(noun.data.type)) if (target !== noun.id) typed.add(target)
		// 看換成實際型別之後的：沿用來的 ref 指到的是原本那份清單的一筆。
		for (const { target } of refReferences(noun.type ?? noun.data.type)) if (target !== noun.id) used.add(target)
	}
	for (const rule of world.rules()) {
		if (world.ruleDeleted(rule.id)) continue
		for (const { kind, target } of [...expressionReferences(rule.data.expression), ...anchorAssumeReferences(rule.data.anchors), ...decisionTableReferences(rule.data.decisionTable)]) {
			if (kind === 'typeNoun') {
				typed.add(target)
				// 公式和決策表的輸出的 ref 只能沿用來。
				for (const reference of refReferences(world.noun(target)?.type)) used.add(reference.target)
			}
			else if (kind === 'noun' || kind === 'list') used.add(target)
		}
	}
	for (const operation of world.operations()) if (!operation.deleted) for (const { relation, target } of operationReferences(operation.data)) if (OPERATION_NOUNS.has(relation)) used.add(target)
	for (const resource of world.resources) {
		if (resource.deleted) continue
		if (resource.kind === 'scenario') for (const { kind, target } of examplesReferences(resource.data[EXAMPLES_FIELD])) if (kind === 'noun' || kind === 'after') used.add(target)
		const noun = resource.kind === FIXTURE_RESOURCE_KIND ? resource.data[FIXTURE_NOUN_FIELD] : undefined
		if (isUuidV7(noun)) used.add(noun)
	}
	return new Set([...typed].filter(noun => !used.has(noun)))
}
