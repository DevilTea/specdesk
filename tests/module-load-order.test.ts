import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

/**
 * 互相引用的模組，載入時不能用到對方的常數：誰先載入看打包的順序，對方還沒有值時，伺服器一啟動就是 `Cannot access '…' before initialization`。單元測試照自己的順序載入，看不到。
 *
 * 看的是載入時就會執行的程式碼：模組最外層的運算式，和直接傳給函式的箭頭函式（例如 `map` 的）。函式裡面的不看，宣告的函式（`function`）載入前就有，也不看。看不到的：載入時呼叫一個函式，那個
 * 函式裡面才用到對方的常數。
 */

const SOURCE = fileURLToPath(new URL('../src', import.meta.url))

/** 本來就有的，現在打包的順序剛好沒事。只能變少：修好一個就拿掉一個。 */
const KNOWN: readonly string[] = [
	'platform/semantic/decision-table.ts: MAX_ENUM_VALUES (platform/semantic/noun-type.ts)',
	'platform/semantic/lifecycle-elements.ts: DERIVED_FROM_FIELD (platform/semantic/schema.ts)',
	'platform/semantic/schema.ts: DEFINED_BY_FIELD (platform/semantic/defined-by.ts)',
]

type Imported = Readonly<{ file: string; name: string }>
type Module = Readonly<{ source: ts.SourceFile; targets: ReadonlySet<string>; imports: ReadonlyMap<string, Imported>; reexports: ReadonlyMap<string, Imported>; functions: ReadonlySet<string> }>

function sourceFiles(directory: string): readonly string[] {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const path = join(directory, entry.name)
		return entry.isDirectory() ? sourceFiles(path) : /(?<!\.d)\.ts$/u.test(entry.name) ? [path] : []
	})
}

function resolved(from: string, specifier: string): string | undefined {
	const path = resolve(dirname(from), specifier)
	return [path, `${path}.ts`, join(path, 'index.ts')].find(file => existsSync(file) && statSync(file).isFile())
}

/** 一個檔案執行時真的會載入的引用；只引用型別的不算。 */
function moduleOf(file: string, text: string, find = resolved): Module {
	const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
	const targets = new Set<string>()
	const imports = new Map<string, Imported>()
	const reexports = new Map<string, Imported>()
	const functions = new Set<string>()
	for (const statement of source.statements) {
		if (ts.isFunctionDeclaration(statement) && statement.name) functions.add(statement.name.text)
		const clause = ts.isImportDeclaration(statement) ? statement.importClause : undefined
		const names = clause?.namedBindings && ts.isNamedImports(clause.namedBindings) ? clause.namedBindings.elements : ts.isExportDeclaration(statement) && statement.exportClause && ts.isNamedExports(statement.exportClause) ? statement.exportClause.elements : undefined
		if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue
		const specifier = statement.moduleSpecifier
		if (!specifier || !ts.isStringLiteral(specifier) || !specifier.text.startsWith('.')) continue
		if (clause?.isTypeOnly || (ts.isExportDeclaration(statement) && statement.isTypeOnly) || (names && names.length > 0 && names.every(item => item.isTypeOnly))) continue
		const target = find(file, specifier.text)
		if (target === undefined) continue
		targets.add(target)
		for (const item of names ?? []) if (!item.isTypeOnly) (clause ? imports : reexports).set(item.name.text, { file: target, name: (item.propertyName ?? item.name).text })
	}
	return { source, targets, imports, reexports, functions }
}

/** 每個檔案屬於哪一個互相引用的圈（Tarjan）；編號相同的互相到得了。 */
function cycles(modules: ReadonlyMap<string, Module>): ReadonlyMap<string, number> {
	const order = new Map<string, number>()
	const low = new Map<string, number>()
	const group = new Map<string, number>()
	const open: string[] = []
	const visit = (file: string) => {
		order.set(file, order.size)
		low.set(file, order.get(file)!)
		open.push(file)
		for (const target of modules.get(file)!.targets) {
			if (!modules.has(target) || group.has(target)) continue
			if (!order.has(target)) visit(target)
			low.set(file, Math.min(low.get(file)!, low.get(target)!))
		}
		if (low.get(file) !== order.get(file)) return
		for (const member of open.splice(open.indexOf(file))) group.set(member, order.get(file)!)
	}
	for (const file of modules.keys()) if (!order.has(file)) visit(file)
	return group
}

