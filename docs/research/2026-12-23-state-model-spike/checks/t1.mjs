import { n,f,op,int,en,dur,bool,eq,not,all,any,T,Int,Nat,Inst,Dur,list,enumT,Bool,noun,rule,operation,A,ok,bad,happens,st,eff,cond,must,claim,run } from './b.mjs'
console.log('== 1 within：定期清理做完，期限計時沒有歸零，時間停住')
const tok=(extra)=>[noun('tokens',list({id:T,expiresAt:Inst},{identity:'id'}),{initial:[]}),noun('now',Inst,{outside:'increasing'}),noun('lifetime',Dur,{initial:'PT1H'}),noun('newId',T),noun('runs',Nat,{initial:'0'}),operation('issue',['now'],[ok('issued',['tokens'],{choices:[{noun:'newId',fresh:true}]})]),eff('issue','issued',{tokens:{edit:{add:[{record:{id:n('newId'),expiresAt:op('add',n('now'),n('lifetime'))}}]}}}),
 operation('cleanUp',[],[ok('cleaned',['tokens'])]),eff('cleanUp','cleaned',{tokens:{edit:{change:{as:'t',where:eq(f('t','id'),f('t','id')),set:{id:f('t','id')}}}}}),...extra,claim({kind:'invariant',assert:{op:'forall',list:'tokens',as:'t',holds:op('lt',n('now'),f('t','expiresAt'))}})]
run('token 都還沒到期（沒有清理的保證）',tok([]),{names:1}); run('同一份規格，加「清理 15 分鐘內一定會做」',tok([must('cleanUp',{within:'PT15M'})]),{names:1})
console.log('== 2 within 加外部失敗')
const ref=(m,extra=[])=>[{kind:'lifecycle',data:{key:'payment',initial:'refundOwed',states:{refundOwed:{on:{refund:'refunded'}},refunded:{type:'final'}}}},noun('now',Inst,{outside:'increasing'}),noun('orders',list({id:T,dueAt:Inst,refunded:Bool},{identity:'id'}),{initial:[]}),noun('grace',Dur,{initial:'PT30M'}),noun('newId',T),noun('orderId',T),
 operation('fail',['now'],[ok('failed',['orders'],{choices:[{noun:'newId',fresh:true}]})]),eff('fail','failed',{orders:{edit:{add:[{record:{id:n('newId'),dueAt:op('add',n('now'),n('grace')),refunded:bool(false)}}]}}}),
 operation('sendRefund',['orderId'],[bad('notOwed'),bad('gatewayError',{source:'environment'}),ok('refunded',['orders'])]),cond('sendRefund','notOwed','owed',{op:'exists',list:'orders',as:'o',holds:all(eq(f('o','id'),n('orderId')),not(f('o','refunded')))}),eff('sendRefund','refunded',{orders:{edit:{change:{as:'o',where:eq(f('o','id'),n('orderId')),set:{refunded:bool(true)}}}}}),must('sendRefund',m),
 claim({kind:'invariant',assert:{op:'forall',list:'orders',as:'o',where:not(f('o','refunded')),holds:op('lte',n('now'),f('o','dueAt'))}})]
run('30 分鐘內一定退款（退款 15 分鐘內會做，但金流可能一直失敗）',ref({within:'PT15M'}),{names:1})
run('對照：只保證最後會做',ref({}),{names:1})
console.log('== 3 有保證的操作挑不到值、超出範圍')
const pend=[noun('pending',Bool,{initial:true}),noun('picked',Nat),operation('settle',[],[bad('nothing'),ok('settled',['pending'],{choices:[{noun:'picked'}]})]),cond('settle','nothing','isPending',n('pending')),must('settle'),claim({kind:'eventually',when:n('pending'),assert:not(n('pending'))})]
run('最後一定結清；choice 的限制互相矛盾，永遠挑不到',[...pend,eff('settle','settled',{pending:bool(false)}),rule({anchors:[A('settle','choice','settled','never')],expression:{predicates:{never:{predicate:all(op('gt',n('picked'),int(5)),op('lt',n('picked'),int(3)))}}}})])
run('對照：限制可以滿足',[...pend,eff('settle','settled',{pending:bool(false)}),rule({anchors:[A('settle','choice','settled','some')],expression:{predicates:{some:{predicate:op('gte',n('picked'),int(0))}}}})])
console.log('== 4 參數只試幾個值')
const pay=[noun('owed',Nat,{initial:'100'}),noun('amount',Nat),operation('payOff',['amount'],[bad('wrongAmount'),ok('paid',['owed'])]),cond('payOff','wrongAmount','exact',all(eq(n('amount'),n('owed')),op('gt',n('owed'),int(0)))),eff('payOff','paid',{owed:int(0)}),must('payOff')]
run('欠 100、系統一定會付清剛好的金額：最後一定還清',[...pay,claim({kind:'eventually',when:op('gt',n('owed'),int(0)),assert:eq(n('owed'),int(0))})])
run('一定還有路可以還清（recoverability）',[...pay,claim({kind:'recoverability',when:op('gt',n('owed'),int(0)),assert:eq(n('owed'),int(0))})])
console.log('== 5 兩個名字欄位、兩筆，要四個不同的名字')
const pairs=[noun('pairs',list({left:T,right:T},{identity:'left'}),{initial:[]}),noun('l1',T),noun('r1',T),operation('pair',['l1','r1'],[bad('used'),ok('paired',['pairs'])]),cond('pair','used','free',not({op:'exists',list:'pairs',as:'p',holds:eq(f('p','left'),n('l1'))})),eff('pair','paired',{pairs:{edit:{add:[{record:{left:n('l1'),right:n('r1')}}]}}})]
const cross={op:'exists',list:'pairs',as:'p',holds:{op:'exists',list:'pairs',as:'q',holds:all(op('neq',f('p','left'),f('q','left')),op('neq',f('p','right'),f('q','right')),op('neq',f('p','left'),f('p','right')),op('neq',f('p','left'),f('q','right')),op('neq',f('q','left'),f('p','right')),op('neq',f('q','left'),f('q','right')))}}
for(const names of[2,3])run(`「兩筆裡不會四個名字都不同」隨時成立，限定 ${names} 筆`,[...pairs,claim({kind:'invariant',assert:not(cross)})],{names})
