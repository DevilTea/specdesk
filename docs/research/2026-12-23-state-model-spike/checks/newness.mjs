// 「是不是 PR 新造成的」的隨機檢查（§5.4）：同一份、只加無關的東西，都不能算新的；目標分支不同時，和驗算在目標分支的結論比
import { make } from '../compare/gen.mjs'; const { load, check, isNew } = await import(process.env.MODEL??'./model.mjs')
const kinds=['invariant','reachability','recoverability','eventually','absence'],[from,count]=process.argv.slice(2).map(Number),T={},bump=k=>T[k]=(T[k]??0)+1,o={size:1,maxStates:4000,maxMs:5000};let shown=0
const say=(k,s,q)=>{bump('✘ '+k);if(shown++<6)console.log('✘',k,'seed',s,JSON.stringify(q))}
for(let s=from;s<from+count;s++){const kind=kinds[s%5];if(kind==='reachability'||kind==='recoverability')continue;const g=make(s,kind);if(g.holes)continue;let r;try{r=check(load(g.batch),'c',o)}catch(e){say('丟出',s,e.message);continue}if(r.verdict!=='不成立')continue;const D=load(g.batch)
 const a=isNew(D,'c',r,o);a.fresh?say('同一份卻算新的',s,a):bump('同一份：'+a.how)
 const more=structuredClone(g.batch);more.push({kind:'noun',data:{key:'extra',type:{type:'enum',values:['P','Q']}}},{kind:'noun',data:{key:'mails2',type:{type:'integer',min:'0'},initial:'0'}},{kind:'operation',data:{key:'mail2',params:[],outcomes:[{key:'ok',kind:'success',changes:['mails2']}]}},{kind:'rule',data:{anchors:[{operationId:'mail2',kind:'mustRun'},{operationId:'mail2',kind:'effect',outcome:'ok'}],expression:{effects:[{outcome:'ok',set:{mails2:{op:'add',args:[{noun:'mails2'},{literal:{type:'integer',value:'1'}}]}}}]}}});for(const b of more)if(b.kind==='operation'&&b.data.key!=='mail2')b.data.params=[...b.data.params,'extra']
 const q=check(load(more),'c',o);if(q.verdict!=='不成立'){say('加了無關的東西，結論變了',s,q.verdict+(q.why??''));continue}const b=isNew(D,'c',q,o);b.fresh?say('只加無關的東西卻算新的',s,b):bump('加無關的東西：'+b.how)
 // 目標分支：每個操作都有保證，或拿掉一個條件的失敗
 const base=structuredClone(g.batch);for(const x of g.batch)if(x.kind==='operation')base.push({kind:'rule',data:{anchors:[{operationId:x.data.key,kind:'mustRun'}]}});const w=check(load(base),'c',o),z=isNew(load(base),'c',r,o),want=w.verdict==='成立';if(z.fresh!==want&&!(z.how.startsWith('重放得出')&&w.verdict==='沒有查完'))say('和目標分支的結論不合',s,{z,w:w.verdict});else bump('目標分支多了保證：'+(z.fresh?'新造成的':z.how))}
console.log(JSON.stringify(T))
