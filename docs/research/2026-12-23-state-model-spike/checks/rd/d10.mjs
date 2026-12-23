// §5.5 逐一檢查：照字面「每一個會改到它讀的資料的操作」列出來的有哪些
import {n,f,op,int,not,any,T,list,noun,operation,ok,bad,eff,cond,claim,ask,lc,st,happens} from './h.mjs'
const doc=[lc('doc','review',{review:{on:{publish:'published'}},published:{type:'final'}}),noun('approvals',list({by:T},{identity:'by'}),{initial:[]}),noun('who',T),operation('approve',['who'],[bad('dup'),ok('approved',['approvals'])]),cond('approve','dup','isNew',not({op:'exists',list:'approvals',as:'a',holds:op('eq',f('a','by'),n('who'))})),eff('approve','approved',{approvals:{edit:{add:[{record:{by:n('who')}}]}}}),
 operation('publish',[],[bad('closed'),ok('published',[],{events:[{lifecycleId:'doc',event:'publish',whenUnavailable:'closed'}]})])]
ask('發布時至少一人核准（忘了檢查）','不成立',[...doc,claim({kind:'invariant',assert:any(not(st('doc','published')),op('gte',{op:'count',list:'approvals',as:'a'},int(1)))})])
console.log('   改到 approvals 的操作：',doc.filter(b=>b.kind==='operation'&&b.data.outcomes.some(o=>o.changes.includes('approvals'))).map(b=>b.data.key).join(),'（publish 的 changes 是空的，只觸發事件）')
