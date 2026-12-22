import type { ExpressionPatternPart } from 'bedrock/expression'

/** 介面語言的文案（`useI18n` 的 `t`）。 */
type Copy = (key: string, params?: Record<string, unknown>) => string

type Characters = Extract<ExpressionPatternPart, { kind: 'characters' }>['characters'][number]

const same = (item: Characters | undefined, from: string, to: string): boolean => item !== undefined && 'from' in item && item.from === from && item.to === to

/**
 * 直接寫在引號裡看不出來的字元：空白類（半形空白除外）、控制字元、不顯示的字元，以及引號自己（寫在引號裡會看錯在哪裡結束）。
 */
const HIDDEN = /[\p{Z}\p{C}\p{Default_Ignorable_Code_Point}「」“”]/u
const isHidden = (char: string): boolean => char !== ' ' && HIDDEN.test(char)
const codeOf = (char: string): string => `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`

/** 一個字元的稱呼：看得見的加引號，看不見的寫名稱或碼位。 */
function characterName(char: string, t: Copy): string {
	if (char === ' ') return t('spec.pattern.characters.blank')
	if (char === '\t') return t('spec.pattern.characters.tab')
	return isHidden(char) || /^\p{M}$/u.test(char) ? t('spec.pattern.characters.code', { code: codeOf(char) }) : t('spec.pattern.characters.text', { text: char })
}

/** 例子裡看不見的字元換成碼位，照原樣顯示的話分不出有沒有。 */
export function visibleText(value: string): string {
	return [...value].map(char => isHidden(char) && !'「」“”'.includes(char) ? `⟨${codeOf(char)}⟩` : char).join('')
}

/** 幾種字元：常見的寫成名稱（a–z 是小寫英文字母，a–z 加 A–Z 是英文字母），其他寫出範圍或字元。`simple` 是接在別的詞裡也不會看錯到哪裡為止。 */
function charactersText(items: readonly Characters[], t: Copy): Readonly<{ text: string; simple: boolean }> {
	const lower = items.some(item => same(item, 'a', 'z'))
	const upper = items.some(item => same(item, 'A', 'Z'))
	const name = (key: string, simple = true) => ({ text: t(`spec.pattern.characters.${key}`), simple })
	const names = [
		...(lower && upper ? [name('letter')] : lower ? [name('lower')] : upper ? [name('upper')] : []),
		...items.filter(item => !same(item, 'a', 'z') && !same(item, 'A', 'Z')).map((item) => {
			if ('text' in item) return { text: characterName(item.text, t), simple: true }
			if ('from' in item) return same(item, '0', '9') ? name('digit') : { text: t('spec.pattern.characters.range', { from: characterName(item.from, t), to: characterName(item.to, t) }), simple: true }
			// 本身就是「幾種字元」或「什麼以外的字元」。
			return name(item.class, item.class === 'digit' || item.class === 'space')
		}),
	]
	if (names.length === 1) return names[0]!
	// 清單裡的每一項要看得出到哪裡為止：`[a-z\D]` 是「小寫英文字母或（數字以外的字元）」，和 `[^a-z0-9]` 的「（小寫英文字母或數字）以外的字元」不同。
	const listed = names.map(item => item.simple ? item.text : t('spec.pattern.nested', { part: item.text }))
	return { text: t('spec.pattern.characters.or', { items: listed.slice(0, -1).join(t('common.listSeparator')), last: listed.at(-1)! }), simple: false }
}

/** 重複的次數寫成哪一種句子。 */
function repeatKind(min: number, max: number | undefined): 'any' | 'atLeast' | 'optional' | 'exactly' | 'range' {
	if (max === undefined) return min === 0 ? 'any' : 'atLeast'
	if (min === 0 && max === 1) return 'optional'
	return min === max ? 'exactly' : 'range'
}

/**
 * 樣式的結構寫成一句話（D497：給不會寫程式的人看，和工具產生的例子一起顯示）：`[a-z][A-Za-z0-9]*` 是「1 個小寫英文字母，接著任意個英文字母或數字（可以沒有）」。
 * 意思不同的樣式寫出來的句子也不同：會看錯到哪裡為止的括起來，空的一支和看不見的字元都寫出來。
 */
export function patternText(part: ExpressionPatternPart, t: Copy): string {
	return sentence(part, t).text
}

/** `kind` 是句子最外層的結構：接在別的部分裡時，`then`、`or`、`repeat` 要不要括起來由外面決定。 */
type Sentence = Readonly<{ text: string; kind: 'single' | 'then' | 'or' | 'repeat' }>

function joined(items: readonly Sentence[], kind: 'then' | 'or', t: Copy): Sentence {
	if (items.length === 1) return items[0]!
	return { text: items.map(item => kind === 'then' && item.kind === 'or' ? t('spec.pattern.nested', { part: item.text }) : item.text).join(t(`spec.pattern.${kind}`)), kind }
}

function sentence(part: ExpressionPatternPart, t: Copy): Sentence {
	const characters = (item: Extract<ExpressionPatternPart, { kind: 'characters' }>): string => {
		const { text, simple } = charactersText(item.characters, t)
		return item.not ? t('spec.pattern.characters.not', { characters: simple ? text : t('spec.pattern.nested', { part: text }) }) : text
	}
	switch (part.kind) {
		case 'text': {
			// 一段文字裡看不見的字元分開寫：看得見的加引號，看不見的寫名稱。
			const pieces: Sentence[] = []
			let run = ''
			const flush = () => {
				if (run !== '') pieces.push({ text: t('spec.pattern.text', { text: run }), kind: 'single' })
				run = ''
			}
			for (const char of part.text) {
				if (!isHidden(char)) {
					run += char
					continue
				}
				flush()
				pieces.push({ text: t('spec.pattern.one', { characters: characterName(char, t) }), kind: 'single' })
			}
			flush()
			return joined(pieces, 'then', t)
		}
		case 'characters': return { text: t('spec.pattern.one', { characters: characters(part) }), kind: 'single' }
		case 'repeat': {
			const params = { min: part.min, max: part.max ?? 0 }
			const kind = repeatKind(part.min, part.max)
			if (part.part.kind === 'characters') return { text: t(`spec.pattern.count.${kind}`, { ...params, characters: characters(part.part) }), kind: 'repeat' }
			const inner = sentence(part.part, t)
			return { text: t(`spec.pattern.repeat.${kind}`, { ...params, part: inner.kind === 'single' ? inner.text : t('spec.pattern.nested', { part: inner.text }) }), kind: 'repeat' }
		}
		case 'sequence': return part.parts.length === 0 ? { text: t('spec.pattern.empty'), kind: 'single' } : joined(part.parts.map(item => sentence(item, t)), 'then', t)
		case 'choice': return joined(part.options.map(item => sentence(item, t)), 'or', t)
		case 'group': return sentence(part.part, t)
	}
}
