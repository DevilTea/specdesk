// reviewer D 的規格收進固定檢查：預期寫在 want 的開頭；工具照規則應該回別的時，列在 rule（附原因）
export { n,f,op,int,en,dur,bool,eq,not,all,any,T,Int,Nat,Inst,Dur,list,enumT,Bool,noun,rule,operation,A,ok,bad,happens,st,eff,cond,must,claim } from '../b.mjs'
import { rules } from './want.mjs'
const { load, check, word, whole } = await import(process.env.MODEL?'../'+process.env.MODEL:'../model.mjs')
export const lc=(key,initial,states)=>({kind:'lifecycle',data:{key,initial,states}})
export const env=(key,changes=[],x={})=>({key,kind:'failure',source:'environment',changes,...x})
export const txt=v=>({literal:{type:'text',value:v}}),absent={absent:true},is=(a)=>({op:'isPresent',args:[a]})
export const ex=(list,as,holds)=>({op:'exists',list,as,...(holds?{holds}:{})})
const t={ok:0,bad:0};export function ask(title,want,batch,{sizes=[1],claimKey='c',maxStates=+(process.env.MAX??40000),...o}={}){for(const size of sizes){let r;const key=`${process.argv[1].split('/').at(-1).replace('.mjs','')}:${title}`,ru=Object.entries(rules).find(([k])=>key.startsWith(k)&&(!k.includes('@')||k.endsWith('@'+size))||key+'@'+size===k)?.[1],need=ru?ru[0]:/^(成立|不成立|沒有查完)/.exec(want)?.[1];try{r=check(load(batch),claimKey,{size,maxStates,maxMs:40000})}catch(e){r={verdict:'丟出 '+e.stack.split('\n').slice(0,3).join('|'),limits:[]}}const good=r.verdict===need&&(!ru?.[2]||ru[2](r));good?t.ok++:t.bad++
 const W=x=>x.steps.map(word).join(' → ')+(x.loop?' ｜'+(x.loop.map(word).join(' → ')||'停在這裡'):'');console.log(`${good?'ok  ':'FAIL'} [${size}] ${key} → ${r.verdict}${r.why?'（'+r.why+'）':''}${good?'':'　應該是 '+need+'（'+want.slice(0,60)+'）'}｜${(r.limits??[]).join('；')||'沒有限定'}｜${r.states} 個 ${r.ms}ms${ru?'　※'+ru[1]:''}`);if(process.env.CEX){if(r.cex)console.log('      反例',W(whole(r.cex)));if(r.maybe)console.log('      可能的走法',W(whole(r.maybe)));if(r.broken)console.log('      不合型別',W(whole(r.broken)))}}}
process.on('exit',()=>console.log(`${process.argv[1].split('/').at(-1)}：${t.ok} 個符合，${t.bad} 個不符`))
