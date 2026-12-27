// 訂閱續約：一份貼近真實的小規格。fix=1 時外部失敗的 effect 只改還沒取消的那一筆
import {n,f,op,int,en,dur,eq,not,all,any,T,Nat,Int,Inst,Dur,list,enumT,Bool,noun,rule,operation,A,ok,bad,happens,st,eff,cond,must,claim,ask,env,ex,bool,absent,is,lc,txt} from './h.mjs'
const SS=enumT('ACTIVE','PAST_DUE','CANCELLED')
const mine=(...x)=>ex('subs','s',all(eq(f('s','id'),n('subId')),...x)),stt=v=>eq(f('s','status'),en(v))
const chg=(where,set)=>({subs:{edit:{change:{as:'s',where,set}}}}),me=eq(f('s','id'),n('subId'))
export const subs=({fix=0,log=0,duties=1,within='PT24H',clock=1}={})=>[noun('subStatus',SS),noun('subs',list({id:T,status:{noun:'subStatus'},attempts:Nat,...(clock?{paidUntil:Inst}:{due:Bool})},{identity:'id'}),{initial:[]}),noun('retryLimit',{type:'integer',min:'1'},{initial:'2'}),
 ...(clock?[noun('now',Inst,{outside:'increasing'}),noun('period',Dur,{initial:'PT720H'})]:[]),noun('subId',T),noun('newSubId',T),
 ...(log?[noun('declineLog',list({sub:T}),{initial:[]})]:[]),
 operation('subscribe',clock?['now']:[],[ok('subscribed',['subs'],{choices:[{noun:'newSubId',fresh:true}]})]),
 operation('charge',['subId',...(clock?['now']:[])],[bad('notFound'),bad('notDue'),bad('attemptsUsedUp'),env('declined',['subs',...(log?['declineLog']:[])]),ok('charged',['subs'])]),
 operation('cancelUnpaid',['subId'],[bad('notUnpaid'),ok('cancelledUnpaid',['subs'])]),
 operation('cancel',['subId'],[bad('notFound'),ok('cancelled',['subs'])]),
 ...(clock?[]:[operation('periodEnds',['subId'],[bad('no'),ok('ended',['subs'])]),cond('periodEnds','no','isActive',mine(stt('ACTIVE'))),eff('periodEnds','ended',chg(me,{due:bool(true)}))]),
 cond('charge','notFound','isLive',mine(not(stt('CANCELLED')))),cond('charge','notDue','isDue',mine(clock?op('gte',n('now'),f('s','paidUntil')):f('s','due'))),cond('charge','attemptsUsedUp','hasTries',mine(op('lt',f('s','attempts'),n('retryLimit')))),
 cond('cancelUnpaid','notUnpaid','isUnpaid',mine(stt('PAST_DUE'),op('gte',f('s','attempts'),n('retryLimit')))),cond('cancel','notFound','isLive2',mine(not(stt('CANCELLED')))),
 eff('subscribe','subscribed',{subs:{edit:{add:[{record:{id:n('newSubId'),status:en('ACTIVE'),attempts:int(0),...(clock?{paidUntil:op('add',n('now'),n('period'))}:{due:bool(false)})}}]}}}),
 eff('charge','declined',{...chg(fix?all(me,not(stt('CANCELLED')),op('lt',f('s','attempts'),n('retryLimit')),...(fix>1?[clock?op('gte',n('now'),f('s','paidUntil')):f('s','due')]:[])):me,{status:en('PAST_DUE'),attempts:op('add',f('s','attempts'),int(1))}),...(log?{declineLog:{edit:{add:[{record:{sub:n('subId')}}]}}}:{})}),
 eff('charge','charged',chg(me,{status:en('ACTIVE'),attempts:int(0),...(clock?{paidUntil:op('add',n('now'),n('period'))}:{due:bool(false)})})),
 eff('cancelUnpaid','cancelledUnpaid',chg(me,{status:en('CANCELLED')})),eff('cancel','cancelled',chg(me,{status:en('CANCELLED')})),
 ...(duties?[must('charge',{each:['subId'],...(clock&&within?{within}:{})}),must('cancelUnpaid',{each:['subId'],...(clock&&within?{within}:{})})]:[])]
