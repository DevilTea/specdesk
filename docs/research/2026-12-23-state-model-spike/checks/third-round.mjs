// 2026-12-27 第三輪定案的小題目，答案手推：沒有人做事可以花 0 秒（§1.3）、看到不知道就不確定（§1.5）、少放一個主體要剛好相等過（§5.1）、證據列出篩掉的做不完的保證（§6）。
import { load, check } from '../engine/model.mjs'; import { truth } from '../oracle/oracle.mjs'
const n=noun=>({noun}),op=(o,...args)=>({op:o,args}),not=x=>op('not',x),i=v=>({literal:{type:'integer',value:String(v)}}),bo=v=>({literal:{type:'boolean',value:v}}),hour={literal:{type:'duration',value:'PT1H'}},B={type:'boolean'},T={type:'text'},Nat={type:'integer',min:'0'},At={type:'instant'},sys={per:'system'}
const N=(key,type,x={})=>({kind:'noun',data:{key,type,...x}}),O=(key,params,...outcomes)=>({kind:'operation',data:{key,params,outcomes}}),ok=(key,changes=[],x={})=>({key,kind:'success',changes,...x}),bad=(key,x={})=>({key,kind:'failure',changes:[],...x}),R=(anchors,expression)=>({kind:'rule',data:{anchors,...(expression?{expression}:{})}}),eff=(o,q,set)=>R([{operationId:o,kind:'effect',outcome:q}],{effects:[{outcome:q,set}]}),cond=(o,q,name,p)=>R([{operationId:o,kind:'condition',outcome:q,predicate:name}],{predicates:{[name]:{predicate:p}}}),claim=c=>({kind:'rule',data:{expression:{claims:{c}}}}),did=(operationId,outcome)=>({happens:{operationId,...(outcome?{outcome}:{})}})
/** a 要現在 ≥ since＋1 小時才做得到；reset 一小時內保證會做，所以 a 做得到的那一刻，時間被期限擋住。b 和 a、reset 無關。 */
const blocked=(c,b)=>[N('now',At,{outside:'increasing'}),N('since',At,{initial:'2026-01-01T00:00:00Z',...sys}),N('x',B,{initial:false,...sys}),N('z',B,{initial:false,...sys}),O('a',[],bad('early'),ok('ok',['x'])),cond('a','early','due',op('gte',n('now'),op('add',n('since'),hour))),eff('a','ok',{x:bo(true)}),O('reset',[],ok('ok',['x','since'])),eff('reset','ok',{x:bo(false),since:n('now')}),R([{operationId:'reset',kind:'mustRun',within:'PT1H'}]),...(b?[N('y',B,{initial:false,...sys}),O('b',[],ok('ok',['y'])),eff('b','ok',{y:bo(true)})]:[]),claim({...c,assume:op('eq',n('now'),n('since'))})]
const still=op('all',n('x'),not(did('a'))),five=[
 ['invariant：x 是的時候，剛做的一定是 a',{kind:'invariant',assert:op('any',did('a'),not(n('x')))},'不成立'],
 ['absence：不會 x 是、剛做的又不是 a',{kind:'absence',after:not(n('x')),never:still},'不成立'],
 ['reachability：走得到 x 是、剛做的又不是 a',{kind:'reachability',assert:still},'成立'],
 ['recoverability：一定還有路走到那裡',{kind:'recoverability',when:not(n('x')),assert:still},'成立'],
 ['eventually 的 when 是那裡，之後 z 一直是否',{kind:'eventually',when:still,assert:n('z')},'不成立'],
 // 做完 a 之後一定要 reset 時間才走得動，之後 x 是否；時間要一直往前，不能停在 0 秒的那一步
 ['eventually：x 是之後一定會變成否',{kind:'eventually',when:n('x'),assert:not(n('x'))},'成立'],
]
/** go 有兩個結果：no（什麼都不改）和 ok（x 變成是）。ext 不知道，off 一直是否，on 一直是是。 */
const E=[N('x',B,{initial:false,...sys}),N('ext',B,{definedBy:{external:true}}),N('off',B,{initial:false}),N('on',B,{initial:true})],go=(rules,c,outs=[bad('no'),ok('ok',['x'])])=>[...E,O('go',[],...outs),eff('go','ok',{x:bo(true)}),...rules,claim(c)],reach=x=>({kind:'reachability',assert:x}),table=(inputs,rules)=>({kind:'rule',data:{anchors:[{operationId:'go',kind:'condition'}],decisionTable:{key:'t',inputs,outputs:[{key:'result',type:{outcome:true}}],hitPolicy:'unique',rules:rules.map(([when,result],k)=>({key:'r'+k,when,then:{result}}))}}}),two=[bad('first'),bad('second'),ok('ok',['x'])]
/** 車由 make 建立；run 把一輛閒著的車派出去，out 加一，每一輛只能派一次。幾輛在外面，要真的放那麼多輛才看得到。 */
const cars=most=>[{kind:'lifecycle',data:{key:'car',initial:'idle',states:{idle:{on:{go:'busy'}},busy:{on:{}}}}},N('out',Nat,{initial:'0',...sys}),O('make',[],ok('ok',[],{creates:'car'})),O('run',[],bad('no'),ok('ok',['out'],{events:[{lifecycleId:'car',event:'go',whenUnavailable:'no'}]})),eff('run','ok',{out:op('add',n('out'),i(1))}),claim({kind:'invariant',assert:op('lte',n('out'),i(most))})]
export const cases=[
 ...five.flatMap(([t,c,want])=>[[t,blocked(c),want],[t+'，另外有 b',blocked(c,true),want]]),
 ['兩個條件給同一個失敗，一個確定不通過、一個不知道：不確定',go([cond('go','no','p1',n('off')),cond('go','no','p2',n('ext'))],reach(did('go','no'))),'沒有查完'],
 ['同上，不知道的寫在前面',go([cond('go','no','p1',n('ext')),cond('go','no','p2',n('off'))],reach(did('go','no'))),'沒有查完'],
 ['對照：兩個都知道',go([cond('go','no','p1',n('off')),cond('go','no','p2',n('on'))],reach(did('go','no'))),'成立'],
 ['後面的結果的條件不知道，前面的已經確定選到',go([cond('go','first','p1',n('off')),cond('go','second','p2',n('ext'))],reach(did('go','first')),two),'成立'],
 ['前面的結果的條件不知道',go([cond('go','first','p1',n('ext')),cond('go','second','p2',n('off'))],reach(did('go','second')),two),'沒有查完'],
 ['決策表：前面的格子對不上，後面不知道的不看',go([table(['off','ext'],[[{off:false},'no'],[{off:true,ext:true},'ok']])],reach(did('go','no'))),'成立'],
 ['決策表：同樣兩列，inputs 先寫不知道的那一格',go([table(['ext','off'],[[{off:false},'no'],[{off:true,ext:true},'ok']])],reach(did('go','no'))),'沒有查完'],
 ['決策表：一列確定對上，另一列給同一個結果、讀到不知道',go([table(['off','ext'],[[{off:false},'no'],[{off:false,ext:true},'no'],[{off:true},'ok']])],reach(did('go','no'))),'沒有查完'],
 ['決策表只有一種結果，也只靠不知道的格子對上',go([table(['ext'],[[{ext:true},'ok'],[{ext:false},'ok']])],reach(n('x'))),'沒有查完'],
 ['決策表選到的在後面，前面的條件已經確定不通過',go([cond('go','first','p1',n('off')),table(['ext'],[[{ext:true},'second'],[{ext:false},'ok']])],reach(did('go','first')),two),'成立'],
 ['在外面的車最多 1 輛',cars(1),'不成立'],['在外面的車最多 2 輛',cars(2),'不成立'],['在外面的車最多 3 輛：放 2 輛沒有剛好相等過，車由操作建立也一樣，不能說成立',cars(3),'沒有查完'],['在外面的車最多 5 輛：同上',cars(5),'沒有查完'],
]
/** 帳號只有 A、B 兩個；register 建立一個，cnt 加一，每一個帳號只能建立一次，所以 cnt 最多 2。隨機對照 91463 找到的。 */
const acct=(c,{pick,must,limit,fresh}={})=>[N('acc',{type:'enum',values:['A','B']}),{kind:'lifecycle',data:{key:'account',initial:'active',states:{active:{on:{}}},per:{noun:'acc'}}},N('cnt',Nat,{initial:'0',...sys}),O('register',pick?[]:['acc'],bad('taken'),ok('ok',['cnt'],{creates:'account',...(fresh?{}:{whenExists:'taken'}),...(pick?{choices:[{noun:'acc',...(fresh?{fresh:true}:{})}]}:{})})),eff('register','ok',{cnt:op('add',n('cnt'),i(1))}),...(must?[R([{operationId:'register',kind:'mustRun',...(must==='each'?{each:['acc']}:{})}])]:[]),...(limit?[R([{operationId:'register',kind:'choice',outcome:'ok',predicate:'notB'}],{predicates:{notB:{predicate:op('neq',n('acc'),{literal:{type:'enum',value:'B'}})}}})]:[]),claim(c)],reached=k=>({kind:'eventually',assert:op('gte',n('cnt'),i(k))}),can=k=>({kind:'recoverability',assert:op('gte',n('cnt'),i(k))})
const named=[['帳號由系統挑全新的，只有兩個：第三次挑不到，之後什麼都不知道',acct({kind:'invariant',assert:op('lte',n('cnt'),i(2))},{pick:true,fresh:true}),['沒有查完']],...['param','pick'].flatMap(how=>[[`帳號由${how==='pick'?'系統挑':'參數給'}，保證會一直建立：最後一定到 2`,acct(reached(2),{pick:how==='pick',must:true}),['成立']],[`同上，到不了 3`,acct(reached(3),{pick:how==='pick',must:true}),['不成立','沒有查完']],[`同上，沒有路到 3`,acct(can(3),{pick:how==='pick'}),['不成立','沒有查完']]]),['每一個帳號各自保證：到不了 3',acct(reached(3),{must:'each'}),['不成立','沒有查完']],['只挑得到 A：到不了 2',acct(reached(2),{pick:true,must:true,limit:true}),['不成立','沒有查完']]]
/** 主張只看 x，remind 篩掉；證據要不要寫 remind 可能做不完。 */
const spec=(type,each,x={})=>[N('now',At,{outside:'increasing'}),N('x',B,{initial:false,...sys}),N('y',B,{initial:false,...sys}),N('who',type),O('go',[],ok('ok',['x'])),eff('go','ok',{x:bo(true)}),O('remind',['who'],ok('ok',['y'])),eff('remind','ok',{y:bo(true)}),R([{operationId:'remind',kind:'mustRun',within:'PT1H',...(each?{each:['who']}:{}),...x}]),claim(reach(n('x')))]
const evidence=[['每一個人一小時內都要提醒：人有無限多個',spec(T,true),true],['型別只有兩個值',spec({type:'enum',values:['a','b']},true),false],['沒有寫 each：提醒一個人就算',spec(T,false),false],['沒有期限：可以慢慢做完',spec(T,true,{within:undefined}),false]]
const V={holds:'成立',fails:'不成立',unfinished:'沒有查完',undeclared:'沒有寫屬於誰'};let wrong=0
if(process.argv[1].endsWith('third-round.mjs')){for(const[t,b,want]of cases){const r=[];let last;for(const pm of[false,true]){last=await check(load(b),'c',{pm,stages:true});r.push(last.undeclared?'沒有寫屬於誰':last.verdict)}let o;try{o=V[truth(b,'c',{},{size:1,wide:[0,3],subjects:3,...(b.some(z=>z.data.key==='now')?{tickSeconds:1800}:{})}).verdict]}catch(e){o='丟出 '+e.message}const good=r.every(v=>v===want);if(!good)wrong++;console.log(good?'✔':'✘',t,'→',want,'｜引擎',r.join('、'),good?'':(last.why??'')+' '+last.limits.join('；'),'｜驗算',o)}
 for(const[t,b,want]of named){const r=[];for(const pm of[false,true])r.push((await check(load(b),'c',{pm,stages:true})).verdict);const good=r.every(v=>want.includes(v));if(!good)wrong++;console.log(good?'✔':'✘',t,'→',want.join('或'),'｜引擎',r.join('、'),'｜驗算',V[truth(b,'c',{},{size:1,wide:[0,3],subjects:2}).verdict])}
 for(const[t,b,want]of evidence){const r=await check(load(b),'c',{stages:true}),got=/永遠做不完的保證：remind/.test(r.said);if(got!==want||r.verdict!=='成立')wrong++;console.log(got===want&&r.verdict==='成立'?'✔':'✘','證據：'+t,'→',want?'要寫':'不用寫','｜',r.verdict,r.said)}
 console.log(wrong?`${wrong} 題不對`:'全部符合')}
