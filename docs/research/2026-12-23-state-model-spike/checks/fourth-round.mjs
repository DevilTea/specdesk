// 2026-12-27 第四輪定案的小題目，答案手推：fresh 可不可以等於主體的名字（§1.1）、哪些數字參數不算「只試了幾個值」（§5.1）、名詞的值全部放進來就沒有個數的限定（§5.1）、主體還沒建立時不判斷（§2；沒寫 when 的那兩題，文字沒有說可不可以省略，這裡當成一直成立）。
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
 ['數字參數：決策表的格子','§5.1',table,'不成立'],
 ['數字參數：存進主張讀到的名詞','§5.1',plus([eff('note','ok',{w:n('amount')}),cond('note','no','cap',op('lte',n('amount'),i(40)))]),'沒有查完'],
 ['數字參數：拿去算','§5.1',never({a:add(n('amount'),i(1))}),'沒有查完'],
 ['數字參數：和另一個參數比','§5.1',never({params:['amount','other'],more:[N('other',Nat),cond('set','big','po',op('gt',n('amount'),n('other')))]}),'沒有查完'],
 ['數字參數：和會變的數比','§5.1',never({more:[N('w',Nat,{initial:'0',...sys}),O('inc',[],bad('no'),ok('ok',['w'])),cond('inc','no','few',op('lt',n('w'),i(2))),eff('inc','ok',{w:add(n('w'),i(1))}),cond('set','big','pw',op('gt',n('amount'),n('w')))]}),'沒有查完'],
 ['數字參數：和清單的筆數比','§5.1',never({more:[N('log',{type:'list',maxItems:1,fields:{a:B}},{initial:[],...sys}),O('inc',[],bad('no'),ok('ok',['log'])),cond('inc','no','few',op('lt',{op:'count',list:'log',as:'r'},i(1))),eff('inc','ok',{log:{edit:{add:[{record:{a:bo(true)}}]}}}),cond('set','big','pw',op('gt',n('amount'),{op:'count',list:'log',as:'r'}))]}),'沒有查完'],
 ['數字參數：happens 的 with 讀到','§5.1',never({c:reach(op('all',n('z'),did('set',{amount:i(4)})))}),'沒有查完'],
 ['數字參數：each 列了','§5.1',never({more:[R([{operationId:'set',kind:'mustRun',each:['amount']}],{effects:[]})]}),'沒有查完'],
 ['挑的數字：不適用','§5.1',[N('amount',Nat),N('z',B,{initial:false,...sys}),O('set',[],bad('no'),ok('ok',['z'],{choices:[{noun:'amount'}]})),R([{operationId:'set',kind:'choice',outcome:'ok',predicate:'p5'}],{predicates:{p5:{predicate:op('all',op('gte',n('amount'),i(5)),op('lte',n('amount'),i(3)))}}}),eff('set','ok',{z:bo(true)}),claim(reach(n('z')))],'沒有查完'],
 // §5.1：名詞的值全部放進來，就不會再有別的主體
 ['個數：帳號只有 A、B，數到 3','§5.1',regs({type:'enum',values:['A','B']},3),'不成立'],
 ['個數：帳號是布林，數到 3','§5.1',regs(B,3),'不成立'],
 ['個數：帳號是 1 到 2 的整數，數到 3','§5.1',regs({type:'integer',min:'1',max:'2'},3),'不成立'],
 ['個數：帳號是文字，數到 9','§5.1',regs(T,9),'沒有查完'],
 ['個數：A、B 和另一種文字的，數到 9','§5.1',regs({type:'enum',values:['A','B']},9,[N('shop',T),L('store',{live:{}},{per:{noun:'shop'}}),O('openShop',['shop'],bad('had'),ok('ok',['cnt'],{creates:'store',whenExists:'had'})),eff('openShop','ok',{cnt:add(n('cnt'),i(1))})]),'沒有查完'],
 ['個數：同上，cnt 不超過 5（文字的那一種放得不夠）','§5.1',regs({type:'enum',values:['A','B']},9,[N('shop',T),L('store',{live:{}},{per:{noun:'shop'}}),O('openShop',['shop'],bad('had'),ok('ok',['cnt'],{creates:'store',whenExists:'had'})),eff('openShop','ok',{cnt:add(n('cnt'),i(1))})],{kind:'invariant',assert:op('lte',n('cnt'),i(5))}),'沒有查完'],
 ['個數：帳號只有 A、B，cnt 不超過 2','§5.1',regs({type:'enum',values:['A','B']},9,[],{kind:'invariant',assert:op('lte',n('cnt'),i(2))}),'成立'],
 // §2：從那一個存在的時刻開始判斷，沒寫 when 也一樣
 ['每一輛車最後會派出去','§2',[...cars,claim({kind:'eventually',when:bo(true),assert:busy})],'成立'],
 ['每一輛車最後會派出去，沒寫 when','§2',[...cars,claim({kind:'eventually',assert:busy})],'成立'],
 ['每一輛車都還派得出去，沒寫 when','§2',[...cars,claim({kind:'recoverability',assert:busy})],'成立'],
 ['每一輛車最後會派出去，run 沒保證','§2',[...cars.filter(x=>!x.data.anchors?.some(a=>a.operationId==='run')),claim({kind:'eventually',when:bo(true),assert:busy})],'不成立'],
]
const word={holds:'成立',fails:'不成立',unfinished:'沒有查完',undeclared:'沒寫屬於誰',invalid:'寫不完整'};let wrong=0,differ=0;for(const[name,where,b,want]of Q){const r=await check(load(b),'c',{stages:true}),q=await check(load(b),'c',{stages:true,pm:false}),o=[1,2].map(subjects=>{try{const v=truth(b,'c',{},{subjects,size:1});return word[v.verdict]??v.verdict}catch(e){return'丟出 '+e.message}}),v=o.includes(want)?want:o.join('、');const mine=r.verdict===want&&q.verdict===want;if(!mine)wrong++;if(v!==want)differ++;console.log(`${mine?'✔':'✘'} ${name} → ${want} ｜引擎 ${r.verdict}、${q.verdict}${mine?'':`（${r.why??''}；${r.limits}）`} ｜驗算 ${v===want?want:'✗ '+v} ｜${where}`)}
console.log(`${wrong?wrong+' 題不對':'全部符合'}；驗算 ${differ} 題不同`)