const C={
 settle:claim({kind:'eventually',for:['subId'],when:mine(stt('PAST_DUE')),assert:not(mine(stt('PAST_DUE')))}),
 noChargeAfterCancel:claim({kind:'absence',for:['subId'],after:happens('cancel','cancelled',{subId:n('subId')}),never:happens('charge','charged',{subId:n('subId')})}),
 tries:claim({kind:'invariant',assert:{op:'forall',list:'subs',as:'s',holds:op('lte',f('s','attempts'),n('retryLimit'))}})}
const which=process.argv[2]?.split(',')
const go=(k,t,w,b,o)=>{if(!which||which.includes(k))ask(k+' '+t,w,b,o)}
if(process.argv[1].endsWith('s1.mjs')){
go('a1','欠款最後會收到或取消（沒有時間的版本）','照 owner 的決定是沒有查完（還沒到期也可能扣款失敗，變成欠款卻不能再扣）',[...subs({clock:0}),C.settle],{sizes:[1]})
go('b1','同上，外部失敗的 effect 只改「到期、還沒取消、還有次數」的那一筆','成立',[...subs({clock:0,fix:2}),C.settle],{sizes:[1,2]})
go('b2','同 b1，失敗另外記一筆紀錄（主張讀不到紀錄）','成立',[...subs({clock:0,fix:2,log:1}),C.settle],{sizes:[1]})
go('b3','同 b1，改錯：沒有寫系統會取消','不成立',[...subs({clock:0,fix:2}).filter(x=>!x.data.anchors?.some(a=>a.kind==='mustRun'&&a.operationId==='cancelUnpaid')),C.settle],{sizes:[1]})
go('a2','取消之後不會再扣款（沒有時間）','照 owner 的決定是沒有查完；作者把外部失敗的 effect 限定在沒取消的那一筆之後要是成立',[...subs({clock:0}),C.noChargeAfterCancel],{sizes:[1,2]})
go('a3','同上，外部失敗的 effect 加了條件','成立',[...subs({clock:0,fix:1}),C.noChargeAfterCancel],{sizes:[1,2]})
go('a4','重試次數不超過上限（沒有時間）','沒有查完（owner 的決定）',[...subs({clock:0}),C.tries],{sizes:[1]})
go('a5','同上，外部失敗的 effect 加了條件','成立',[...subs({clock:0,fix:1}),C.tries],{sizes:[1,2]})
go('a6','欠款最後會收到或取消，失敗另外記一筆紀錄，主張讀不到紀錄','成立（紀錄和主張無關）',[...subs({clock:0,log:1}),C.settle],{sizes:[1]})
go('a7','改錯：沒有寫系統會取消','不成立',[...subs({clock:0}).filter(x=>!x.data.anchors?.some(a=>a.kind==='mustRun'&&a.operationId==='cancelUnpaid')),C.settle],{sizes:[1]})
go('t1','有時間、期限 24 小時：欠款最後會收到或取消','成立',[...subs(),C.settle],{sizes:[1],tick:3600*6,oracle:false})
go('t2','有時間：取消之後不會再扣款，effect 加了條件','成立',[...subs({fix:1}),C.noChargeAfterCancel],{sizes:[1],oracle:false})
}
if(process.argv[1].endsWith('s1.mjs')){
go('u1','有時間、期限 24 小時、外部失敗有加條件：欠款最後會收到或取消','成立',[...subs({fix:2}),C.settle],{sizes:[1],oracle:false})
go('u2','有時間：欠款 3 天內會收到或取消（invariant 靠期限；記下欠款開始的時間）','成立（每天試一次、2 次後再一天內取消）',(()=>{const b=subs({fix:2}).map(x=>structuredClone(x));const q=b.find(x=>x.data.key==='subs').data.type.fields;q.dueSince={type:'instant',optional:true};
 for(const r of b)for(const e of r.data.expression?.effects??[]){const s=e.set.subs.edit;if(s.add)s.add[0].record.dueSince=absent;if(e.outcome==='declined')s.change.set.dueSince={op:'coalesce',args:[f('s','dueSince'),n('now')]};if(e.outcome==='charged'||e.outcome==='cancelledUnpaid'||e.outcome==='cancelled')s.change.set.dueSince=absent}
 return [...b,claim({kind:'invariant',assert:{op:'forall',list:'subs',as:'s',holds:any(not(is(f('s','dueSince'))),op('lte',op('sub',n('now'),f('s','dueSince')),dur('PT72H')))}})]})(),{sizes:[1],oracle:false})
}
