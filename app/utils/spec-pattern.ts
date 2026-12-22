import type { ExpressionPatternPart } from 'bedrock/expression'

/** 介面語言的文案（`useI18n` 的 `t`）。 */
type Copy = (key: string, params?: Record<string, unknown>) => string

type Characters = Extract<ExpressionPatternPart, { kind: 'characters' }>['characters'][number]

const same = (item: Characters | undefined, from: string, to: string): boolean => item !== undefined && 'from' in item && item.from === from && item.to === to

/** 幾種字元：常見的寫成名稱（a–z 是小寫英文字母，a–z 加 A–Z 是英文字母），其他寫出範圍或字元。 */
function charactersText(items: readonly Characters[], t: Copy): string {
	const lower = items.some(item => same(item, 'a', 'z'))
	const upper = items.some(item => same(item, 'A', 'Z'))
	const names = [
		...(lower && upper ? [t('spec.pattern.characters.letter')] : lower ? [t('spec.pattern.characters.lower')] : upper ? [t('spec.pattern.characters.upper')] : []),
		...items.filter(item => !same(item, 'a', 'z') && !same(item, 'A', 'Z')).map((item) => {
			if ('text' in item) return item.text === ' ' ? t('spec.pattern.characters.blank') : t('spec.pattern.characters.text', { text: item.text })
			if ('from' in item) return same(item, '0', '9') ? t('spec.pattern.characters.digit') : t('spec.pattern.characters.range', { from: item.from, to: item.to })
			return t(`spec.pattern.characters.${item.class}`)
		}),
	]
	return names.length === 1 ? names[0]! : t('spec.pattern.characters.or', { items: names.slice(0, -1).join(t('common.listSeparator')), last: names.at(-1)! })
}

/** 重複的次數寫成哪一種句子。 */
function repeatKind(min: number, max: number | undefined): 'any' | 'atLeast' | 'optional' | 'exactly' | 'range' {
	if (max === undefined) return min === 0 ? 'any' : 'atLeast'
	if (min === 0 && max === 1) return 'optional'
	return min === max ? 'exactly' : 'range'
}

/**
 * 樣式的結構寫成一句話（D497：給不會寫程式的人看，和工具產生的例子一起顯示）：`[a-z][A-Za-z0-9]*` 是「1 個小寫英文字母，接著任意個英文字母或數字（可以沒有）」。
 */
export function patternText(part: ExpressionPatternPart, t: Copy): string {
	/** 夾在別的部分裡時：一整串、好幾種選擇要括起來，才看得出到哪裡為止。 */
	const inner = (item: ExpressionPatternPart): string => item.kind === 'sequence' || item.kind === 'choice' ? t('spec.pattern.nested', { part: patternText(item, t) }) : patternText(item, t)
	const characters = (item: Extract<ExpressionPatternPart, { kind: 'characters' }>): string => item.not ? t('spec.pattern.characters.not', { characters: charactersText(item.characters, t) }) : charactersText(item.characters, t)
	switch (part.kind) {
		case 'text': return t('spec.pattern.text', { text: part.text })
		case 'characters': return t('spec.pattern.one', { characters: characters(part) })
		case 'repeat': {
			const params = { min: part.min, max: part.max ?? 0 }
			const kind = repeatKind(part.min, part.max)
			return part.part.kind === 'characters' ? t(`spec.pattern.count.${kind}`, { ...params, characters: characters(part.part) }) : t(`spec.pattern.repeat.${kind}`, { ...params, part: inner(part.part) })
		}
		case 'sequence': return part.parts.map(item => item.kind === 'choice' ? inner(item) : patternText(item, t)).join(t('spec.pattern.then'))
		case 'choice': return part.options.map(item => patternText(item, t)).join(t('spec.pattern.or'))
		case 'group': return inner(part.part)
	}
}
