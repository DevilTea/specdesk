import {n,f,op,int,en,dur,eq,not,all,any,T,Nat,Int,Inst,Dur,list,enumT,Bool,noun,rule,operation,A,ok,bad,happens,st,eff,cond,must,claim,ask,env,ex,bool,absent,is,lc,txt} from './h.mjs'
const w=process.argv[2]?.split(',');const go=(k,...a)=>{if(!w||w.includes(k))ask(k+' '+a[0],...a.slice(1))}
// ── 登入鎖定：連錯 3 次鎖 15 分鐘
const locked=all(is(n('lockedUntil')),op('lt',n('now'),n('lockedUntil')))
const login=({check=1}={})=>[noun('now',Inst,{outside:'increasing'}),noun('failures',Nat,{initial:'0'}),noun('maxFailures',{type:'integer',min:'1'},{initial:'3'}),noun('lockTime',Dur,{initial:'PT15M'}),noun('lockedUntil',{...Inst,optional:true},{initial:null}),noun('passwordOk',Bool),
 operation('logIn',['passwordOk','now'],[bad('locked'),{key:'wrongPassword',kind:'failure',changes:['failures','lockedUntil']},ok('loggedIn',['failures'])]),
 ...(check?[cond('logIn','locked','notLocked',not(locked))]:[]),cond('logIn','wrongPassword','rightPassword',n('passwordOk')),
 eff('logIn','wrongPassword',{failures:{op:'if',condition:op('gte',op('add',n('failures'),int(1)),n('maxFailures')),then:int(0),else:op('add',n('failures'),int(1))},lockedUntil:{op:'if',condition:op('gte',op('add',n('failures'),int(1)),n('maxFailures')),then:op('add',n('now'),n('lockTime')),else:n('lockedUntil')}}),eff('logIn','loggedIn',{failures:int(0)})]
go('l1','鎖定期間不能登入','成立',[...login(),claim({kind:'invariant',assert:any(not(happens('logIn','loggedIn')),not(locked))})],{oracle:false})
go('l2','同 l1，改錯：沒有檢查鎖定','不成立',[...login({check:0}),claim({kind:'invariant',assert:any(not(happens('logIn','loggedIn')),not(locked))})],{oracle:false})
go('l3','鎖住之後一定還登得進去','成立',[...login(),claim({kind:'recoverability',when:locked,assert:happens('logIn','loggedIn')})],{oracle:false})
// ── 庫存保留：結帳保留 15 分鐘，逾時釋放；庫存會被外部系統改
const cart=(...x)=>ex('holds','h',all(eq(f('h','id'),n('holdId')),...x)),heldN={op:'sum',list:'holds',as:'h',of:f('h','qty')}
const holds=({free=0,qtyType={type:'integer',min:'1'},each=['holdId']}={})=>[noun('now',Inst,{outside:'increasing'}),noun('stock',Nat,free?{outside:'free'}:{initial:'2'}),noun('holds',list({id:T,qty:{type:'integer',min:'1'},until:Inst},{identity:'id'}),{initial:[]}),noun('holdTime',Dur,{initial:'PT15M'}),noun('holdId',T),noun('newHold',T),noun('qty',qtyType),
 operation('hold',['qty','now'],[bad('notEnough'),ok('held',['holds'],{choices:[{noun:'newHold',fresh:true}]})]),operation('pay',['holdId','now'],[bad('gone'),env('declined'),ok('paid',['holds','stock'])]),operation('release',['holdId','now'],[bad('stillHeld'),ok('released',['holds'])]),
 cond('hold','notEnough','enough',op('lte',op('add',heldN,n('qty')),n('stock'))),cond('pay','gone','alive',cart(op('lt',n('now'),f('h','until')))),cond('release','stillHeld','expired',cart(op('gte',n('now'),f('h','until')))),
 eff('hold','held',{holds:{edit:{add:[{record:{id:n('newHold'),qty:n('qty'),until:op('add',n('now'),n('holdTime'))}}]}}}),eff('pay','paid',{stock:op('sub',n('stock'),{op:'sum',list:'holds',as:'h',where:eq(f('h','id'),n('holdId')),of:f('h','qty')}),holds:{edit:{remove:{as:'h',where:eq(f('h','id'),n('holdId'))}}}}),eff('release','released',{holds:{edit:{remove:{as:'h',where:eq(f('h','id'),n('holdId'))}}}}),must('release',{each,within:'PT5M'})]
go('h1','保留量不超過庫存','成立',[...holds(),claim({kind:'invariant',assert:op('lte',heldN,n('stock'))})],{oracle:false,sizes:[1,2]})
go('h2','保留最多佔 20 分鐘','成立',[...holds(),claim({kind:'invariant',assert:{op:'forall',list:'holds',as:'h',holds:op('lte',n('now'),op('add',f('h','until'),dur('PT5M')))}})],{oracle:false,sizes:[1,2]})
go('h3','庫存會被外部系統改：保留量不超過庫存','不成立',[...holds({free:1}),claim({kind:'invariant',assert:op('lte',heldN,n('stock'))})],{oracle:false,sizes:[1]})
go('h4','庫存歸零之前一定還保留得到','（庫存賣完就不行）when 限定 stock>0 時成立',[...holds(),claim({kind:'recoverability',when:op('gt',n('stock'),int(0)),assert:happens('hold','held')})],{oracle:false,sizes:[1]})
