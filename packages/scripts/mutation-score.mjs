// Stryker 的 thresholds.break 把 timeout 算成偵測到。這個檢查讀 JSON 報告，另外算不算 timeout 的分數
// （killed ÷ (killed + timeout + survived + no coverage)，errors 不算），低於門檻時以非 0 結束（D315、D325）。
// 用法：node scripts/mutation-score.mjs <mutation.json> [門檻，預設 90]
import { readFileSync } from 'node:fs'
import process from 'node:process'

const [report, threshold = '90'] = process.argv.slice(2)
if (!report) {
	process.stderr.write('Usage: mutation-score.mjs <mutation.json> [threshold]\n')
	process.exit(2)
}
const counts = { Killed: 0, Timeout: 0, Survived: 0, NoCoverage: 0 }
for (const file of Object.values(JSON.parse(readFileSync(report, 'utf8')).files)) {
	for (const mutant of file.mutants) {
		if (Object.hasOwn(counts, mutant.status))
			counts[mutant.status]++
	}
}
const valid = counts.Killed + counts.Timeout + counts.Survived + counts.NoCoverage
const excluding = valid ? counts.Killed / valid * 100 : 0
const including = valid ? (counts.Killed + counts.Timeout) / valid * 100 : 0
process.stdout.write(`killed ${counts.Killed}, timeout ${counts.Timeout}, survived ${counts.Survived}, no coverage ${counts.NoCoverage}\n`)
process.stdout.write(`score excluding timeouts ${excluding.toFixed(2)}%, including timeouts ${including.toFixed(2)}%\n`)
if (excluding < Number(threshold)) {
	process.stderr.write(`The score excluding timeouts is below ${threshold}%\n`)
	process.exit(1)
}
