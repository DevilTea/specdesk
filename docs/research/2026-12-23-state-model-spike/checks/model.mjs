// 固定檢查是同步寫的：把 ../engine/model.mjs 去掉 async、不接產品求值器，寫到暫存檔再載入。
// SYS=1：沒寫 per 的都當成整個系統一份（這些檢查是 D503 之前寫的，當時的意思就是只有一份）；由操作建立的 Lifecycle 照舊是很多個。
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path'; import { pathToFileURL } from 'node:url'
const here=new URL('../engine/',import.meta.url);let s=readFileSync(new URL('model.mjs',here),'utf8');const keep=s.match(/await import\([^)]*\)/g)??[];keep.forEach((k,i)=>s=s.replace(k,`@@${i}@@`));s=s.replaceAll('await(','(').replaceAll('await ','').replaceAll('async ','').replaceAll('async(','(');keep.forEach((k,i)=>s=s.replace(`@@${i}@@`,k))
s=s.replace("import { buildPM, finishPM, stats } from './pm.mjs'; export { stats }","const buildPM=()=>{throw new Error('no pm')},finishPM=buildPM").replace('{many,pm=true,','{many,pm=false,').replace(/from '\.\/([\w-]+\.mjs)'/g,(_,f)=>`from '${new URL(f,here).href}'`).replaceAll("import('bedrock/lifecycle')",`import('${new URL('../../../../packages/bedrock/src/lifecycle/index.ts',here).href}')`)
s=s.replace('export function load(batch){','export function load(b0){const batch=process.env.SYS?sysAll(b0):b0;')+`
const sysAll=b=>{const L=structuredClone(b).flat(Infinity),ch=new Set(L.filter(x=>x.kind==='operation').flatMap(x=>x.data.outcomes.flatMap(q=>q.changes??[])));if(L.some(x=>x.data.per))return L;const made=new Set(L.filter(x=>x.kind==='operation').flatMap(x=>x.data.outcomes.map(q=>q.creates)));for(const x of L){if(x.kind==='lifecycle'&&!made.has(x.data.key))x.data.per='system';if(x.kind==='noun'&&ch.has(x.data.key))x.data.per='system'}return L}
`
const f=join(mkdtempSync(join(tmpdir(),'state-model-')),'model.mjs');writeFileSync(f,s);const M=await import(pathToFileURL(f).href)
export const {load,check,run,isNew,stepGrade,word,whole,relevant,eachOf,reads}=M
