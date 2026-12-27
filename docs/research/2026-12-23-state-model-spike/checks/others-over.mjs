// 沒放進來的主體做了事，會走到「不知道會變成什麼」（§1.5、§5.1）：不能當成它沒有做，也不能當成確定做完。
// 執行：sh run.sh checks/others-over.mjs
import{load,check}from'../engine/model.mjs';import{truth}from'../oracle/oracle.mjs';import{readFileSync}from'node:fs';
const n=noun=>({noun}),i=k=>({literal:{type:'integer',value:String(k)}}),bo=value=>({literal:{type:'boolean',value}}),op=(o,...args)=>({op:o,args}),not=x=>op('not',x);
const N=(key,type,x={})=>({kind:'noun',data:{key,type,...x}}),R=(anchors,expression)=>({kind:'rule',data:{anchors,expression}}),O=(key,params,...outcomes)=>({kind:'operation',data:{key,params,outcomes}}),no=key=>({key,kind:'failure',changes:[]}),yes=(changes=[],x={})=>({key:'ok',kind:'success',changes,...x});
const T={type:'text'},B={type:'boolean'},I=(min,max)=>({type:'integer',min:String(min),...(max==null?{}:{max:String(max)})}),E=(...values)=>({type:'enum',values}),sys={per:'system'},car={per:{lifecycleId:'car'}},acc={per:{noun:'acc'}},CAR=[{lifecycleId:'car'}];
const set=(o,s,extra=[])=>R([{operationId:o,kind:'effect',outcome:'ok'},...extra],{effects:[{outcome:'ok',set:s}]}),when=(o,p)=>R([{operationId:o,kind:'condition',outcome:'no',predicate:'p'}],{predicates:{p:{predicate:p}}}),must=(o,x={})=>R([{operationId:o,kind:'mustRun',...x}]),claim=c=>R(undefined,{claims:{c}}),state=(...s)=>({state:{lifecycleId:'car'},in:s});
const inc=(k,by=1)=>({[k]:op('add',n(k),i(by))});
/** 每一個帳號有自己的 cnt；go 把 cnt 加一；finish 在 cnt 是 0 時把系統的 done 設成 true。 */
const accs=({type=T,init='1',top=2,each,duty=true,c={kind:'eventually',assert:n('done')},tot})=>[N('acc',type),N('cnt',I(0,top),{initial:init,...acc}),N('done',B,{initial:false,...sys}),...(tot?[N('tot',I(0),{initial:'0',...sys})]:[]),O('go',['acc'],yes(['cnt',...(tot?['tot']:[])])),O('finish',['acc'],no('no'),yes(['done'])),set('go',{...inc('cnt'),...(tot?inc('tot'):{})}),...(duty?[must('go',each?{each:['acc']}:{})]:[]),when('finish',op('lt',n('cnt'),i(1))),set('finish',{done:bo(true)}),claim(c)];
/** 每一輛車有自己的 km；drive 在 idle 時做，km 加一，留在 idle；park 之後不能再開。主張說的是車。 */
const cars=({top=2,init='0',duty={each:CAR},made=false,c={kind:'eventually',when:state('off'),assert:state('idle')}})=>[{kind:'lifecycle',data:{key:'car',initial:'idle',states:{idle:{on:{drive:'idle',park:'off'}},off:{on:{}}}}},N('km',I(0,top),{initial:init,...car}),...(made?[O('buy',[],yes([],{creates:'car'}))]:[]),O('drive',[],no('no'),yes(['km'],{events:[{lifecycleId:'car',event:'drive',whenUnavailable:'no'}]})),O('park',[],no('no'),yes([],{events:[{lifecycleId:'car',event:'park',whenUnavailable:'no'}]})),set('drive',inc('km')),...(duty?[must('drive',duty)]:[]),claim(c)];
/** 每一輛車的 ready 一開始是否；prep 把它變成是，run 要 ready 才做，做了 tot 加一。主張：最後 tot 到 2。 */
const chain=({prep={each:CAR},run={each:CAR},c={kind:'eventually',assert:op('gte',n('tot'),i(2))},max})=>[{kind:'lifecycle',data:{key:'car',initial:'idle',states:{idle:{on:{run:'gone'}},gone:{on:{}}}}},N('ready',B,{initial:false,...car}),N('tot',I(0,max),{initial:'0',...sys}),O('prep',[],yes(['ready'])),O('run',[],no('no'),yes(['tot'],{events:[{lifecycleId:'car',event:'run',whenUnavailable:'no'}]})),set('prep',{ready:bo(true)}),when('run',n('ready')),set('run',inc('tot')),...(prep?[must('prep',prep)]:[]),...(run?[must('run',run)]:[]),claim(c)];
/** 停好的車不用再開；別的車每小時一定要開一次，km 會超出。late 要三小時以後才走得到。 */
const timed=({top=1,c={kind:'reachability',assert:op('all',state('off'),n('late'))}})=>[N('now',{type:'instant'},{outside:'increasing'}),{kind:'lifecycle',data:{key:'car',initial:'idle',states:{idle:{on:{drive:'idle',park:'off'}},off:{on:{}}}}},N('km',I(0,top),{initial:'0',...car}),N('since',{type:'instant',optional:true},{initial:null,...car}),N('late',B,{initial:false,...car}),O('drive',[],no('no'),yes(['km'],{events:[{lifecycleId:'car',event:'drive',whenUnavailable:'no'}]})),O('park',[],no('no'),yes([],{events:[{lifecycleId:'car',event:'park',whenUnavailable:'no'}]})),O('begin',['now'],no('no'),yes(['since'])),O('mark',['now'],no('no'),yes(['late'])),set('drive',inc('km')),must('drive',{each:CAR,within:'PT1H'}),R([{operationId:'begin',kind:'condition',outcome:'no',predicate:'fresh'},{operationId:'begin',kind:'effect',outcome:'ok'}],{predicates:{fresh:{predicate:not(op('isPresent',n('since')))}},effects:[{outcome:'ok',set:{since:n('now')}}]}),R([{operationId:'mark',kind:'condition',outcome:'no',predicate:'old'}],{predicates:{old:{predicate:op('all',op('isPresent',n('since')),op('gte',n('now'),op('add',n('since'),{literal:{type:'duration',value:'PT3H'}})))}}}),set('mark',{late:bo(true)}),claim(c)];
/** 同上，主體是用不完的帳號。 */
const chainAcc=({prep={each:['acc']},run={each:['acc']},type=T,c={kind:'eventually',assert:op('gte',n('tot'),i(2))}})=>[N('acc',type),N('ready',B,{initial:false,...acc}),N('ran',B,{initial:false,...acc}),N('tot',I(0),{initial:'0',...sys}),O('prep',['acc'],yes(['ready'])),O('run',['acc'],no('no'),yes(['tot','ran'])),set('prep',{ready:bo(true)}),when('run',op('all',n('ready'),not(n('ran')))),set('run',{...inc('tot'),ran:bo(true)}),...(prep?[must('prep',prep)]:[]),...(run?[must('run',run)]:[]),claim(c)];
const Q=[
 // 別種主體：每一個帳號的資料
 ['第一次做就一定超出','§1.5',accs({init:'2'}),'沒有查完'],
 ['帳號只有一個，做第二次才超出','§1.5',accs({type:E('A')}),'沒有查完'],
 ['帳號只有一個，each 有列','§1.5',accs({type:E('A'),each:true}),'沒有查完'],
 ['帳號只有兩個','§1.5',accs({type:E('A','B')}),'沒有查完'],
 ['帳號用不完，每次換一個就不會超出','§5.1',accs({}),'不成立'],
 ['帳號用不完，每一個都要一直做','§1.5',accs({each:true}),'沒有查完'],
 ['沒有上限，不會超出','§5.1',accs({type:E('A'),top:null}),'不成立'],
 ['沒有保證，沒有人做也是一種走法','§3.4',accs({init:'2',duty:false}),'不成立'],
 ['做了一定超出，靠它走到的不算：不變的條件','§1.5',accs({init:'2',duty:false,tot:true,c:{kind:'invariant',assert:op('lt',n('tot'),i(1))}}),'沒有查完'],
 ['做一次還沒超出，走得到：不變的條件','§1.5',accs({duty:false,tot:true,c:{kind:'invariant',assert:op('lt',n('tot'),i(1))}}),'不成立'],
 ['做了一定超出，走不走得到不能說','§1.5',accs({init:'2',duty:false,tot:true,c:{kind:'reachability',assert:op('gt',n('tot'),i(0))}}),'沒有查完'],
 ['做一次還沒超出，走得到','§1.5',accs({duty:false,tot:true,c:{kind:'reachability',assert:op('gt',n('tot'),i(0))}}),'成立'],
 ['做了一定超出，不能當成有路','§1.5',accs({init:'2',duty:false,tot:true,c:{kind:'recoverability',assert:op('gt',n('tot'),i(0))}}),'沒有查完'],
 ['做了一定超出，不能當成發生了','§1.5',accs({init:'2',duty:false,tot:true,c:{kind:'absence',after:bo(true),never:op('gt',n('tot'),i(0))}}),'沒有查完'],
 // 和主張說的同一種主體
 ['停好的車：別的車一定要一直開，會超出','§5.3',cars({}),/* 2026-12-27 從沒有查完改成不成立：沒放進來的車可以一輛一輛先停好，停好就不用再開（§5.3「一個一個輪流停好就行」） */'不成立'],
 ['同上，但是停好會改到主張讀的共用資料：別的車停了主張就成立，不停就超出','§5.3',[N('parked',I(0),{initial:'0',...sys}),...cars({c:{kind:'eventually',when:state('off'),assert:op('any',state('idle'),op('gte',n('parked'),i(2)))}}).map(z=>z.data.key==='park'?{...z,data:{...z.data,outcomes:z.data.outcomes.map(q=>q.key==='ok'?{...q,changes:['parked']}:q)}}:z),set('park',inc('parked'))],'沒有查完'],
 ['同上，但是停不了：只能一直開','§5.3',cars({c:{kind:'eventually',assert:op('gte',n('km'),i(9))}}).filter(z=>z.data.key!=='park').map(z=>z.kind==='lifecycle'?{...z,data:{...z.data,states:{idle:{on:{drive:'idle'}}}}}:z),'沒有查完'],
 ['同上，保證沒列是哪一輛：每次換一輛沒開過的','§3.1',cars({duty:{}}),/* 引擎不知道另外那些車停好沒有，比較保守 */['不成立','沒有查完']],
 ['停好的車：保證沒列是哪一輛，別的車做一次就超出','§5.1',cars({duty:{},init:'2'}),'沒有查完'],
 ['停好的車：別的車一直開也不會超出','§5.1',cars({top:null}),'不成立'],
 ['停好的車：沒有保證','§3.4',cars({duty:null}),'不成立'],
 ['停好的車：別的車可以不建立','§5.1',cars({made:true}),'不成立'],
 ['停好就回不來：別的車開了會超出，之後不知道','§1.5',cars({duty:null,c:{kind:'recoverability',when:state('off'),assert:state('idle')}}),'沒有查完'],
 ['停好就回不來：不會超出','§5.1',cars({duty:null,top:null,c:{kind:'recoverability',when:state('off'),assert:state('idle')}}),'不成立'],
 // 沒放進來的那些自己也有保證，會離開一開始的樣子
 ['每一輛都要準備、準備好都要出發：總會到 2 輛','§1.2',chain({}),['成立','沒有查完']],
 ['同上，準備沒有保證：可以都不準備','§3.4',chain({prep:null}),'不成立'],
 ['同上，出發沒有保證','§3.4',chain({run:null}),'不成立'],
 ['每一個帳號都要準備、準備好都要做：總會到 2','§1.2',chainAcc({}),['成立','沒有查完']],
 ['同上，帳號只有兩個','§1.2',chainAcc({type:E('A','B')}),'成立'],
 ['同上，帳號只有一個','§1.2',chainAcc({type:E('A')}),'不成立'],
 ['別的車每小時一定要開，三小時後已經超出：不能說走得到','§1.5',timed({}),'沒有查完'],
 ['同上，沒有上限','§5.1',timed({top:null}),/* 2026-12-27 從成立改成沒有查完：每小時要開無限多輛沒動過的車，做不完，期限之後的只算可能（§5.1「別的主體有期限的保證，會擋住時間」） */'沒有查完'],
 ['同上，期限之前就走得到','§5.1',timed({top:null,c:{kind:'reachability',assert:state('off')}}),'成立'],
 ['同上，期限之前的反例是確定的','§5.1',timed({top:null,c:{kind:'invariant',assert:state('idle')}}),'不成立'],
 ['同上，期限之後的反例不確定','§5.1',timed({top:null,c:{kind:'invariant',assert:not(op('all',state('off'),n('late')))}}),'沒有查完'],
 ['主張讀不到車的狀態，每小時開車不相關：照 §6 的例外，不管它做不做得完','§6',timed({top:null,c:{kind:'invariant',assert:not(n('late'))}}),'不成立'],
 ['同上，之後可能的走法也都沒有反例','§5.1',timed({top:null,c:{kind:'invariant',assert:op('any',n('late'),not(n('late')))}}),'成立'],
 ['車要有人先停過才需要每小時洗：沒動過的做不到，照一般的期限','§5.1',timed({top:null}).map(z=>z.kind==='lifecycle'?{...z,data:{...z.data,states:{idle:{on:{park:'off'}},off:{on:{drive:'off'}}}}}:z),'成立'],
 ['每小時都要開，規格沒有讀時間：一直開下去的走法，時間過不了一小時','§5.1',timed({top:null,c:{kind:'eventually',assert:state('off')}}).filter(z=>!['now','since','late','begin','mark'].includes(z.data.key)&&!z.data.anchors?.some(a=>['begin','mark'].includes(a.operationId))),'沒有查完'],
 ['同上，沒有期限','§3.4',JSON.parse(JSON.stringify(timed({top:null,c:{kind:'eventually',assert:state('off')}})).replaceAll(',"within":"PT1H"','')).filter(z=>!['now','since','late','begin','mark'].includes(z.data.key)&&!z.data.anchors?.some(a=>['begin','mark'].includes(a.operationId))),'不成立'],
 ['車由操作建立：任何時刻都只有有限個','§5.1',[...timed({top:null}),O('buy',[],yes([],{creates:'car'}))],'成立'],
 ...['eventually','any-one','recoverability','hourly'].map(k=>[`car-over-${k}`,'§5.3',JSON.parse(readFileSync(new URL(`../compare/cases/car-over-${k}.json`,import.meta.url),'utf8')),k==='eventually'?'不成立':'沒有查完']),
 ['同上，準備沒列是哪一個帳號：可以一直是同一個','§3.1',chainAcc({prep:{}}),'不成立'],
];
const word={holds:'成立',fails:'不成立',unfinished:'沒有查完',undeclared:'沒寫屬於誰',invalid:'寫不完整'};let wrong=0,differ=0;
for(const[name,where,b,want]of Q){const r=await check(load(b),'c',{pm:false,stages:true,size:1,maxStates:5000,maxMs:9000}),o=[1,2].map(k=>{try{return word[truth(b,'c',{},{subjects:k,size:1,ms:9000,maxStates:20000,...(/"increasing"|"within"/.test(JSON.stringify(b))?{tickSeconds:3600}:{})}).verdict]}catch(e){return e.message.slice(0,60)}}),wants=[want].flat(),ok=wants.includes(r.verdict),agree=o.some(x=>wants.includes(x));if(!ok)wrong++;if(!agree)differ++;console.log(`${ok?' ':'✘'}${agree?' ':'✗'} ${where} ${name}：要 ${wants.join("或")}，引擎 ${r.verdict}${r.why?'（'+r.why+'）':''}，第 ${r.stage??'—'} 段；驗算 ${o.join('、')}`)}
console.log(`${wrong?wrong+' 題不對':'全部符合'}；驗算 ${differ} 題不同`)
