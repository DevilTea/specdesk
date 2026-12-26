// 放回錯誤的引擎和正確的引擎，結論在哪幾份不同（不問驗算）：看產生器有沒有產生得出用得到那條規則的規格。
// 用法：run.sh compare/diff.mjs 從 幾份 <放回錯誤的引擎>；MODEL 換掉正確的那一份
import { make } from './gen-subjects.mjs'; const good=await import(process.env.MODEL??'../engine/model.mjs')
const [from,count,file]=process.argv.slice(2),bug=file&&await import(file),kinds=['invariant','reachability','recoverability','eventually','absence'],T={},ex=[];let first
for(let s=+from;s<+from+ +count;s++){const kind=kinds[s%5],g=make(s,kind),o={size:1+s%2,maxStates:3000,maxMs:3000,maxMany:2,grow:1,stages:true,pm:false},run=async m=>{try{return(await m.check(m.load(g.batch),'c',o))}catch(e){return{verdict:'丟出 '+e.stack.split('\n').slice(0,2).join(' ').slice(0,160)}}},a=await run(good),b=bug?await run(bug):a,v=a.undeclared?'沒寫屬於誰':a.verdict,w=b.undeclared?'沒寫屬於誰':b.verdict;T[kind+' '+v+(v==='成立'?a.stage:'')]=(T[kind+' '+v+(v==='成立'?a.stage:'')]??0)+1;if(v!==w){first??=s-from+1;ex.push(`${s} ${kind} ${v}→${w}`)}}
console.log(bug?`${file}：不同 ${ex.length}／${count}，第一份是第 ${first??'—'} 份；${ex.slice(0,+(process.env.SHOW??6)).join('；')}`:JSON.stringify(Object.fromEntries(Object.entries(T).sort())))
