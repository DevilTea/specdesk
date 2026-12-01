import { describe, expect, it } from 'vitest'

import { PERMISSION_KEYS } from '../src/domain/access-presets/keys'
import { builtInAccessPresetsFile, validateAccessPresetsFile, type AccessPreset } from '../src/domain/access-presets/schema'

/**
 * The Access presets file (issue #142, unit P6): Feature 01a11c09-984a-7835-95ef-67164dd91746, Clauses 01a11c09-a855-…,
 * 01a11c09-a8c3-… and 01a11c09-a930-….
 *
 * P0-18：`/api/access-presets`、名冊和 Workbench 的 Access presets 頁跟著拿掉了，職責存在平台資料庫（D122）。Workspace 裡的
 * 檔案還在（儲存引擎和 merge 的結果驗證仍然讀它），移除它是另外排定的工作項目，所以這裡只留檔案格式的檢查。
 */

const builtIns = (): AccessPreset[] => builtInAccessPresetsFile().presets

describe('the Access presets file (Clauses 01a11c09-a855, 01a11c09-a8c3 and 01a11c09-a930)', () => {
	it('holds the four built-in presets, in order, with keys in catalog order, and validates', () => {
		const file = builtInAccessPresetsFile()
		expect(file.presets.map(preset => [preset.id, preset.name])).toEqual([['viewer', 'Viewer'], ['reviewer', 'Reviewer'], ['editor', 'Editor'], ['owner', 'Owner']])
		for (const preset of file.presets) expect(preset.keys).toEqual(PERMISSION_KEYS.filter(key => preset.keys.includes(key)))
		expect(file.presets.at(-1)!.keys).toEqual([...PERMISSION_KEYS])
		expect(validateAccessPresetsFile(file)).toMatchObject({ ok: true, diagnostics: [] })
		expect(validateAccessPresetsFile({ presets: [] }).ok).toBe(true)
	})

	it('reports a file broken on disk with the codes of Clause 01a11c09-a57d (Rule 01a11c09-cb08)', () => {
		const codes = (presets: unknown[]) => validateAccessPresetsFile({ presets }).diagnostics.map(item => item.code)
		const viewer = builtIns()[0]!
		expect(codes([viewer, { ...viewer, id: 'readers', name: 'Readers' }])).toEqual(['access.preset_duplicate'])
		const duplicate = validateAccessPresetsFile({ presets: [viewer, { ...viewer, id: 'readers', name: 'Readers' }] }).diagnostics[0]!
		expect(duplicate).toMatchObject({ path: '/presets/1/keys' })
		expect(duplicate.message).toContain('"Viewer" (viewer)')
		expect(duplicate.message).toContain('"Readers" (readers)')
		expect(codes([viewer, { id: 'other', name: 'VIEWER', keys: ['workspace.read'] }])).toEqual(['access.preset_name_taken'])
		expect(codes([{ id: 'resolver', name: 'Resolver', keys: ['workspace.read', 'reviews.resolve'] }])).toEqual(['access.key_requires'])
		expect(codes([{ id: 'future', name: 'Future', keys: ['workspace.read', 'future.capability'] }])).toEqual(['access.unknown_key'])
	})

	it('refuses a name that is empty, longer than 40 characters or Custom, a bad id, and keys out of catalog order, with the codes of Clause 01a12f9d-eb8d', () => {
		const codes = (preset: unknown) => validateAccessPresetsFile({ presets: [preset] }).diagnostics.map(item => item.code)
		expect(codes({ id: 'a', name: '', keys: ['workspace.read'] })).toEqual(['access.preset_name_invalid'])
		expect(codes({ id: 'a', name: 'x'.repeat(41), keys: ['workspace.read'] })).toEqual(['access.preset_name_invalid'])
		expect(codes({ id: 'a', name: 'x'.repeat(40), keys: ['workspace.read'] })).toEqual([])
		expect(codes({ id: 'a', name: 'custom', keys: ['workspace.read'] })).toEqual(['access.preset_name_invalid'])
		expect(codes({ id: 'Not A Slug', name: 'A', keys: ['workspace.read'] })).toEqual(['access.preset_id_invalid'])
		expect(codes({ id: 'a', name: 'A', keys: ['views.write', 'workspace.read'] })).toEqual(['access.preset_keys_unordered'])
		expect(codes({ id: 'a', name: 'A', keys: ['workspace.read', 'workspace.read'] })).toEqual(['identity.duplicate'])
		expect(validateAccessPresetsFile({ presets: [], extra: 1 }).diagnostics.map(item => item.code)).toEqual(['schema.unknown_field'])
	})

	it('compares names after NFC normalization and trimming, and refuses control and format characters, without folding confusables (Clause 01a11c09-a8c3, #140 owner ruling 4 of 2026-10-12)', () => {
		const codes = (presets: unknown[]) => validateAccessPresetsFile({ presets }).diagnostics.map(item => item.code)
		const [viewer, reviewer] = builtIns()
		// A Greek capital Omicron makes another name: confusables are not detected.
		expect(codes([{ ...viewer, name: 'Owner' }, { ...reviewer, name: 'Οwner' }])).toEqual([])
		// NFC and NFD spell one name, and so do names that differ only in surrounding spaces.
		expect(codes([{ ...viewer, name: 'Café' }, { ...reviewer, name: 'Café' }])).toEqual(['access.preset_name_taken'])
		expect(codes([{ ...viewer, name: 'Lead' }, { ...reviewer, name: '  lead ' }])).toEqual(['access.preset_name_taken'])
		// A zero-width space, a right-to-left override, a newline, a tab, and a name of a zero-width joiner alone.
		for (const name of ['Edi​tor', '‮Editor', 'Edi\ntor', 'Editor\t', '‍'])
			expect(codes([{ ...viewer, name }]), JSON.stringify(name)).toEqual(['access.preset_name_invalid'])
		expect(codes([{ ...viewer, name: ' custom ' }])).toEqual(['access.preset_name_invalid'])
		expect(codes([{ ...viewer, name: '   ' }])).toEqual(['access.preset_name_invalid'])
	})
})
