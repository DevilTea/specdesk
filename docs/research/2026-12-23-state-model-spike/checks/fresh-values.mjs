// `fresh` 要和哪些值不同（§1.1）、把值用掉的操作算不算相關（§6 第 8 點）、編號不會重複的提醒（§5.3）。答案照文字手推。
import{load,check}from'../engine/model.mjs';import{truth}from'../oracle/oracle.mjs';
const n=x=>({noun:x}),lit=(t,v)=>({literal:{type:t,value:v}}),op=(o,...a)=>({op:o,args:a}),not=a=>op('not',a);const E=(...v)=>({type:'enum',values:v}),B={type:'boolean'},I={type:'integer',min:'1',max:'1'};
const N=(key,type,x={})=>({kind:'noun',data:{key,type,...x}}),F=k=>N(k,B,{initial:false,per:'system'});
/** 每個操作只做得到一次（自己的旗標）；主張一定成立，除非走到不知道 */
const O=(key,flag,{params=[],pick=[],creates,set={}})=>[{kind:'operation',data:{key,params,outcomes:[{key:'no',kind:'failure',changes:[]},{key:'ok',kind:'success',changes:[flag,...Object.keys(set)],...(pick.length?{choices:pick}:{}),...(creates?{creates}:{})}]}},{kind:'rule',data:{anchors:[{operationId:key,kind:'condition',outcome:'no',predicate:'p'+key},{operationId:key,kind:'effect',outcome:'ok'}],expression:{effects:[{outcome:'ok',set:{[flag]:lit('boolean',true),...set}}],predicates:{['p'+key]:{predicate:not(n(flag))}}}}}];
const C=(...f)=>({kind:'rule',data:{expression:{claims:{c:{kind:'invariant',assert:op('all',...f.map(k=>op('any',n(k),not(n(k)))))}}}}});
const fr=x=>({noun:x,fresh:true}),L={kind:'lifecycle',data:{key:'account',initial:'active',states:{active:{on:{}}},per:{noun:'acc'}}};
const add=(l,id)=>({[l]:{edit:{add:[{record:{id:n(id)}}]}}}),rem=(l,id)=>({[l]:{edit:{remove:{as:'j',where:op('eq',{field:'id',of:'j'},n(id))}}}}),list=t=>N('jobs',{type:'list',identity:'id',fields:{id:t}},{initial:[],per:'system'});
const A=E('A'),AB=E('A','B'),I9={type:'integer',min:'1',max:'9'},Id={type:'integer',min:'1'},X={type:'text'},opt=t=>({...t,optional:true}),keep=(k,t)=>N(k,opt(t),{initial:null,per:'system'});
const say=(kind,assert)=>({kind:'rule',data:{expression:{claims:{c:{kind,assert}}}}}),G=(...x)=>[F('f'),F('g'),...x],u=(set={},pick=[fr('x')],params=[])=>O('u','f',{pick,set,params}),v=x=>O('v','g',x);
/** 不受限制、可以一直做的操作 */
const free=(key,{params=[],pick,set})=>[{kind:'operation',data:{key,params,outcomes:[{key:'ok',kind:'success',changes:Object.keys(set),...(pick?{choices:pick}:{})}]}},{kind:'rule',data:{anchors:[{operationId:key,kind:'effect',outcome:'ok'}],expression:{effects:[{outcome:'ok',set}]}}}];
const both=(a,b)=>op('all',op('isPresent',n(a)),op('isPresent',n(b)),op('eq',n(a),n(b))),apart=(a,b)=>say('invariant',not(both(a,b)));
const rowsOf=N('jobs',{type:'list',identity:'id',fields:{id:A,who:opt(A)}},{initial:[],per:'system'}),who=x=>({jobs:{edit:{change:{as:'j',where:lit('boolean',true),set:{who:x}}}}}),addRow={jobs:{edit:{add:[{record:{id:n('y'),who:{absent:true}}}]}}};
const ref={type:'ref',list:'jobs'},cntUp=[N('cnt',Id,{initial:'1',per:'system'}),...free('tick',{set:{cnt:op('add',n('cnt'),lit('integer','1'))}})],one=say('reachability',op('all',op('isPresent',n('m')),op('lt',n('m'),lit('integer','2'))));
const Id2={type:'integer',min:'2'},i1=v=>lit('integer',String(v)),oid=(t,bad)=>[N('x',t),keep('m',t),...free('a',{pick:[fr('x')],set:{m:n('x')}}),say('invariant',not(op('all',op('isPresent',n('m')),bad)))];
/** 房間 v 間，book 用 fresh 挑一間加進 rows；most 是條件寫的最多幾筆 */
const book=(v,most,max)=>[N('room',E(...'ABCDEFGHI'.slice(0,v))),N('rows',{type:'list',identity:'id',...(max?{maxItems:max}:{}),fields:{id:E(...'ABCDEFGHI'.slice(0,v))}},{initial:[],per:'system'}),F('f'),{kind:'operation',data:{key:'book',params:[],outcomes:[{key:'full',kind:'failure',changes:[]},{key:'ok',kind:'success',changes:['rows','f'],choices:[fr('room')]}]}},{kind:'rule',data:{anchors:[...(most?[{operationId:'book',kind:'condition',outcome:'full',predicate:'few'}]:[]),{operationId:'book',kind:'effect',outcome:'ok'}],expression:{predicates:{few:{predicate:op('lt',{op:'count',list:'rows',as:'r'},lit('integer',String(most??1)))}},effects:[{outcome:'ok',set:{f:lit('boolean',true),...add('rows','room')}}]}}},C('f')];
/** 每輛車只能占一間 */
const park=v=>[{kind:'lifecycle',data:{key:'car',initial:'idle',states:{idle:{on:{go:'gone'}},gone:{on:{}}}}},N('room',E(...'ABCDEFGHI'.slice(0,v))),N('mine',opt(E(...'ABCDEFGHI'.slice(0,v))),{initial:null,per:{lifecycleId:'car'}}),{kind:'operation',data:{key:'go',params:[],outcomes:[{key:'no',kind:'failure',changes:[]},{key:'ok',kind:'success',changes:['mine'],choices:[fr('room')],events:[{lifecycleId:'car',event:'go',whenUnavailable:'no'}]}]}},{kind:'rule',data:{anchors:[{operationId:'go',kind:'effect',outcome:'ok'}],expression:{effects:[{outcome:'ok',set:{mine:n('room')}}]}}},say('invariant',op('any',op('isPresent',n('mine')),{state:{lifecycleId:'car'},in:['idle']}))];
/** u 用 fresh 挑 x，只做一次；v 只做一次。主張讀到兩個旗標，一定成立，除非走得到「不知道會變成什麼」。 */
const CAR={kind:'lifecycle',data:{key:'car',initial:'idle',states:{idle:{on:{}}}}};
const Q=[
 ['只有 u 挑，一個值夠用','§1.1',G(N('x',A),...u(),C('f')),'成立'],
 ['v 也用 fresh 挑 x：不夠用','§1.1',G(N('x',A),...u(),...v({pick:[fr('x')]}),C('f','g')),'沒有查完'],
 ['v 用 fresh 挑沒有關係的 y，值寫得一樣','§1.1',G(N('x',A),N('y',A),...u(),...v({pick:[fr('y')]}),C('f','g')),'成立'],
 ['整數也一樣','§1.1',G(N('x',I),N('y',I),...u(),...v({pick:[fr('y')]}),C('f','g')),'成立'],
 ['v 挑 x，不是 fresh：不算用過','§1.1',G(N('x',A),...u(),...v({pick:[{noun:'x'}]}),C('f','g')),'成立'],
 ['v 只把 x 當參數：不算用過','§1.1',G(N('x',A),...u(),...v({params:['x']}),C('f','g')),'成立'],
 ['u 自己的參數就是 x 那一組的','§1.1',G(N('x',A),keep('m',A),N('y',A),...u({},[fr('x')],['y']),...v({params:['x'],set:{m:n('x')}}),...free('w',{params:['y'],set:{m:n('y')}}),C('f')),'沒有查完'],
 ['u 的參數 y 沒有存進同一處：不擋','§1.1',G(N('x',A),N('y',A),...u({},[fr('x')],['y']),C('f')),'成立'],
 ['v 用參數建立帳號，u 挑帳號','§1.1',G(N('acc',A),L,...u({},[fr('acc')]),...v({params:['acc'],creates:'account'}),C('f','g')),'沒有查完'],
 ['v 用參數建立帳號，u 挑沒有關係的 x','§1.1',G(N('acc',A),N('x',A),L,...u(),...v({params:['acc'],creates:'account'}),C('f','g')),'成立'],
 ['v 把參數 x 加進清單','§1.1',G(N('x',A),list(A),...u(),...v({params:['x'],set:add('jobs','x')}),C('f','g')),'沒有查完'],
 ['v 把沒有關係的 y 加進清單','§1.1',G(N('x',A),N('y',A),list(A),...u(),...v({params:['y'],set:add('jobs','y')}),C('f','g')),'成立'],
 ['v 把 x 記在某一台車上，主張沒有問車','§1.1',G(N('x',A),CAR,N('mark',opt(A),{initial:null,per:{lifecycleId:'car'}}),...u(),...v({params:['x'],set:{mark:n('x')}}),C('f','g')),'沒有查完'],
 ['v 把沒有關係的 y 記在某一台車上','§1.1',G(N('x',A),N('y',A),CAR,N('mark',opt(A),{initial:null,per:{lifecycleId:'car'}}),...u(),...v({params:['y'],set:{mark:n('y')}}),C('f','g')),'成立'],
 ['x、y 都加進同一份清單：同一組','§1.1',G(N('x',A),N('y',A),list(A),...u(add('jobs','x')),...v({pick:[fr('y')],set:add('jobs','y')}),C('f','g')),'沒有查完'],
 ['v 把參數 x 存進 m','§1.1',G(N('x',A),keep('m',A),...u(),...v({params:['x'],set:{m:n('x')}}),C('f','g')),'沒有查完'],
 ['v 把沒有關係的 y 存進 m','§1.1',G(N('x',A),N('y',A),keep('m',A),...u(),...v({params:['y'],set:{m:n('y')}}),C('f','g')),'成立'],
 ['經過清單的欄位流過去：y 進編號欄位，編號抄進 who，x 也存進 who','§1.1',G(N('x',A),N('y',A),rowsOf,...u(who(n('x'))),...v({params:['y'],set:addRow}),...free('copy',{set:who({field:'id',of:'j'})}),C('f','g')),'沒有查完'],
 ['同上，沒有抄的那一步：不是同一組','§1.1',G(N('x',A),N('y',A),rowsOf,...u(who(n('x'))),...v({params:['y'],set:addRow}),C('f','g')),'成立'],
 ['同一個結果挑 x 和 y，存進同一份清單','§1.1',G(N('x',A),N('y',A),list(A),...u(add('jobs','x'),[fr('x'),fr('y')]),...v({params:['y'],set:add('jobs','y')}),C('f')),'沒有查完'],
 ['同一個結果挑 x 和 y，沒有關係','§1.1',G(N('x',A),N('y',A),...u({},[fr('x'),fr('y')]),C('f')),'成立'],
 ['主張問會不會挑到 A：寫出來的值可以挑','§1.1',[N('x',AB),keep('m',AB),F('f'),...u({m:n('x')}),say('reachability',op('all',op('isPresent',n('m')),op('eq',n('m'),lit('enum','A'))))],'成立'],
 ['桌號和樓層永遠不同：挑到同一個數就是反例','§1.1',[N('x',I9),N('y',I9),keep('table',I9),keep('floor',I9),...free('seat',{pick:[fr('x')],set:{table:n('x')}}),...free('go',{params:['y'],set:{floor:n('y')}}),apart('table','floor')],'不成立'],
 ['同上，兩個都用 fresh 挑','§1.1',[N('x',I9),N('y',I9),keep('table',I9),keep('floor',I9),...free('seat',{pick:[fr('x')],set:{table:n('x')}}),...free('go',{pick:[fr('y')],set:{floor:n('y')}}),apart('table','floor')],'不成立'],
 ['條件比過，沒有存進去：不連','§1.1',[N('x',I9),N('y',I9),keep('table',I9),keep('floor',I9),F('f'),...free('seat',{pick:[fr('x')],set:{table:n('x')}}),{kind:'operation',data:{key:'go',params:['y'],outcomes:[{key:'no',kind:'failure',changes:[]},{key:'ok',kind:'success',changes:['floor']}]}},{kind:'rule',data:{anchors:[{operationId:'go',kind:'condition',outcome:'no',predicate:'q'},{operationId:'go',kind:'effect',outcome:'ok'}],expression:{effects:[{outcome:'ok',set:{floor:n('y')}}],predicates:{q:{predicate:not(op('all',op('isPresent',n('table')),op('eq',n('y'),n('table'))))}}}}},apart('table','floor')],'不成立'],
 ['先用參數加一筆再刪掉，值可以再挑','§1.1',[N('x',A),list(A),F('g'),F('h'),F('f'),...v({params:['x'],set:add('jobs','x')}),...O('del','h',{params:['x'],set:rem('jobs','x')}),...u(),say('reachability',op('all',n('g'),n('f')))],'成立'],
 ['先用 fresh 挑過再刪掉，還是用過了','§1.1',[N('x',A),list(A),F('g'),F('h'),F('f'),...v({pick:[fr('x')],set:add('jobs','x')}),...O('del','h',{params:['x'],set:rem('jobs','x')}),...u(),say('reachability',op('all',n('g'),n('f')))],'沒有查完'],
 ['reserve 只挑同一種桌子，主張只問 open','§6',G(N('x',A),...u(),...v({pick:[fr('x')]}),C('f')),'沒有查完'],
 ['reserve 挑沒有關係的 y','§6',G(N('x',A),N('y',A),...u(),...v({pick:[fr('y')]}),C('f')),'成立'],
 ['文字用不完，reserve 不相關','§6',G(N('x',X),...u(),...v({pick:[fr('x')]}),C('f')),'成立'],
 ['v 把參數 x 加進主張沒讀的清單','§6',G(N('x',A),list(A),...u(),...v({params:['x'],set:add('jobs','x')}),C('f')),'沒有查完'],
 ['v 用參數建立帳號，主張只問 u','§6',G(N('acc',A),L,...u({},[fr('acc')]),...v({params:['acc'],creates:'account'}),C('f')),'沒有查完'],
 ['v 只把 x 當參數，主張只問 u','§6',G(N('x',A),...u(),...v({params:['x']}),C('f')),'成立'],
 ['再往下推：v 要先有 w 才做得到','§6',G(N('x',A),F('h'),...u(),...O('v','g',{pick:[fr('x')]}).map(z=>z.kind==='rule'?{...z,data:{...z.data,expression:{...z.data.expression,predicates:{pv:{predicate:op('all',not(n('g')),n('h'))}}}}}:z),...O('w','h',{}),C('f')),'沒有查完'],
 ['同上，沒有人做 w：v 永遠做不到','§6',G(N('x',A),F('h'),...u(),...O('v','g',{pick:[fr('x')]}).map(z=>z.kind==='rule'?{...z,data:{...z.data,expression:{...z.data.expression,predicates:{pv:{predicate:op('all',not(n('g')),n('h'))}}}}}:z),C('f')),'成立'],
 ['兩種沒有上限的整數編號永遠不同：成立，要提醒','§5.3',[N('x',Id),N('y',Id),keep('order',Id),keep('ticket',Id),...free('a',{pick:[fr('x')],set:{order:n('x')}}),...free('b',{pick:[fr('y')],set:{ticket:n('y')}}),apart('order','ticket')],'成立','不同的編號之間當成不會重複：order、ticket'],
 ['文字編號不提醒','§5.3',[N('x',X),N('y',X),keep('order',X),keep('ticket',X),...free('a',{pick:[fr('x')],set:{order:n('x')}}),...free('b',{pick:[fr('y')],set:{ticket:n('y')}}),apart('order','ticket')],'成立',''],
 ['同一種編號比相等不提醒','§5.3',[N('x',Id),keep('order',Id),keep('ticket',Id),...free('a',{pick:[fr('x')],set:{order:n('x')}}),...free('b',{pick:[fr('x')],set:{ticket:n('x')}}),apart('order','ticket')],'成立',''],
 ['布林有兩個值，挑兩次夠用','§1.1',G(N('x',B),...u(),...v({pick:[fr('x')]}),C('f','g')),'成立'],
 ['布林會挑完','§1.1',G(N('x',B),keep('m',B),...u(),...free('w',{pick:[fr('x')],set:{m:n('x')}}),C('f')),'沒有查完'],
 ['fresh 挑 ref，識別欄位是 enum：只有一個，挑一次夠用','§1.1',G(N('x',ref),list(A),...u(add('jobs','x')),C('f')),'成立'],
 ['同上，挑兩次','§1.1',G(N('x',ref),list(A),...u(add('jobs','x')),...v({pick:[fr('x')],set:add('jobs','x')}),C('f','g')),'沒有查完'],
 ['fresh 挑 ref，識別欄位是文字：用不完','§1.1',G(N('x',ref),list(X),...u(add('jobs','x')),...v({pick:[fr('x')],set:add('jobs','x')}),C('f','g')),'成立'],
 ['加一的 1 不擋編號 1，無關的計數器起始是 1 也不擋','§1.1',[N('x',Id),keep('m',Id),F('f'),...cntUp,...u({m:n('x')}),one],'成立'],
 ['拿編號和 1 比過：照樣挑得到 1（2026-12-27 從沒有查完改的，§1.1「不避開規格裡寫出來的值」）','§1.1',[N('x',Id),keep('m',Id),F('f'),F('g'),...cntUp,...u({m:n('x')}),...O('v','g',{}).map(z=>z.kind==='rule'?{...z,data:{...z.data,expression:{...z.data.expression,predicates:{pv:{predicate:op('all',not(n('g')),op('isPresent',n('m')),op('eq',n('m'),lit('integer','1')))}}}}}:z),say('reachability',op('all',op('isPresent',n('m')),op('lt',n('m'),lit('integer','2')),op('any',n('g'),not(n('g')))))],'成立'],
 ['同一個結果：fresh 的 x 在前，y 不是 fresh','§1.1',[N('x',X),N('y',X),keep('m',X),keep('k',X),...free('a',{pick:[fr('x'),{noun:'y'}],set:{m:n('x'),k:n('y')}}),apart('m','k')],'成立'],
 ['同一個結果：y 在前，fresh 的 x 在後','§1.1',[N('x',X),N('y',X),keep('m',X),keep('k',X),...free('a',{pick:[{noun:'y'},fr('x')],set:{m:n('x'),k:n('y')}}),apart('m','k')],'成立'],
 ['同一個結果，用得完、不同組：可以一樣','§1.1',[N('x',I9),N('y',I9),keep('m',I9),keep('k',I9),...free('a',{pick:[fr('x'),{noun:'y'}],set:{m:n('x'),k:n('y')}}),apart('m','k')],'不成立'],
 ['房間 3 間，一直訂：第四次挑不到','§5.1',book(3),'沒有查完'],
 ['房間 9 間，筆數放不到那麼多','§5.1',book(9),'沒有查完'],
 ['房間 3 間，最多訂 3 筆：剛好用完，不會再挑','§5.1',book(3,3),'成立'],
 ['房間 4 間，最多訂 2 筆：沒有被擋下來','§5.1',book(4,2),'成立'],
 ['房間 9 間，最多訂 9 筆：放不到，看不到用完','§5.1',book(9,9),'沒有查完'],
 ['房間 4 間，maxItems 是 2，條件也擋在 2：是規格寫的，不算被擋下來','§5.1',book(4,2,2),'成立'],
 ['房間 2 間，每輛車占一間：會用完','§5.1',park(2),'沒有查完'],
 ['房間 9 間，每輛車占一間：放不到那麼多車','§5.1',park(9),'沒有查完'],
 ['編號永遠不是 1：從 1 遞增的真的會是 1','§1.1',oid(Id,op('eq',n('m'),i1(1))),'不成立'],
 ['同上，型別寫 min: 2','§1.1',oid(Id2,op('eq',n('m'),i1(1))),'成立'],
 ['編號不是 0，型別沒有寫下限','§1.1',oid({type:'integer'},op('eq',n('m'),i1(0))),'不成立'],
 ['編號不是 0，型別寫 min: 1','§1.1',oid(Id,op('eq',n('m'),i1(0))),'成立'],
 ['比大小，剛好等於 3','§1.1',oid(Id,op('all',op('gte',n('m'),i1(3)),op('lte',n('m'),i1(3)))),'不成立'],
 ['同上，型別寫 min: 4','§1.1',oid({type:'integer',min:'4'},op('all',op('gte',n('m'),i1(3)),op('lte',n('m'),i1(3)))),'成立'],
 ['文字編號永遠不是 a：照舊避開','§1.1',oid(X,op('eq',n('m'),lit('text','a'))),'成立'],
 ['起始值還在資料裡：挑不到','§1.1',[N('old',Id,{initial:'1',per:'system'}),N('x',Id),keep('m',Id),...free('a',{pick:[fr('x')],set:{m:n('x')}}),...free('w',{params:['x'],set:{old:n('old')}}),say('invariant',op('any',not(op('isPresent',n('m'))),op('neq',n('m'),n('old'))))],'成立'],
 ['編號用過 1，刪掉之後不會再是 1','§1.1',[N('x',Id),keep('m',Id),keep('k',Id),...free('a',{pick:[fr('x')],set:{k:n('m'),m:n('x')}}),say('invariant',not(op('all',op('isPresent',n('m')),op('isPresent',n('k')),op('eq',n('m'),i1(1)),op('eq',n('k'),i1(1)))))],'成立'],
 ['ref 指到整數編號的清單：新的一筆也可以是 1','§1.1',[N('x',{type:'ref',list:'jobs'}),list(Id),...free('a',{pick:[fr('x')],set:add('jobs','x')}),say('invariant',not({op:'exists',list:'jobs',as:'j',where:op('eq',{field:'id',of:'j'},i1(1))}))],'不成立'],
 ['超出 maxItems，也超出檢查的筆數：不合型別','§5.1',[F('f'),N('x',X),N('jobs',{type:'list',identity:'id',maxItems:2,fields:{id:X}},{initial:[],per:'system'}),...free('a',{pick:[fr('x')],set:add('jobs','x')}),say('invariant',op('any',op('gte',{op:'count',list:'jobs',as:'j'},i1(0)),n('f')))],'沒有查完'],
 ['文字有拿來比先後，fresh 照樣不會重複','§1.1',[N('x',X),N('z',X),keep('m',X),keep('k',X),...O('a','f',{params:['z'],pick:[fr('x')],set:{k:n('m'),m:n('x')}}).map(z=>z.kind==='rule'?{...z,data:{...z.data,expression:{...z.data.expression,predicates:{pa:{predicate:op('lt',n('z'),lit('text','m'))}},effects:[{outcome:'ok',set:{k:n('m'),m:n('x')}}]}}}:z).map(z=>z.kind==='operation'?{...z,data:{...z.data,outcomes:z.data.outcomes.map(q=>({...q,changes:q.changes.filter(c=>c!=='f')}))}}:z),apart('m','k')],'成立'],
];
const word={holds:'成立',fails:'不成立',unfinished:'沒有查完'};let wrong=0,differ=0
for(const[name,where,b,want,note]of Q){const r=await check(load(b),'c',{pm:false,stages:true,size:2,maxStates:20000,maxMs:9000}),o=word[truth(b,'c',{},{subjects:2,size:2,ms:9000,maxStates:20000}).verdict],got=(r.notes??[]).find(x=>x.startsWith('不同的編號'))??'',ok=r.verdict===want&&(note===undefined||got===note);if(!ok)wrong++;if(o!==want)differ++;console.log(`${ok?o===want?' ✔':' ✗':'✘ '} ${where} ${name}：要 ${want}，引擎 ${r.verdict}${r.why?`（${r.why}）`:''}，第 ${r.stage} 段${note===undefined||got===note?'':`，提醒「${got}」`}；驗算 ${o}`)}
console.log(`${wrong?wrong+' 題不對':'全部符合'}；驗算 ${differ} 題不同`)
