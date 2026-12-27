import {n,f,op,int,en,eq,not,all,any,T,Nat,enumT,Bool,noun,operation,A,ok,bad,happens,st,eff,cond,must,claim,ask,env,bool,lc} from './h.mjs'
// 審核：沒有權限的呼叫會記一次「被拒絕」；系統保證會審核
const s=(log,x={})=>[lc('request','pending',{pending:{on:{approve:'approved'}},approved:{type:'final'}}),noun('role',enumT('MEMBER','ADMIN')),noun('deniedCount',Nat,{initial:'0'}),
 operation('approve',['role'],[bad('notPending'),log?{key:'forbidden',kind:'failure',changes:['deniedCount']}:bad('forbidden'),ok('approved',[],{events:[{lifecycleId:'request',event:'approve',whenUnavailable:'notPending'}]})]),cond('approve','forbidden','isAdmin',eq(n('role'),en('ADMIN'))),
 ...(log?[eff('approve','forbidden',{deniedCount:op('add',n('deniedCount'),int(1))})]:[]),must('approve',x),claim({kind:'eventually',when:st('request','pending'),assert:st('request','approved')})]
ask('系統保證會審核；沒權限時不記錄','成立',s(0));ask('同上，沒權限時記一次「被拒絕」','成立（保證的是會去審核，不是會有人被拒絕）',s(1));ask('同上，再加一條「總有一次是核准」','成立',[...s(1).slice(0,-1),must('approve',{outcome:'approved'}),s(1).at(-1)])
ask('同第二個，保證加 each: ["role"]','成立',s(1,{each:['role']}))
// 一對多的單一主體：退款例子改成兩筆付款時，「出貨失敗之後不會再出貨」
const two=['A','B'].flatMap(k=>[lc('pay'+k,'paid',{paid:{on:{ship:'shipped',shipFail:'owed'}},shipped:{type:'final'},owed:{type:'final'}})])
ask('兩筆付款各有自己的 Lifecycle：任何一筆出貨失敗之後，不會有任何出貨（退款例子的 failedNeverShips）','不成立',[...two,noun('which',enumT('A','B')),operation('shipA',[],[bad('no'),env('outA',[],{events:[{lifecycleId:'payA',event:'shipFail',whenUnavailable:'no'}]}),ok('shipped',[],{events:[{lifecycleId:'payA',event:'ship',whenUnavailable:'no'}]})]),operation('shipB',[],[bad('no'),env('outB',[],{events:[{lifecycleId:'payB',event:'shipFail',whenUnavailable:'no'}]}),ok('shipped',[],{events:[{lifecycleId:'payB',event:'ship',whenUnavailable:'no'}]})]),
 claim({kind:'absence',after:any(happens('shipA','outA'),happens('shipB','outB')),never:any(happens('shipA','shipped'),happens('shipB','shipped'))})])
