import {n,f,op,int,en,dur,eq,not,all,any,T,Nat,Int,Inst,list,enumT,Bool,noun,rule,operation,A,ok,bad,happens,st,eff,cond,must,claim,ask,env,ex,bool,absent,is,lc,txt} from './h.mjs'
const pick=process.argv[2]?.split(',');const run=(k,...a)=>{if(!pick||pick.includes(k))ask(k+' '+a[0],...a.slice(1))}
// T1 recoverability 只靠「可能」的步驟
const textCond=(o,k)=>rule({anchors:[A(o,'condition',k)]})
const cas=(extra=[])=>[lc('case','open',{open:{on:{fail:'stuck'}},stuck:{on:{fix:'done'}},done:{type:'final'}}),operation('breakIt',[],[bad('no'),ok('broken',[],{events:[{lifecycleId:'case',event:'fail',whenUnavailable:'no'}]})]),
 operation('fixIt',[],[bad('no'),bad('notApproved'),ok('fixed',[],{events:[{lifecycleId:'case',event:'fix',whenUnavailable:'no'}]})]),...extra]
run('T1','修復要「主管同意」（只有文字的條件）；一定還修得好','沒有查完（主管可能永遠不同意，沒有確定的路）',[...cas(),textCond('fixIt','notApproved'),claim({kind:'recoverability',when:st('case','stuck'),assert:st('case','done')})],{proto:false})
// T2 recoverability 只靠條件不通過時的外部失敗
run('T2','只有「條件不通過時的外部失敗」才到得了 done','沒有查完',[lc('case','stuck',{stuck:{on:{fix:'done'}},done:{type:'final'}}),noun('locked',Bool,{initial:true}),
 operation('fixIt',[],[bad('isLocked'),env('weird',[],{events:[{lifecycleId:'case',event:'fix',whenUnavailable:'isLocked'}]}),ok('fixed',[])]),cond('fixIt','isLocked','unlocked',not(n('locked'))),claim({kind:'recoverability',when:st('case','stuck'),assert:st('case','done')})])
// T3 庫存型別寫 min 0，賣出沒有檢查
run('T3','庫存型別寫「0 以上」，賣出沒有檢查夠不夠；主張「賣掉的不超過進貨的」','不成立（賣 6 個）',[noun('stock',Nat,{initial:'5'}),noun('sold',Nat,{initial:'0'}),noun('qty',{type:'integer',min:'1'}),operation('sell',['qty'],[ok('sold',['stock','sold'])]),eff('sell','sold',{stock:op('sub',n('stock'),n('qty')),sold:op('add',n('sold'),n('qty'))}),claim({kind:'invariant',assert:op('gte',n('stock'),int(0))})])
run('T3b','同上，型別不寫下限','不成立',[noun('stock',Int,{initial:'5'}),noun('sold',Nat,{initial:'0'}),noun('qty',{type:'integer',min:'1'}),operation('sell',['qty'],[ok('sold',['stock','sold'])]),eff('sell','sold',{stock:op('sub',n('stock'),n('qty')),sold:op('add',n('sold'),n('qty'))}),claim({kind:'invariant',assert:op('gte',n('stock'),int(0))})])
// T4 起始的時間點和規格裡寫死的時間點
run('T4','活動截止時間寫死；截止後不能報名；主張「截止後不會多人報名」','成立',[noun('now',Inst,{outside:'increasing'}),noun('closesAt',Inst,{initial:'2026-12-31T00:00:00Z'}),noun('late',Bool,{initial:false}),operation('join',['now'],[bad('closed'),ok('joined',['late'])]),cond('join','closed','open',op('lt',n('now'),n('closesAt'))),eff('join','joined',{late:op('gte',n('now'),n('closesAt'))}),claim({kind:'invariant',assert:not(n('late'))})],{tick:3600})
run('T4b','同上，改錯（沒有檢查截止）','不成立',[noun('now',Inst,{outside:'increasing'}),noun('closesAt',Inst,{initial:'2026-12-31T00:00:00Z'}),noun('joinedAt',{...Inst,optional:true},{initial:null}),operation('join',['now'],[ok('joined',['joinedAt'])]),eff('join','joined',{joinedAt:n('now')}),claim({kind:'invariant',assert:any(not(is(n('joinedAt'))),op('lt',n('joinedAt'),n('closesAt')))})],{tick:3600})
