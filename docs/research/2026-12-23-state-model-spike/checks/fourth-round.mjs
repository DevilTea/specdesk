// 2026-12-27 第四輪定案的小題目，答案手推：fresh 可不可以等於主體的名字（§1.1）、哪些數字參數不算「只試了幾個值」（§5.1）、名詞的值全部放進來就沒有個數的限定（§5.1）、when 可以省略、主體還沒建立時不判斷（§2）、保證的操作會建立主體時 each 不用列（§3.1）、保證的事超出範圍之後只是不再要求它，成立時要寫出來（§5.1）。第五欄：限定的句子要有（字串）或不能有（! 開頭）的字，或寫法有錯時列出的名稱（{problems}）。
// 驗算照第四輪改好之前，有幾題會不同。用法：run.sh checks/fourth-round.mjs；ORACLE、MODEL 可以換成別的檔。
const{load,check}=await import(process.env.MODEL??'../engine/model.mjs'),{truth}=await import(process.env.ORACLE??'../oracle/oracle.mjs')
const n=noun=>({noun}),op=(o,...args)=>({op:o,args}),not=x=>op('not',x),i=v=>({literal:{type:'integer',value:String(v)}}),bo=v=>({literal:{type:'boolean',value:v}}),B={type:'boolean'},T={type:'text'},Nat={type:'integer',min:'0'},sys={per:'system'},add=(a,b)=>op('add',a,b)
const N=(key,type,x={})=>({kind:'noun',data:{key,type,...x}}),O=(key,params,...outcomes)=>({kind:'operation',data:{key,params,outcomes}}),ok=(key,changes=[],x={})=>({key,kind:'success',changes,...x}),bad=(key,x={})=>({key,kind:'failure',changes:[],...x}),R=(anchors,expression)=>({kind:'rule',data:{anchors,...(expression?{expression}:{})}}),eff=(o,q,set)=>R([{operationId:o,kind:'effect',outcome:q}],{effects:[{outcome:q,set}]}),cond=(o,q,name,p,kind='condition')=>R([{operationId:o,kind,outcome:q,predicate:name}],{predicates:{[name]:{predicate:p}}}),claim=c=>({kind:'rule',data:{expression:{claims:{c}}}}),L=(key,states,x={})=>({kind:'lifecycle',data:{key,initial:Object.keys(states)[0],states:Object.fromEntries(Object.entries(states).map(([k,on])=>[k,{on}])),...x}})
const acc={per:{noun:'acc'}},did=(operationId,w)=>({happens:{operationId,with:w}}),reach=(assert,x={})=>({kind:'reachability',assert,...x})
/** 每個帳號各有一個 on；open 用 fresh 挑一個 id。born：帳號由 turn 建立，不是一開始就有。 */
const ids=(born,c,params=[])=>[N('acc',T),N('id',T),N('on',B,{initial:false,...acc}),...(born?[L('account',{live:{}},acc)]:[]),O('turn',['acc'],bad('had'),ok('ok',['on'],born?{creates:'account',whenExists:'had'}:{})),eff('turn','ok',{on:bo(true)}),N('last',T,{initial:null,...sys}),O('open',params,ok('ok',['last'],{choices:[{noun:'id',fresh:true}]})),eff('open','ok',{last:n('id')}),claim(c)].map(x=>x.data.key==='last'?{...x,data:{...x.data,type:{...T,optional:true}}}:x)
/** set 要 5 以上又要 3 以下才會成功，所以 z 永遠是否。數字怎麼來、另外被誰讀到，由題目決定。 */
const never=({a=n('amount'),params=['amount'],type=Nat,more=[],changes=[],set={},outs={},c=reach(n('z'))}={})=>[N('amount',type),N('z',B,{initial:false,...sys}),O('set',params,bad('small'),bad('big'),ok('ok',['z',...changes],outs)),cond('set','small','p5',op('gte',a,i(5))),cond('set','big','p3',op('lte',a,i(3))),eff('set','ok',{z:bo(true),...set}),...more,claim(c)]
const plus=(more,x={})=>never({...x,more:[O('note',['amount'],bad('no'),ok('ok',['w'])),N('w',Nat,{initial:'0',...sys}),...more],c:reach(op('any',n('z'),op('gt',n('w'),i(50))))})
/** 決策表只有 5 到 8 給成功，另一個條件要 3 以下。 */
const table=[...never().filter(x=>!x.data.anchors?.some(a=>a.outcome==='small')),{kind:'rule',data:{anchors:[{operationId:'set',kind:'condition'}],decisionTable:{key:'t',inputs:['amount'],outputs:[{key:'result',type:{outcome:true}}],hitPolicy:'unique',rules:[[{lt:'5'},'small'],[{gte:'5',lt:'9'},'ok'],[{gte:'9'},'small']].map(([amount,result],k)=>({key:'r'+k,when:{amount},then:{result}}))}}}]
/** 每個帳號各記一次，cnt 是全部加起來。cnt 最多到帳號的個數。 */
const regs=(type,most,more=[],c)=>[N('acc',type),N('cnt',Nat,{initial:'0',...sys}),L('account',{live:{}},acc),O('register',['acc'],bad('had'),ok('ok',['cnt'],{creates:'account',whenExists:'had'})),eff('register','ok',{cnt:add(n('cnt'),i(1))}),...more,claim(c??reach(op('gte',n('cnt'),i(most))))]
const cars=[L('car',{idle:{go:'busy'},busy:{}}),O('make',[],ok('ok',[],{creates:'car'})),R([{operationId:'make',kind:'mustRun'}],{effects:[]}),O('run',[],bad('no'),ok('ok',[],{events:[{lifecycleId:'car',event:'go',whenUnavailable:'no'}]})),R([{operationId:'run',kind:'mustRun',each:[{lifecycleId:'car'}]}],{effects:[]})],busy={state:{lifecycleId:'car'},in:['busy']}
const must=(o,x={})=>R([{operationId:o,kind:'mustRun',...x}],{effects:[]}),ev=(assert,x={})=>claim({kind:'eventually',when:bo(true),assert,...x})
/** 清單 log 每次新增一筆，沒有上限；有保證。滿了以後再做就超出。 */
const logs=(c,x={})=>[N('log',{type:'list',fields:{a:B}},{initial:[],...sys}),O('note',[],ok('ok',['log'])),eff('note','ok',{log:{edit:{add:[{record:{a:bo(true)}}]}}}),must('note',x),c],many={op:'count',list:'log',as:'r'}
/** 退款一直有人去試；每次失敗多記一筆，沒有次數上限。 */
const refund=[N('log',{type:'list',fields:{a:B}},{initial:[],...sys}),N('paid',B,{initial:false,...sys}),O('try',[],bad('had'),{key:'lost',kind:'failure',source:'environment',changes:['log']},ok('ok',['paid'])),cond('try','had','open',not(n('paid'))),R([{operationId:'try',kind:'effect',outcome:'ok'},{operationId:'try',kind:'effect',outcome:'lost'}],{effects:[{outcome:'ok',set:{paid:bo(true)}},{outcome:'lost',set:{log:{edit:{add:[{record:{a:bo(true)}}]}}}}]}),must('try'),ev(op('any',n('paid'),op('gt',many,i(50))))]
/** 會加也會減的整數，加有保證、沒有上限。 */
const nums=[N('cnt',Nat,{initial:'0',...sys}),O('up',[],ok('ok',['cnt'])),eff('up','ok',{cnt:add(n('cnt'),i(1))}),O('down',[],bad('no'),ok('ok',['cnt'])),cond('down','no','some',op('gt',n('cnt'),i(0))),eff('down','ok',{cnt:op('sub',n('cnt'),i(1))}),must('up'),ev(op('gt',n('cnt'),i(0)))]
/** make 有保證，建立車；run 每一輛各自保證，做一次 out 加一。lim：make 最多做幾次。 */
const fleet=({lim,each,c=ev(op('gt',n('out'),i(0)))}={})=>[L('car',{idle:{go:'busy'},busy:{}}),N('out',Nat,{initial:'0',...sys}),...(lim?[N('made',Nat,{initial:'0',...sys})]:[]),O('make',[],...(lim?[bad('full')]:[]),ok('ok',lim?['made']:[],{creates:'car'})),...(lim?[cond('make','full','few',op('lt',n('made'),i(lim))),eff('make','ok',{made:add(n('made'),i(1))})]:[]),must('make',each?{each:[{lifecycleId:'car'}]}:{}),O('run',[],bad('no'),ok('ok',['out'],{events:[{lifecycleId:'car',event:'go',whenUnavailable:'no'}]})),eff('run','ok',{out:add(n('out'),i(1))}),must('run',{each:[{lifecycleId:'car'}]}),c]
/** 有保證的 open 建立單子 job，編號由 how 決定；each 可以列單子。 */
const jobs=(how,each,when)=>[N('id',T),L('job',{idle:{},done:{}},{per:{noun:'id'}}),N('seen',B,{initial:false,...sys}),O('open',how==='param'?['id']:[],bad('had'),ok('ok',['seen'],{creates:'job',...(how==='fresh'?{choices:[{noun:'id',fresh:true}]}:how==='pick'?{choices:[{noun:'id'}],whenExists:'had'}:{whenExists:'had'})})),eff('open','ok',{seen:bo(true)}),must('open',each?{each}:{}),ev(n('seen'))]
/** 沒有人建立的帳號，型別由題目給；turn 每個帳號只做得了一次，cnt 加一。ask：先問有沒有給帳號。 */
const turns=(type,c,{each,ask}={})=>[N('acc',type),N('on',B,{initial:false,...acc}),N('cnt',Nat,{initial:'0',...sys}),O('turn',['acc'],...(ask?[bad('who')]:[]),bad('had'),ok('ok',['on','cnt'])),...(ask?[cond('turn','who','given',op('isPresent',n('acc')))]:[]),cond('turn','had','first',not(n('on'))),eff('turn','ok',{on:bo(true),cnt:add(n('cnt'),i(1))}),...(each?[must('turn',{each:['acc']})]:[]),c],AB={type:'enum',values:['A','B']}
/** go 的帳號可以不給（或系統挑、可以挑沒有）；ok 做的事由題目給。x 只要變成是就算出錯。 */
const Opt={...T,optional:true},maybe=({ask,pick,limit,outs={},changes=[],set={},reads,first,c=claim({kind:'invariant',assert:not(n('x'))})}={})=>[N('acc',Opt),L('account',{live:{off:'off'},off:{on:'live'}},acc),N('on',B,{initial:true,...acc}),N('x',B,{initial:false,...sys}),N('w',B,{initial:false,...sys}),O('go',pick?[]:['acc'],...(ask?[{key:'guest',kind:'failure',changes:['w']}]:[]),...(reads?[bad('no')]:[]),ok('ok',['x',...changes],{...outs,...(pick?{choices:[{noun:'acc'}]}:{})})),...(ask?[cond('go','guest','given',op('isPresent',n('acc'))),eff('go','guest',{w:bo(true)})]:[]),...(reads?[cond('go','no','off',not(n('on')))]:[]),...(limit?[R([{operationId:'go',kind:'choice',outcome:'ok',predicate:'some'}],{predicates:{some:{predicate:op('isPresent',n('acc'))}}})]:[]),eff('go','ok',{x:bo(!!reads),...set}),c]
const sets=()=>({changes:['on'],set:{on:bo(false)}})
/** register 用 fresh 挑新帳號、有保證，條件讀到新帳號的 vip（一開始都是否）。 */
const vips=(x={})=>[N('acc',T),N('cnt',Nat,{initial:'0',...sys}),N('vip',B,{initial:false,...acc}),L('account',{live:{}},acc),O('promote',['acc'],ok('ok',['vip'])),eff('promote','ok',{vip:bo(true)}),O('register',[],bad('no'),ok('ok',['cnt'],{creates:'account',choices:[{noun:'acc',fresh:true}]})),cond('register','no','plain',not(n('vip'))),eff('register','ok',{cnt:add(n('cnt'),i(1))}),must('register',x),ev(op('gte',n('cnt'),i(1)))]
/** 每個帳號都保證會關，關了 flag 還是否：flag 永遠不會變成是。 */
const shut=type=>[N('acc',type),L('account',{live:{close:'off'},off:{}},acc),N('flag',B,{initial:false,...sys}),O('close',['acc'],bad('no'),ok('ok',['flag'],{events:[{lifecycleId:'account',event:'close',whenUnavailable:'no'}]})),eff('close','ok',{flag:bo(false)}),must('close',{each:['acc']}),ev(n('flag'))]
/** 要先 open 過才關得了；沒有人 open，誰都關不了，所以停在開頭就是反例。 */
const shy=[N('acc',T),N('on',B,{initial:false,...acc}),N('flag',B,{initial:false,...sys}),O('open',['acc'],ok('ok',['on'])),eff('open','ok',{on:bo(true)}),O('close',['acc'],bad('no'),ok('ok',['flag'])),cond('close','no','opened',n('on')),eff('close','ok',{flag:bo(true)}),must('close',{each:['acc']}),ev(n('flag'))]
/** vip 的帳號才關得了；vip 一開始是多少沒有寫。放進來的那個不是 vip，別的不知道是不是。 */
const vipOnly=type=>[N('acc',type),N('vip',B,{outside:'fixed',...acc}),N('flag',B,{initial:false,...sys}),O('close',['acc'],bad('no'),ok('ok',['flag'])),cond('close','no','isVip',n('vip')),eff('close','ok',{flag:bo(true)}),must('close',{each:['acc']}),ev(n('flag'))]
/** at 是時間點，一開始沒有值；at 有值才關得了。 */
const unset=[N('acc',T),N('now',{type:'instant'},{outside:'increasing'}),N('at',{type:'instant',optional:true},{initial:null,...acc}),N('flag',B,{initial:false,...sys}),O('open',['acc','now'],ok('ok',['at'])),eff('open','ok',{at:n('now')}),O('close',['acc'],bad('no'),ok('ok',['flag'])),cond('close','no','opened',op('isPresent',n('at'))),eff('close','ok',{flag:bo(true)}),must('close',{each:['acc']}),ev(n('flag'))]
/** 每個帳號都保證會敲門，敲了 w 變成是。帳號可以不給，沒給就什麼都不做或記一筆，由 guest 給。 */
const knock=(guest,assert)=>[N('acc',{...AB,optional:true}),N('w',B,{initial:false,...sys}),N('g',B,{initial:false,...sys}),O('go',['acc'],{key:'guest',kind:'failure',changes:guest?['g']:[]},ok('ok',['w'])),cond('go','guest','given',op('isPresent',n('acc'))),...(guest?[eff('go','guest',{g:bo(true)})]:[]),eff('go','ok',{w:bo(true)}),L('account',{live:{}},acc),must('go',{each:['acc']}),ev(assert)]
/** 沒有人建立、也沒有名詞指出來的車。每輛都保證會出發，出發只有一次；數到 2。 */
const allGo=(x,want=2)=>[L('car',{idle:{go:'busy'},busy:{}}),N('cnt',Nat,{initial:'0',...sys}),O('go',[],bad('no'),ok('ok',['cnt'],{events:[{lifecycleId:'car',event:'go',whenUnavailable:'no'}]})),eff('go','ok',{cnt:add(n('cnt'),i(1))}),must('go',x),ev(op('gte',n('cnt'),i(want)))]
/** open 用 fresh 挑工作的編號；帳號由 turn 建立（made 是否時一開始就都在）。主張的 for 列 acc，沒有讀帳號的資料。 */
const same={happens:{operationId:'open',with:{newJob:n('acc')}}},named=(c,made=true)=>[N('acc',T),N('newJob',T),N('u',B,{initial:false,...sys}),L('account',{live:{}},acc),...(made?[O('turn',['acc'],bad('had'),ok('ok',[],{creates:'account',whenExists:'had'}))]:[]),O('open',[],ok('ok',['u'],{choices:[{noun:'newJob',fresh:true}]})),eff('open','ok',{u:bo(true)}),claim({for:['acc'],...c})]
/** 最多建立 k 輛車，每輛只能出發一次。主張：出發的次數不會到 want。 */
const few=(k,want)=>[L('car',{idle:{go:'busy'},busy:{}}),N('cnt',Nat,{initial:'0',...sys}),N('made',Nat,{initial:'0',...sys}),O('make',[],bad('no'),ok('ok',['made'],{creates:'car'})),cond('make','no','room',op('lt',n('made'),i(k))),eff('make','ok',{made:add(n('made'),i(1))}),O('go',[],bad('no'),ok('ok',['cnt'],{events:[{lifecycleId:'car',event:'go',whenUnavailable:'no'}]})),eff('go','ok',{cnt:add(n('cnt'),i(1))}),claim({kind:'invariant',assert:op('lt',n('cnt'),i(want))})]
/** 車要在路上才收得了；上路是外面發生的，反例裡外面可以什麼都不做。每一輛都保證會收，done 收了才變成是。 */
const road=[L('car',{free:{take:'busy'},busy:{give:'free'}}),N('done',B,{initial:false,...sys}),O('park',[],bad('no'),ok('ok',['done'],{events:[{lifecycleId:'car',event:'give',whenUnavailable:'no'}]})),eff('park','ok',{done:bo(true)}),must('park',{each:[{lifecycleId:'car'}]}),ev(n('done'))]
/** close 保證 1 小時內會做，沒列是哪一個帳號：一直關別的帳號，這一個就可以開著超過 2 小時。 */
const openLong=[N('acc',T),N('now',{type:'instant'},{outside:'increasing'}),N('mark',{type:'instant',optional:true},{initial:null,...acc}),O('open',['acc','now'],bad('no'),ok('ok',['mark'])),cond('open','no','shut',not(op('isPresent',n('mark')))),eff('open','ok',{mark:n('now')}),O('close',['acc'],bad('no'),ok('ok',['mark'])),cond('close','no','opened',op('isPresent',n('mark'))),eff('close','ok',{mark:{absent:true}}),must('close',{within:'PT1H'}),claim(reach(op('all',op('isPresent',n('mark')),op('gte',n('now'),add(n('mark'),{literal:{type:'duration',value:'PT2H'}})))))]
const listed=[{lifecycleId:'job'}],created={problems:['each_created']}
const Q=[
 // §1.1：由操作建立的主體，名字是識別值；一開始就有的不算；這次呼叫的參數照舊要不同
 ['fresh：帳號一開始就有，挑到和它同名的','§1.1',ids(false,reach(op('all',n('on'),did('open',{id:n('acc')})),{for:['acc']})),'成立'],
 ['fresh：帳號由操作建立，建立之後挑不到同名的','§1.1',ids(true,reach(op('all',n('on'),did('open',{id:n('acc')})),{for:['acc']})),'不成立'],
 ['fresh：這次呼叫的參數指的帳號，挑不到同名的','§1.1',ids(false,reach(did('open',{acc:n('acc'),id:n('acc')}),{for:['acc']}),['acc']),'不成立'],
 // §5.1：只直接和不會變的數比，每一段都試到了
 ['數字參數：和寫死的數比','§5.1',never(),'不成立'],
 ['數字參數：和設定比','§5.1',never({a:n('amount'),more:[N('lim',Nat,{initial:'9'}),cond('set','big','plim',op('gt',n('amount'),n('lim')))]}),'不成立'],
 // 沒有值拿去比是求不出值，所以可能成功（§1.5）
 ['數字參數：選填的，沒有值的時候不知道','§5.1',never({type:{...Nat,optional:true}}),'沒有查完'],
 ['數字參數：選填的，先問有沒有值再比','§5.1',never({a:n('amount'),type:{...Nat,optional:true},more:[cond('set','small','has',op('isPresent',n('amount')))]}),'不成立'],
 ['數字參數：選填的，先問有沒有值，另外存起來','§5.1',never({type:{...Nat,optional:true},changes:['kept'],set:{kept:n('amount')},more:[N('kept',{...Nat,optional:true},{initial:null,...sys}),cond('set','small','has',op('isPresent',n('amount')))],c:reach(op('all',n('z'),op('isPresent',n('kept'))))}),'沒有查完'],
 ['數字參數：決策表的格子','§5.1',table,'不成立'],
 ['數字參數：存進主張讀到的名詞','§5.1',plus([eff('note','ok',{w:n('amount')}),cond('note','no','cap',op('lte',n('amount'),i(40)))]),'沒有查完'],
 ['數字參數：拿去算','§5.1',never({a:add(n('amount'),i(1))}),'沒有查完'],
 ['數字參數：和設定加一比','§5.1',never({more:[N('lim',Nat,{initial:'9'}),cond('set','big','plim',op('gt',n('amount'),add(n('lim'),i(1))))]}),'沒有查完'],
 ['數字參數：和另一個參數比','§5.1',never({params:['amount','other'],more:[N('other',Nat),cond('set','big','po',op('gt',n('amount'),n('other')))]}),'沒有查完'],
 ['數字參數：和會變的數比','§5.1',never({more:[N('w',Nat,{initial:'0',...sys}),O('inc',[],bad('no'),ok('ok',['w'])),cond('inc','no','few',op('lt',n('w'),i(2))),eff('inc','ok',{w:add(n('w'),i(1))}),cond('set','big','pw',op('gt',n('amount'),n('w')))]}),'沒有查完'],
 ['數字參數：和清單的筆數比','§5.1',never({more:[N('log',{type:'list',maxItems:1,fields:{a:B}},{initial:[],...sys}),O('inc',[],bad('no'),ok('ok',['log'])),cond('inc','no','few',op('lt',{op:'count',list:'log',as:'r'},i(1))),eff('inc','ok',{log:{edit:{add:[{record:{a:bo(true)}}]}}}),cond('set','big','pw',op('gt',n('amount'),{op:'count',list:'log',as:'r'}))]}),'沒有查完'],
 ['數字參數：happens 的 with 讀到','§5.1',never({c:reach(op('all',n('z'),did('set',{amount:i(4)})))}),'沒有查完'],
 ['數字參數：each 列了','§5.1',never({more:[R([{operationId:'set',kind:'mustRun',each:['amount']}],{effects:[]})]}),'沒有查完'],
 ['挑的數字：不適用','§5.1',[N('amount',Nat),N('z',B,{initial:false,...sys}),O('set',[],bad('no'),ok('ok',['z'],{choices:[{noun:'amount'}]})),R([{operationId:'set',kind:'choice',outcome:'ok',predicate:'p5'}],{predicates:{p5:{predicate:op('all',op('gte',n('amount'),i(5)),op('lte',n('amount'),i(3)))}}}),eff('set','ok',{z:bo(true)}),claim(reach(n('z')))],'沒有查完'],
 ['挑的數字：限制互相矛盾，挑不到就不知道會變成什麼','§1.5',[N('amount',Nat),N('z',B,{initial:false,...sys}),O('set',[],ok('ok',['z'],{choices:[{noun:'amount'}]})),R([{operationId:'set',kind:'choice',outcome:'ok',predicate:'p5'}],{predicates:{p5:{predicate:op('all',op('gte',n('amount'),i(5)),op('lte',n('amount'),i(3)))}}}),eff('set','ok',{z:bo(true)}),claim({kind:'invariant',assert:not(n('z'))})],'沒有查完'],
 // §5.1：名詞的值全部放進來，就不會再有別的主體
 ['個數：帳號只有 A、B，數到 3','§5.1',regs({type:'enum',values:['A','B']},3),'不成立'],
 ['個數：帳號是布林，數到 3','§5.1',regs(B,3),'不成立'],
 ['個數：帳號是 1 到 2 的整數，數到 3','§5.1',regs({type:'integer',min:'1',max:'2'},3),'不成立'],
 ['個數：帳號是文字，數到 9','§5.1',regs(T,9),'沒有查完'],
 ['個數：A、B 和另一種文字的，數到 9','§5.1',regs({type:'enum',values:['A','B']},9,[N('shop',T),L('store',{live:{}},{per:{noun:'shop'}}),O('openShop',['shop'],bad('had'),ok('ok',['cnt'],{creates:'store',whenExists:'had'})),eff('openShop','ok',{cnt:add(n('cnt'),i(1))})]),'沒有查完'],
 ['個數：同上，cnt 不超過 5（文字的那一種放得不夠）','§5.1',regs({type:'enum',values:['A','B']},9,[N('shop',T),L('store',{live:{}},{per:{noun:'shop'}}),O('openShop',['shop'],bad('had'),ok('ok',['cnt'],{creates:'store',whenExists:'had'})),eff('openShop','ok',{cnt:add(n('cnt'),i(1))})],{kind:'invariant',assert:op('lte',n('cnt'),i(5))}),'沒有查完'],
 ['個數：帳號只有 A、B，cnt 不超過 2','§5.1',regs({type:'enum',values:['A','B']},9,[],{kind:'invariant',assert:op('lte',n('cnt'),i(2))}),'成立'],
 // §5.1：保證的事超出範圍，只是不再要求它，不會變成不知道；成立時寫出沒有看的走法
 ['超出：清單一直新增，最後有一筆','§5.1',logs(ev(op('gte',many,i(1)))),'成立','系統保證會做的 note 讓 log 超出 '],
 ['超出：清單，每一刻都有保證的事沒關係','§5.1',logs(claim({kind:'invariant',assert:op('gte',many,i(0))})),'成立','系統保證會做的 note 讓 log 超出 '],
 ['超出：沒有保證的不用寫','§5.1',logs(claim({kind:'invariant',assert:op('gte',many,i(0))})).filter(x=>!x.data.anchors?.some(a=>a.kind==='mustRun')),'成立','!系統保證會做的'],
 ['超出：靠放不下才成立的，照舊沒有查完','§5.1',refund,'沒有查完'],
 ['超出：數字一直加','§5.1',nums,'成立','系統保證會做的 up 讓 cnt 超出 '],
 ['超出：車一直建立，最後派得出去','§5.1',fleet(),'成立','系統保證會做的 make 讓 car 超出 '],
 ['超出：車最多建立一次，不會超出','§3.1',fleet({lim:1}),'成立','!系統保證會做的'],
 // §3.1：正要建立的那一種，each 不用列，列了是 B 級；由參數或非 fresh 的值指出來的照原本的規則
 ['each：列了匿名的新主體','§3.1',fleet({each:true}),'寫不完整',created],
 ['each：列了 fresh 挑的新主體','§3.1',jobs('fresh',listed),'寫不完整',created],
 ['each：fresh 挑的，沒列也靠得住','§3.1',jobs('fresh'),'成立'],
 ['each：參數指出來的，可以列參數','§3.1',jobs('param',['id']),'成立'],
 ['each：參數指出來的，可以列主體','§3.1',jobs('param',listed),'成立'],
 ['each：和主張無關的保證，列錯一樣報','§3.1',[...fleet({each:true,c:claim({kind:'invariant',assert:n('x')})}),N('x',B,{initial:true})],'寫不完整',created],
 // 只數筆數、欄位沒有人讀的清單：空的和有一筆的不一樣
 ['筆數：不超過 0，會新增','§1.1',logs(claim({kind:'invariant',assert:op('lte',many,i(0))})),'不成立'],
 ['筆數：走得到 1 筆','§1.1',logs(claim(reach(op('gte',many,i(1))))),'成立'],
 ['each：條件讀到新主體的資料，沒列也靠得住','§3.1',vips(),'成立'],
 ['each：條件讀到新主體的資料，列了一樣是寫錯','§3.1',vips({each:[{lifecycleId:'account'}]}),'寫不完整',created],
 // §1.2：沒有人建立、用名詞指出來的，每一個值一開始就都在；「沒有」不是一個
 ['一開始：A、B 都在，數得到 2','§1.2',turns(AB,claim(reach(op('gte',n('cnt'),i(2))))),'成立'],
 ['一開始：A、B 都在，數不到 3','§1.2',turns(AB,claim(reach(op('gte',n('cnt'),i(3))))),'不成立'],
 ['一開始：每一個都有保證，最後數到 2','§1.2',turns(AB,ev(op('gte',n('cnt'),i(2))),{each:true}),'成立'],
 ['一開始：保證有人做，說不出是哪一個（§3.1）','§1.2',[...turns(AB,ev(op('gte',n('cnt'),i(2)))),must('turn')],'沒有查完'],
 ['一開始：A、B 都關完了，停得下來','§5.3',shut(AB),'不成立'],
 ['一開始：帳號是文字，永遠有沒關過的，一個一個輪流關','§5.3',shut(T),/* 2026-12-27 從沒有查完改成不成立：each 的參數就是指出主體的，只看「沒有放進來的主體」那一段，每一個都輪得到 */'不成立'],
 ['同上，一小時內要關：做不完','§5.1',shut(T).map(z=>z.data.anchors?.some(a=>a.kind==='mustRun')?JSON.parse(JSON.stringify(z).replace('"kind":"mustRun"','"kind":"mustRun","within":"PT1H"')):z),'沒有查完'],
 ['帳號是沒有上限的整數，一個一個輪流關','§5.3',shut({type:'integer',min:'0'}),'不成立'],
 ['帳號是沒有上限的整數，一小時內要關，問開著的那一個：做不完','§5.1',shut({type:'integer',min:'0'}).filter(z=>!z.data.expression?.claims).map(z=>z.data.anchors?.some(a=>a.kind==='mustRun')?JSON.parse(JSON.stringify(z).replace('"kind":"mustRun"','"kind":"mustRun","within":"PT1H"')):z).concat(claim({kind:'eventually',when:{state:{lifecycleId:'account'},in:['live']},assert:n('flag')})),'沒有查完'],
 ['準備沒列是哪一個帳號：別的帳號還做得到，不能停著','§3.1',[N('acc',T),N('step',{type:'integer',min:'0',max:'2'},{initial:'0',...acc}),N('one',B,{initial:false,...sys}),N('two',B,{initial:false,...sys}),O('prep',['acc'],bad('no'),ok('ok',['step'])),cond('prep','no','fresh0',op('eq',n('step'),i(0))),eff('prep','ok',{step:i(1)}),must('prep'),O('run',['acc'],bad('no'),ok('ok',['step','one','two'])),cond('run','no','ready1',op('eq',n('step'),i(1))),eff('run','ok',{step:i(2),one:bo(true),two:n('one')}),must('run',{each:['acc']}),ev(n('two'))],'沒有查完'],
 ['金額和 fresh 的票號都是整數，金額會擋住票號：仍然是限定','§5.1',[N('amount',Nat),N('z',B,{initial:false,...sys}),N('ticket',Nat),N('last',{...Nat,optional:true},{initial:null,...sys}),O('set',['amount'],bad('no'),ok('ok',['z','last'],{choices:[{noun:'ticket',fresh:true}]})),cond('set','no','none',op('all',op('gt',n('amount'),i(5)),op('lt',n('amount'),i(3)))),eff('set','ok',{z:bo(true),last:n('ticket')}),claim({kind:'reachability',assert:n('z')})],'沒有查完'],
 ['同上，參數不指出主體：永遠有沒試到的值','§5.3',[N('code',T),N('flag',B,{initial:false,...sys}),O('close',['code'],ok('ok',['flag'])),eff('close','ok',{flag:bo(false)}),must('close',{each:['code']}),ev(n('flag'))],'沒有查完'],
 ['一開始：沒放進來的還在初始狀態，做不到','§1.2',shy,'不成立'],
 ['沒放進來：一開始是多少沒寫，不能說做不到','§5.3',vipOnly(T),'沒有查完'],
 ['沒放進來：沒有名詞指出來的，也有別輛還能出發','§1.2',allGo({each:[{lifecycleId:'car'}]},4),'沒有查完'],
 ['沒放進來：同上，保證沒列是哪一輛','§1.2',allGo({},4),'沒有查完'],
 ['沒放進來：A、B 全部放進來，不受影響','§5.3',vipOnly(AB),'不成立'],
 ['沒放進來：時間點一開始寫明沒有值，做不到','§5.3',unset,'不成立'],
 ['沒放進來：外面沒有動它們，也是一種走法','§1.2',road,'不成立'],
 ['沒放進來：有期限的保證沒列主體，要真的放別的才看得到','§5.1',openLong,'成立'],
 ['沒放進來：不寫系統保證會讓它超出','§5.1',[...shut(T).slice(0,-1),claim({kind:'invariant',assert:not(n('flag'))})],'成立','!系統保證會做的'],
 ['each：選填的參數，「沒有」也算一件事','§3.1',knock(true,n('g')),'成立'],
 ['each：選填的參數，給了的也各算一件事','§3.1',knock(false,n('w')),'成立'],
 ['一開始：可以沒有的 A、B，也只有兩個','§1.2',turns({...AB,optional:true},claim(reach(op('gte',n('cnt'),i(3)))),{ask:true}),'不成立'],
 // §1.5：指出主體的參數或挑的值沒有值，真的用到那個主體才不知道
 ['沒給：沒給就拒絕','§1.5',maybe({ask:true,...sets()}),'成立'],
 ['沒給：不檢查就改它的資料','§1.5',maybe(sets()),'沒有查完'],
 ['沒給：不檢查就建立它','§1.5',maybe({outs:{creates:'account'}}),'沒有查完'],
 ['沒給：條件讀到它的資料，不知道會不會通過','§1.5',maybe({reads:true}),'沒有查完'],
 ['沒給：前面的條件已經決定了，後面讀到不知道也沒關係','§1.5',maybe({ask:true,reads:true}),'成立'],
 ['沒給：被拒絕的那一步是確定的','§1.5',maybe({ask:true,...sets(),c:claim(reach(n('w')))}),'成立'],
 ['沒給：happens 不算對帳號做的','§1.5',maybe({ask:true,...sets(),c:claim(reach(op('all',n('on'),{happens:{operationId:'go',outcome:'guest'}})))}),'不成立'],
 ['沒給：for 不問「沒有」','§1.5',maybe({ask:true,...sets(),c:claim({kind:'invariant',assert:op('isPresent',n('acc')),for:['acc']})}),'成立'],
 ['沒給：挑到「沒有」，不知道','§1.5',maybe({pick:true,...sets()}),'沒有查完'],
 ['沒給：限制要有值，挑不到「沒有」','§1.5',maybe({pick:true,limit:true,...sets()}),'成立'],
 // §2：for 列了指出主體的名詞，就從那一個存在之後開始判斷，不管有沒有讀它的資料
 ['for：帳號建立之後，挑不到同名的','§2',named(reach(same)),'不成立'],
 ['for：同上，絕對不會挑到','§2',named({kind:'absence',after:bo(true),never:same}),'成立'],
 ['for：帳號建立之前就挑過了，不算數','§2',named({kind:'eventually',assert:not(n('u'))}),'不成立'],
 ['for：帳號還沒建立時，不判斷','§2',[N('acc',T),N('u',B,{initial:false,...sys}),L('account',{live:{}},acc),O('turn',['acc'],bad('had'),ok('ok',['u'],{creates:'account',whenExists:'had'})),eff('turn','ok',{u:bo(true)}),claim({kind:'eventually',for:['acc'],assert:n('u')})],'成立'],
 ['for：帳號一開始就在，挑得到同名的','§2',named(reach(same),false),'成立'],
 // §5.1：建立從來沒有因為放滿被擋下來，碰不到門檻就是真的碰不到
 ['門檻：最多 1 輛，數不到 3','§5.1',few(1,3),'成立'],
 ['門檻：最多 2 輛，數不到 3','§5.1',few(2,3),'成立'],
 ['門檻：最多 5 輛，放不下，數不到 6 不能說','§5.1',few(5,6),'沒有查完'],
 ['門檻：最多 3 輛，數得到 3','§5.1',few(3,3),'不成立'],
 // §2：when 可以省略；從那一個存在的時刻開始判斷
 ['沒寫 when：整個系統的，一開始就要成立','§2',[N('z',B,{initial:false,...sys}),O('on',[],ok('ok',['z'])),eff('on','ok',{z:bo(true)}),claim({kind:'eventually',assert:n('z')})],'不成立'],
 ['沒寫 when：有保證就成立','§2',[N('z',B,{initial:false,...sys}),O('on',[],ok('ok',['z'])),eff('on','ok',{z:bo(true)}),must('on'),claim({kind:'eventually',assert:n('z')})],'成立'],
 // 主體還沒建立時不判斷
 ['每一輛車最後會派出去','§2',[...cars,claim({kind:'eventually',when:bo(true),assert:busy})],'成立'],
 ['每一輛車最後會派出去，沒寫 when','§2',[...cars,claim({kind:'eventually',assert:busy})],'成立'],
 ['每一輛車都還派得出去，沒寫 when','§2',[...cars,claim({kind:'recoverability',assert:busy})],'成立'],
 ['每一輛車最後會派出去，run 沒保證','§2',[...cars.filter(x=>!x.data.anchors?.some(a=>a.operationId==='run')),claim({kind:'eventually',when:bo(true),assert:busy})],'不成立'],
]
const word={holds:'成立',fails:'不成立',unfinished:'沒有查完',undeclared:'沒寫屬於誰',invalid:'寫不完整'};let wrong=0,differ=0;for(const[name,where,b,want,also]of Q){const extra=r=>!also||(also.problems?String(r.invalid?.map(p=>p.problem))===String(also.problems):also[0]==='!'?!r.limits.some(l=>l.includes(also.slice(1))):r.limits.some(l=>l.includes(also)));const r=await check(load(b),'c',{stages:true}),q=await check(load(b),'c',{stages:true,pm:false}),o=[[1,1],[2,1],[1,2],/* wide 是另外給的起點範圍，本身就算限定，所以也試不給的 */[1,1,1],[2,1,1]].map(([subjects,size,bare])=>{try{const v=truth(b,'c',{},{subjects,size,...(bare?{}:{wide:[0,3]}),...(/"increasing"|"within"/.test(JSON.stringify(b))?{tickSeconds:3600}:{})});return word[v.verdict]??v.verdict}catch(e){return'丟出 '+e.message}}),v=o.includes(want)?want:o.join('、');const mine=r.verdict===want&&q.verdict===want&&extra(r)&&extra(q);if(!mine)wrong++;if(v!==want)differ++;console.log(`${mine?'✔':'✘'} ${name} → ${want} ｜引擎 ${r.verdict}、${q.verdict}${mine?'':`（${r.why??''}；${r.limits}）`} ｜驗算 ${v===want?want:'✗ '+v} ｜${where}`)}
console.log(`${wrong?wrong+' 題不對':'全部符合'}；驗算 ${differ} 題不同`)
