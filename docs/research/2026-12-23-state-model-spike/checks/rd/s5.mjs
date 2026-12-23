import {n,f,op,int,en,dur,eq,not,all,any,T,Nat,Int,Inst,Dur,list,enumT,Bool,noun,rule,operation,A,ok,bad,happens,st,eff,cond,must,claim,ask,env,ex,bool,absent,is,lc,txt} from './h.mjs'
const locked=all(is(n('lockedUntil')),op('lt',n('now'),n('lockedUntil')))
const login=({check=1}={})=>[noun('now',Inst,{outside:'increasing'}),noun('failures',Nat,{initial:'0'}),noun('maxFailures',{type:'integer',min:'1'},{initial:'3'}),noun('lockTime',Dur,{initial:'PT15M'}),noun('lockedUntil',{...Inst,optional:true},{initial:null}),noun('passwordOk',Bool),
 operation('logIn',['passwordOk','now'],[...(check?[bad('locked')]:[]),{key:'lockedOut',kind:'failure',changes:['failures','lockedUntil']},{key:'wrongPassword',kind:'failure',changes:['failures']},ok('loggedIn',['failures'])]),
 ...(check?[cond('logIn','locked','notLocked',not(locked))]:[]),cond('logIn','wrongPassword','rightPassword',n('passwordOk')),cond('logIn','lockedOut','notLastTry',any(n('passwordOk'),op('lt',op('add',n('failures'),int(1)),n('maxFailures')))),
 eff('logIn','wrongPassword',{failures:op('add',n('failures'),int(1))}),eff('logIn','lockedOut',{failures:int(0),lockedUntil:op('add',n('now'),n('lockTime'))}),eff('logIn','loggedIn',{failures:int(0)})]
const o={tick:300}
ask('l1 鎖定期間不能登入','成立',[...login(),claim({kind:'invariant',assert:any(not(happens('logIn','loggedIn')),not(locked))})],o)
ask('l2 改錯：沒有檢查鎖定','不成立',[...login({check:0}),claim({kind:'invariant',assert:any(not(happens('logIn','loggedIn')),not(locked))})],o)
ask('l3 鎖住之後一定還登得進去','成立',[...login(),claim({kind:'recoverability',when:locked,assert:happens('logIn','loggedIn')})],o)
