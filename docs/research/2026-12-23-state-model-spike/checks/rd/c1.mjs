import {n,f,op,int,en,eq,not,all,any,T,Nat,Int,list,enumT,Bool,noun,rule,operation,A,ok,bad,happens,st,eff,cond,must,claim,ask,env,ex,bool,absent,is} from './h.mjs'
// 結帳台一次服務一張單。客人自己給單號（text 參數）。刷卡失敗就作廢。每張單「試了無限多次總有一次成功」。
const base=(idT,each)=>[noun('orderId',idT),noun('desk',list({id:idT},{identity:'id'}),{initial:[]}),noun('everPaid',Bool,{initial:false}),
 operation('open',['orderId'],[bad('busy'),ok('opened',['desk'])]),
 operation('charge',['orderId'],[bad('none'),env('declined',['desk']),ok('charged',['desk','everPaid'])]),
 cond('open','busy','deskFree',not(ex('desk','d'))),cond('charge','none','onDesk',ex('desk','d',eq(f('d','id'),n('orderId')))),
 eff('open','opened',{desk:{edit:{add:[{record:{id:n('orderId')}}]}}}),
 eff('charge','declined',{desk:{edit:{remove:{as:'d',where:eq(f('d','id'),n('orderId'))}}}}),
 eff('charge','charged',{desk:{edit:{remove:{as:'d',where:eq(f('d','id'),n('orderId'))}}},everPaid:bool(true)}),
 must('open'),must('charge',{each:['orderId']}),must('charge',{each:['orderId'],outcome:'charged'}),
 claim({kind:'eventually',when:bool(true),assert:n('everPaid')})]
ask('單號是 text 參數、每張單各自「總有一次成功」：最後會有一筆付款','不成立（每次都是新單號，各失敗一次）',base(T),{sizes:[1,2]})
ask('同上，單號是整數參數','不成立（同理）',base({type:'integer',min:'1'}),{sizes:[1]})
