import {n,f,op,int,en,dur,eq,not,all,any,T,Nat,Int,Inst,Dur,list,enumT,Bool,noun,rule,operation,A,ok,bad,happens,st,eff,cond,must,claim,ask,env,ex,bool,absent,is,lc,txt} from './h.mjs'
// 預約：客人選開始時間（instant 參數），要提早 1 小時
const s=(check,over)=>[noun('now',Inst,{outside:'increasing'}),noun('bookings',list({id:T,startsAt:Inst,bookedAt:Inst},{identity:'id'}),{initial:[]}),noun('newBooking',T),noun('startsAt',Inst),noun('leadTime',Dur,{initial:'PT1H'}),
 operation('book',['startsAt','now'],[bad('tooLate'),ok('booked',['bookings'],{choices:[{noun:'newBooking',fresh:true}]})]),...(check?[cond('book','tooLate','earlyEnough',op('gte',n('startsAt'),op('add',n('now'),n('leadTime'))))]:[]),eff('book','booked',{bookings:{edit:{add:[{record:{id:n('newBooking'),startsAt:n('startsAt'),bookedAt:n('now')}}]}}}),
 claim({kind:'invariant',assert:{op:'forall',list:'bookings',as:'b',holds:op('gte',f('b','startsAt'),op('add',f('b','bookedAt'),n('leadTime')))}})]
ask('預約都提早 1 小時','成立',s(1),{oracle:false});ask('改錯：沒有檢查','不成立',s(0),{oracle:false})
