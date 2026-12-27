// 發票提醒：每張逾期發票要提醒 K 次（提醒存成另一份清單）；保證會新增一筆的操作
import {n,f,op,int,en,dur,eq,not,all,any,T,Nat,Int,Inst,Dur,list,enumT,Bool,noun,rule,operation,A,ok,bad,happens,st,eff,cond,must,claim,ask,env,ex,bool,absent,is,lc,txt} from './h.mjs'
const inv=(...x)=>ex('invoices','i',all(eq(f('i','id'),n('invoiceId')),...x)),sent={op:'count',list:'reminders',as:'r',where:eq(f('r','invoice'),n('invoiceId'))}
const spec=(k,cap)=>[noun('invoices',list({id:T,overdue:Bool},{identity:'id'}),{initial:[]}),noun('reminders',list({id:T,invoice:T},{identity:'id'}),{initial:[]}),noun('perInvoice',{type:'integer',min:'1'},{initial:String(k)}),noun('invoiceId',T),noun('newId',T),noun('newReminder',T),
 operation('createInvoice',[],[...(cap?[bad('full')]:[]),ok('created',['invoices'],{choices:[{noun:'newId',fresh:true}]})]),operation('becomeOverdue',['invoiceId'],[bad('no'),ok('overdue',['invoices'])]),
 operation('remind',['invoiceId'],[bad('notOverdue'),bad('enough'),ok('reminded',['reminders'],{choices:[{noun:'newReminder',fresh:true}]})]),
 ...(cap?[cond('createInvoice','full','roomLeft',op('lt',{op:'count',list:'invoices',as:'i'},int(cap)))]:[]),
 eff('createInvoice','created',{invoices:{edit:{add:[{record:{id:n('newId'),overdue:bool(false)}}]}}}),cond('becomeOverdue','no','isOpen',inv(not(f('i','overdue')))),eff('becomeOverdue','overdue',{invoices:{edit:{change:{as:'i',where:eq(f('i','id'),n('invoiceId')),set:{overdue:bool(true)}}}}}),
 cond('remind','notOverdue','isOverdue',inv(f('i','overdue'))),cond('remind','enough','moreToSend',op('lt',sent,n('perInvoice'))),eff('remind','reminded',{reminders:{edit:{add:[{record:{id:n('newReminder'),invoice:n('invoiceId')}}]}}}),
 must('remind',{each:['invoiceId']}),
 claim({kind:'eventually',for:['invoiceId'],when:inv(f('i','overdue')),assert:op('gte',sent,n('perInvoice'))})]
const w=process.argv[2]
ask('每張逾期發票提醒 2 次，清單 3 筆','成立',spec(2),{sizes:[3],oracle:false,maxStates:60000})
ask('同一份，發票最多 1 張（用條件擋住，模擬「每份清單各有自己的筆數」），清單 2 筆','成立',spec(2,1),{sizes:[2],oracle:false})
