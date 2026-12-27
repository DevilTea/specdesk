import {n,f,op,int,en,dur,eq,not,all,any,T,Nat,Int,Inst,Dur,list,enumT,Bool,noun,rule,operation,A,ok,bad,happens,st,eff,cond,must,claim,ask,env,ex,bool,absent,is,lc,txt} from './h.mjs'
const w=process.argv[2]?.split(',');const go=(k,t,x,b,o={})=>{if(!w||w.includes(k))ask(k+' '+t,x,b,{oracle:false,...o})}
// creates：訂單的 Lifecycle 有 creates；主張只讀庫存
const ord=(guard=1)=>[lc('order','placed',{placed:{on:{ship:'shipped',cancel:'cancelled'}},shipped:{type:'final'},cancelled:{type:'final'}}),noun('stock',Int,{initial:'2'}),noun('orderId',T),
 operation('place',[],[bad('soldOut'),ok('placed',['stock'],{creates:'order'})]),operation('cancelOrder',['orderId'],[bad('no'),ok('cancelled',['stock'],{events:[{lifecycleId:'order',event:'cancel',whenUnavailable:'no'}]})]),
 ...(guard?[cond('place','soldOut','inStock',op('gt',n('stock'),int(0)))]:[]),eff('place','placed',{stock:op('sub',n('stock'),int(1))}),eff('cancelOrder','cancelled',{stock:op('add',n('stock'),int(1))})]
go('c1','有 creates：庫存不會是負的','成立（下單有檢查）',[...ord(),claim({kind:'invariant',assert:op('gte',n('stock'),int(0))})])
go('c2','有 creates：改錯，下單沒有檢查','不成立（只用下單就會變負，和 Lifecycle 的狀態無關）',[...ord(0),claim({kind:'invariant',assert:op('gte',n('stock'),int(0))})])
go('c3','有 creates：庫存不會超過 2（取消沒有對應到下單）','每張訂單只能取消一次，所以成立；工具不知道是哪一張，沒有查完',[...ord(),claim({kind:'invariant',assert:op('lte',n('stock'),int(2))})])
// 先到先服務：照時間排，同一刻兩個人
const q=(second)=>[noun('now',Inst,{outside:'increasing'}),noun('queue',list({who:T,at:Inst},{identity:'who'}),{initial:[]}),noun('served',{...T,optional:true},{initial:null}),noun('who',T),
 operation('join',['who','now'],[bad('dup'),ok('joined',['queue'])]),cond('join','dup','isNew',not(ex('queue','q',eq(f('q','who'),n('who'))))),eff('join','joined',{queue:{edit:{add:[{record:{who:n('who'),at:n('now')}}]}}}),
 operation('serve',[],[bad('empty'),ok('served1',['queue','served'])]),cond('serve','empty','someone',ex('queue','q')),
 rule({anchors:[A('serve','effect','served1')],expression:{formulas:{nextUp:{type:{...T,optional:true},expression:{op:'collect',list:'queue',as:'q',orderBy:[{by:f('q','at')},...(second?[{by:f('q','who')}]:[])],first:true,of:f('q','who')}}},effects:[{outcome:'served1',set:{served:{formula:'nextUp'},queue:{edit:{remove:{as:'q',where:eq(f('q','who'),{formula:'nextUp'})}}}}}]}}),must('serve'),
 claim({kind:'eventually',for:['who'],when:ex('queue','q',eq(f('q','who'),n('who'))),assert:not(ex('queue','q',eq(f('q','who'),n('who'))))})]
go('f1','先到先服務，只照時間排；排隊的人最後會輪到','沒有查完（同一刻排隊的兩個人沒說誰先，D498 (2)）',q(0),{sizes:[1,2]})
go('f2','同上，同一刻照名字排','成立',q(1),{sizes:[1,2]})
