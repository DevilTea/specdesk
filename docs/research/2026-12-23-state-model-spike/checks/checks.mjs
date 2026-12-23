for(const t of['t1','t2x','t3','t4','t5b','t6','t7'])await import(`./${t}.mjs`)
import { tally } from './r.mjs'; console.log(`檢查：${tally.ok} 個符合，${tally.bad} 個不符`)
