import {n,f,op,int,en,dur,eq,not,all,any,T,Nat,Int,Inst,Dur,list,enumT,Bool,noun,rule,operation,A,ok,bad,happens,st,eff,cond,must,claim,ask,env,ex,bool,absent,is,lc,txt} from './h.mjs'
// 變更集的 Lifecycle（D231 的例子），操作用編號指定是哪一個；沒有任何操作寫 creates
const cs=[lc('changeSet','open',{open:{on:{merge:'merged',close:'closed'}},merged:{type:'final'},closed:{type:'final'}}),noun('changeSetId',T),noun('mergedCount',Nat,{initial:'0'}),
 operation('merge',['changeSetId'],[bad('notOpen'),ok('merged',['mergedCount'],{events:[{lifecycleId:'changeSet',event:'merge',whenUnavailable:'notOpen'}]})]),eff('merge','merged',{mergedCount:op('add',n('mergedCount'),int(1))})]
ask('最多只會 merge 一個變更集','不成立（變更集有很多個，各 merge 一次）',[...cs,claim({kind:'invariant',assert:op('lte',n('mergedCount'),int(1))})])
ask('走得到「merge 了兩個變更集」','成立',[...cs,claim({kind:'reachability',assert:op('gte',n('mergedCount'),int(2))})])
