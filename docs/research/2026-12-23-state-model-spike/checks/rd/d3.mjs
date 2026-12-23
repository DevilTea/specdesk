import {n,f,op,int,en,dur,eq,not,all,any,T,Nat,Int,Inst,Dur,list,enumT,Bool,noun,rule,operation,A,ok,bad,happens,st,eff,cond,must,claim,ask,env,ex,bool,absent,is,lc,txt} from './h.mjs'
const w=process.argv[2]?.split(',');const go=(k,...a)=>{if(!w||w.includes(k))ask(k+' '+a[0],...a.slice(1))}
const jobs=(idT)=>[noun('jobs',list({id:idT,done:Bool},{identity:'id'}),{initial:[]}),noun('newJob',idT),noun('jobId',idT),
 operation('create',[],[ok('created',['jobs'],{choices:[{noun:'newJob',fresh:true}]})]),operation('finish',['jobId'],[bad('no'),ok('finished',['jobs'])]),operation('remove',['jobId'],[bad('no'),ok('removed',['jobs'])]),
 cond('finish','no','isOpen',ex('jobs','j',all(eq(f('j','id'),n('jobId')),not(f('j','done'))))),cond('remove','no','isDone',ex('jobs','j',all(eq(f('j','id'),n('jobId')),f('j','done')))),
 eff('create','created',{jobs:{edit:{add:[{record:{id:n('newJob'),done:bool(false)}}]}}}),eff('finish','finished',{jobs:{edit:{change:{as:'j',where:eq(f('j','id'),n('jobId')),set:{done:bool(true)}}}}}),eff('remove','removed',{jobs:{edit:{remove:{as:'j',where:eq(f('j','id'),n('jobId'))}}}}),
 must('finish',{each:['jobId']})]
const ev=claim({kind:'eventually',for:['jobId'],when:ex('jobs','j',eq(f('j','id'),n('jobId'))),assert:not(ex('jobs','j',all(eq(f('j','id'),n('jobId')),not(f('j','done')))))})
const inv=claim({kind:'invariant',assert:op('lte',{op:'count',list:'jobs',as:'j',where:not(f('j','done'))},{op:'count',list:'jobs',as:'j'})})
go('i1','系統編號是 text，fresh：每件最後會完成','成立',[...jobs(T),ev])
go('i2','系統編號是整數，fresh：每件最後會完成','成立',[...jobs({type:'integer',min:'1'}),ev])
go('i3','系統編號是整數，fresh：沒做完的不超過總數（invariant）','成立',[...jobs({type:'integer',min:'1'}),inv])
const gone=claim({kind:'absence',for:['jobId'],after:happens('remove','removed',{jobId:n('jobId')}),never:ex('jobs','j',eq(f('j','id'),n('jobId')))})
go('i4','編號 text fresh：刪掉的編號不會再出現','成立（fresh 永遠不重複）',[...jobs(T),gone])
go('i5','編號整數 fresh：刪掉的編號不會再出現','成立（fresh 永遠不重複）',[...jobs({type:'integer',min:'1'}),gone])
// 每張單由系統給編號（fresh），刷卡失敗就作廢；總有一次成功
const desk=(idT)=>[noun('orderId',idT),noun('newId',idT),noun('desk',list({id:idT},{identity:'id'}),{initial:[]}),noun('everPaid',Bool,{initial:false}),
 operation('open',[],[bad('busy'),ok('opened',['desk'],{choices:[{noun:'newId',fresh:true}]})]),operation('charge',['orderId'],[bad('none'),env('declined',['desk']),ok('charged',['desk','everPaid'])]),
 cond('open','busy','deskFree',not(ex('desk','d'))),cond('charge','none','onDesk',ex('desk','d',eq(f('d','id'),n('orderId')))),eff('open','opened',{desk:{edit:{add:[{record:{id:n('newId')}}]}}}),
 eff('charge','declined',{desk:{edit:{remove:{as:'d',where:eq(f('d','id'),n('orderId'))}}}}),eff('charge','charged',{desk:{edit:{remove:{as:'d',where:eq(f('d','id'),n('orderId'))}}},everPaid:bool(true)}),
 must('open'),must('charge',{each:['orderId']}),must('charge',{each:['orderId'],outcome:'charged'}),claim({kind:'eventually',when:bool(true),assert:n('everPaid')})]
go('i6','編號 text fresh、每張單各自「總有一次成功」：最後會有一筆付款','不成立（每張單只有一次機會）',desk(T))
go('i7','編號整數 fresh，同上','不成立',desk({type:'integer',min:'1'}))