function loadTimeUses(modules: ReadonlyMap<string, Module>): readonly string[] {
	const group = cycles(modules)
	const origin = (imported: Imported): Imported => {
		const next = modules.get(imported.file)?.reexports.get(imported.name)
		return next ? origin(next) : imported
	}
	const found = new Set<string>()
	for (const [file, { source, imports }] of modules) {
		const visit = (node: ts.Node): void => {
			if (ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return
			if (ts.isFunctionLike(node) && !((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && ts.isCallExpression(node.parent))) return
			if (ts.isPropertyDeclaration(node) && !node.modifiers?.some(item => item.kind === ts.SyntaxKind.StaticKeyword)) return
			if (ts.isIdentifier(node) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) && !(ts.isPropertyAssignment(node.parent) && node.parent.name === node)) {
				const imported = imports.get(node.text)
				const from = imported && origin(imported)
				if (from && group.get(from.file) === group.get(file) && !modules.get(from.file)?.functions.has(from.name)) found.add(`${relative(SOURCE, file)}: ${node.text} (${relative(SOURCE, from.file)})`)
			}
			ts.forEachChild(node, visit)
		}
		source.statements.forEach(visit)
	}
	return [...found].sort()
}

/** 用寫在測試裡的檔案。 */
function usesIn(files: Readonly<Record<string, string>>): readonly string[] {
	const at = (name: string) => join(SOURCE, name)
	return loadTimeUses(new Map(Object.entries(files).map(([name, text]) => [at(name), moduleOf(at(name), text, (_, specifier) => at(`${specifier.slice(2)}.ts`))])))
}

describe('互相引用的模組', () => {
	it('載入時不用對方的常數', () => {
		const modules = new Map(sourceFiles(SOURCE).map(file => [file, moduleOf(file, readFileSync(file, 'utf8'))]))
		expect(modules.size).toBeGreaterThan(100)
		expect(loadTimeUses(modules)).toEqual(KNOWN)
	})

	it('認得出載入時就用到的', () => {
		const other = 'import { twice } from \'./a\'\nexport const LIMIT = 2\nexport function limit() { return twice(LIMIT) }'
		const uses = (body: string, imported = 'LIMIT') => usesIn({ 'a.ts': `import { ${imported} } from './b'\nexport function twice(value: number) { return value * 2 }\n${body}`, 'b.ts': other })
		expect(uses('const MORE = LIMIT * 4')).toEqual(['a.ts: LIMIT (b.ts)'])
		expect(uses('const LIST = [1].map(item => item * LIMIT)')).toEqual(['a.ts: LIMIT (b.ts)'])
		expect(uses('const more = () => LIMIT * 4')).toEqual([])
		expect(uses('export const run = limit', 'limit')).toEqual([])
		expect(uses('type More = typeof LIMIT')).toEqual([])
		// 經過另一個檔案轉出來的，和沒有互相引用的。
		expect(usesIn({ 'a.ts': 'import { LIMIT } from \'./c\'\nexport const MORE = LIMIT', 'b.ts': 'import { MORE } from \'./a\'\nexport const LIMIT = 1\nexport const f = () => MORE', 'c.ts': 'export { LIMIT } from \'./b\'' })).toEqual(['a.ts: LIMIT (b.ts)'])
		expect(usesIn({ 'a.ts': 'import { LIMIT } from \'./b\'\nexport const MORE = LIMIT', 'b.ts': 'export const LIMIT = 1' })).toEqual([])
	})
})
