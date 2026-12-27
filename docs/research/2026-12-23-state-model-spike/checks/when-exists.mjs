// 定案的三題（設計文件 §14.1，2026-12-27）：whenExists（§1.4 第 3 點）、建立主體的寫法不對（§1.2、§5.4）、只透過無關的名詞碰到別種主體（§1.3、§6）。
// 答案照文件手推。引擎的兩種求值器都要符合；驗算另外印出來，還沒跟上時會不同。
import { load, check, word, whole } from '../engine/model.mjs'; import { truth } from '../oracle/oracle.mjs'
const n=noun=>({noun}),op=(o,...args)=>({op:o,args}),i=v=>({literal:{type:'integer',value:String(v)}}),b=v=>({literal:{type:'boolean',value:v}}),st=(l,...s)=>({state:{lifecycleId:l},in:s}),hap=(o,q,w)=>({happens:{operationId:o,outcome:q,...(w?{with:w}:{})}}),V={holds:'成立',fails:'不成立',unfinished:'沒有查完',undeclared:'沒有寫屬於誰',invalid:'寫不完整'}
const N=(key,type,x={})=>({kind:'noun',data:{key,type,...x}}),Nat={type:'integer',min:'0'},O=(key,params,...outcomes)=>({kind:'operation',data:{key,params,outcomes}}),ok=(key,changes=[],x={})=>({key,kind:'success',changes,...x}),bad=(key,changes=[],x={})=>({key,kind:'failure',changes,...x}),R=(anchors,x={})=>({kind:'rule',data:{anchors,expression:x}}),life=(key,states,per)=>({kind:'lifecycle',data:{key,initial:Object.keys(states)[0],states,...(per?{per}:{})}}),claim=c=>({kind:'rule',data:{expression:{claims:{c}}}})
const cond=(o,outcome,p,x,kind='condition')=>R([{operationId:o,kind,outcome,predicate:p}],{predicates:{[p]:{predicate:x}}}),eff=(o,outcome,set)=>R([{operationId:o,kind:'effect',outcome}],{effects:[{outcome,set}]}),must=(o,x={})=>R([{operationId:o,kind:'mustRun',...x}]),inc=x=>op('add',n(x),i(1))
const acc=(type={type:'text'})=>[N('accountId',type),life('account',{active:{on:{}}},{noun:'accountId'}),N('cnt',Nat,{initial:'0',per:'system'})]
const register=({how='參數',when='taken',more={},outs=[],fx={cnt:inc('cnt')}}={})=>[O('register',how==='參數'?['accountId']:[],bad('full'),bad('taken'),...outs,ok('registered',Object.keys(fx),{creates:'account',...(when?{whenExists:when}:{}),...(how==='參數'||how==='沒寫'?{}:{choices:[{noun:'accountId',...(how==='挑新的'?{fresh:true}:{})}]}),...more})),eff('register','registered',fx)]
const lim=cond('register','full','free',op('lt',n('cnt'),i(2))),most={kind:'invariant',assert:op('lte',n('cnt'),i(2))},taken={kind:'reachability',assert:hap('register','taken')}
const signup=life('signup',{open:{on:{shut:'closed',use:'open'}},closed:{on:{}}},'system'),use={events:[{lifecycleId:'signup',event:'use',whenUnavailable:'full'}]}
const banned=[N('banned',{type:'boolean'},{initial:false,per:{noun:'accountId'}}),O('ban',['accountId'],ok('ok',['banned'])),eff('ban','ok',{banned:b(true)}),cond('register','full','allowed',op('not',n('banned')))]
const two={type:'enum',values:['A','B']}
const car=[life('car',{idle:{on:{}}}),N('trips',Nat,{initial:'0',per:{lifecycleId:'car'}})],addCar=O('addCar',[],ok('ok',[],{creates:'car'})),done=[N('done',{type:'boolean'},{initial:false,per:'system'}),O('finish',[],ok('ok',['done','trips'])),eff('finish','ok',{done:b(true),trips:inc('trips')})],soon={kind:'eventually',when:op('not',n('done')),assert:n('done')}
const order=life('order',{open:{on:{ship:'sent'}},sent:{type:'final'}}),ship=[O('ship',[],bad('no'),ok('ok',['trips'],{events:[{lifecycleId:'order',event:'ship',whenUnavailable:'no'}]})),eff('ship','ok',{trips:inc('trips')}),must('ship',{each:[{lifecycleId:'order'}]})],sent={kind:'eventually',when:st('order','open'),assert:st('order','sent')}
export const cases=[
 ['參數指出來、沒寫 whenExists：已經有了就不知道',[...acc(),...register({when:null}),lim,claim(most)],'沒有查完'],
 ['參數指出來、寫了 whenExists：不超過 2',[...acc(),...register(),lim,claim(most)],'成立'],
 ['同上，走得到 taken',[...acc(),...register(),lim,claim(taken)],'成立'],
 ['挑的值指出來、寫了 whenExists：不超過 2',[...acc(),...register({how:'挑'}),lim,claim(most)],'成立'],
 ['挑的值指出來、沒寫 whenExists',[...acc(),...register({how:'挑',when:null}),lim,claim(most)],'沒有查完'],
 ['挑的值指出來，走得到 taken',[...acc(),...register({how:'挑'}),lim,claim(taken)],'成立'],
 ['註冊還開著，走得到 taken',[signup,...acc(),...register({more:use}),claim(taken)],'成立'],
 ['註冊關了之後不會是 taken：whenUnavailable 先',[signup,...acc(),...register({more:use}),claim({kind:'absence',after:st('signup','closed'),never:hap('register','taken')})],'成立'],
 ['換成 taken 時不改資料：走得到 taken 之後次數不變',[...acc(two),...register(),claim({kind:'invariant',assert:op('lte',n('cnt'),i(2))})],'成立'],
 ['參數指的已經有了，條件讀它現在的值：停用之後不會是 taken',[...acc(),...banned,...register(),claim({kind:'absence',for:['accountId'],after:n('banned'),never:hap('register','taken',{accountId:n('accountId')})})],'成立'],
 ['挑之前不知道是哪一個，條件照新的主體算：停用之後還會是 taken',[...acc(),...banned,...register({how:'挑'}),claim({kind:'absence',for:['accountId'],after:n('banned'),never:hap('register','taken',{accountId:n('accountId')})})],'不成立',{skip:'換掉之後挑的值不留下，with 讀不到；見下一題'}],
 ['同上，不寫 with（happens 只算對主張說的那一個做的）',[...acc(),...banned,...register({how:'挑'}),claim({kind:'absence',for:['accountId'],after:n('banned'),never:hap('register','taken')})],'不成立'],
 ['參數指的已經有了，條件不通過的失敗照樣會改資料',[...acc(),...banned,N('tries',Nat,{initial:'0',per:'system'}),O('register',['accountId'],bad('full',['tries']),bad('taken'),ok('registered',[],{creates:'account',whenExists:'taken'})),eff('register','full',{tries:inc('tries')}),claim({kind:'invariant',assert:op('eq',n('tries'),i(0))})],'不成立'],
 ['保證會註冊：兩個帳號最後都有。換成 taken 不算做得到，也不算做了',[...acc(two),...register(),must('register',{each:['accountId']}),claim({kind:'eventually',when:op('lt',n('cnt'),i(2)),assert:op('eq',n('cnt'),i(2))})],'成立'],
 ['同上，沒有列 each：還有帳號可以註冊時，一直得到 taken 不算做了',[...acc(two),...register(),must('register'),claim({kind:'eventually',when:op('lt',n('cnt'),i(2)),assert:op('eq',n('cnt'),i(2))})],'成立'],
 ['沒有指出建立的是哪一個',[...acc(),...register({how:'沒寫',when:null}),lim,claim(most)],'寫不完整',{problems:['creates_unnamed']}],
 ['沒有指出，和主張無關也一樣報',[...acc(),...register({how:'沒寫',when:null,fx:{}}),N('x',{type:'boolean'},{initial:true}),claim({kind:'invariant',assert:n('x')})],'寫不完整',{problems:['creates_unnamed']}],
 ['whenExists 指到不存在的結果',[...acc(),...register({when:'nobody'}),claim(most)],'寫不完整',{problems:['when_exists_target']}],
 ['whenExists 指到成功的結果',[...acc(),...register({when:'fine',outs:[ok('fine')]}),claim(most)],'寫不完整',{problems:['when_exists_target']}],
 ['whenExists 指的失敗會改資料',[...acc(),...register({when:'noted',outs:[bad('noted',['cnt'])]}),claim(most)],'寫不完整',{problems:['when_exists_effects']}],
 ['主體不是用名詞指出來的',[life('car',{idle:{on:{}}}),N('cnt',Nat,{initial:'0',per:'system'}),O('addCar',[],bad('no'),ok('ok',[],{creates:'car',whenExists:'no'})),claim(most)],'寫不完整',{problems:['when_exists_not_named']}],
 ['挑的一定是新的，用不到',[...acc(),...register({how:'挑新的'}),claim(most)],'寫不完整',{problems:['when_exists_unused']}],
 ['沒有建立主體，用不到',[...acc(),O('look',[],bad('no'),ok('ok',[],{whenExists:'no'})),claim(most)],'寫不完整',{problems:['when_exists_unused']}],
 // 只透過無關的名詞碰到別種主體。只碰到車這一種時，看得出是哪一輛（任何一輛都可以）
 ['趟數和主張無關，車一開始就有：保證會做完',[...car,...done,must('finish'),claim(soon)],'成立'],
 ['車要有人建立，沒有人保證',[...car,addCar,...done,must('finish'),claim(soon)],'不成立'],
 ['車要有人建立，也有人保證',[...car,addCar,must('addCar'),...done,must('finish'),claim(soon)],'成立'],
 ['車要有人建立：走得到',[...car,addCar,...done,claim({kind:'reachability',assert:n('done')})],'成立'],
 ['建立車的條件永遠不通過：走不到',[...car,O('addCar',[],bad('no'),ok('ok',[],{creates:'car'})),N('open',{type:'boolean'},{initial:false}),cond('addCar','no','isOpen',n('open')),...done,claim({kind:'reachability',assert:n('done')})],'不成立'],
 ['車要有人建立，而且最後一直再建立也一樣：不會反悔',[...car,addCar,...done,claim({kind:'recoverability',when:b(true),assert:n('done')})],'成立'],
 ['訂單和車都沒有指出是哪一個',[order,...car,...ship,claim(sent)],'沒有查完'],
 ['同上，車要有人建立：一輛都沒有就送不出去',[order,...car,addCar,...ship,claim(sent)],'不成立'],
 ['趟數沒有寫屬於誰：不知道有沒有碰到別種主體',[order,...car.map(x=>x.data.key==='trips'?N('trips',Nat,{initial:'0'}):x),...ship,claim(sent)],'沒有查完'],
 ['同上，隨時成立的主張不受影響',[order,N('trips',Nat,{initial:'0'}),...ship,claim({kind:'invariant',assert:st('order','open','sent')})],'成立'],
 ['趟數整個系統一份：只碰到訂單',[order,N('trips',Nat,{initial:'0',per:'system'}),...ship,claim(sent)],'成立'],
 // 可能不合型別（§6 第 5 項）：if 的兩邊各自照條件看
 ['if 擋住了上限：一定合型別，不用寫屬於誰',[N('done',{type:'boolean'},{initial:false,per:'system'}),N('level',{type:'integer',min:'0',max:'3'},{initial:'0'}),O('finish',[],ok('ok',['done','level'])),eff('finish','ok',{done:b(true),level:{op:'if',condition:op('lt',n('level'),i(3)),then:inc('level'),else:n('level')}}),claim({kind:'invariant',assert:op('any',n('done'),op('not',n('done')))})],'成立'],
 ['不相關的操作會走到「不知道會變成什麼」：照舊篩掉，證據列出來',[order,N('stock',Nat,{initial:'5',per:'system'}),O('sell',[],ok('ok',['stock'])),eff('sell','ok',{stock:op('sub',n('stock'),i(1))}),N('seen',Nat,{initial:'0',per:'system'}),O('look',[],ok('ok',['seen'])),eff('look','ok',{seen:inc('seen')}),O('ship',[],bad('no'),ok('ok',[],{events:[{lifecycleId:'order',event:'ship',whenUnavailable:'no'}]})),must('ship',{each:[{lifecycleId:'order'}]}),claim(sent)],'成立',{dropped:['sell']}],
 ['同上，和主張有關就放進來，不列',[N('stock',Nat,{initial:'5',per:'system'}),O('sell',[],ok('ok',['stock'])),eff('sell','ok',{stock:op('sub',n('stock'),i(1))}),claim({kind:'invariant',assert:op('gte',n('stock'),i(1))})],'不成立',{dropped:[]}],
 ['if 差一格：可能不合型別，要寫屬於誰',[N('done',{type:'boolean'},{initial:false,per:'system'}),N('level',{type:'integer',min:'0',max:'3'},{initial:'0'}),O('finish',[],ok('ok',['done','level'])),eff('finish','ok',{done:b(true),level:{op:'if',condition:op('lte',n('level'),i(3)),then:inc('level'),else:n('level')}}),claim({kind:'reachability',assert:n('done')})],'沒有寫屬於誰'],
];let wrong=0
if(process.argv[1].endsWith('when-exists.mjs')){for(const[t,batch,want,x={}]of cases){if(x.skip)continue;const r=[];let last;for(const pm of[false,true]){const q=await check(load(batch),'c',{pm,stages:true});r.push(q.undeclared?'沒有寫屬於誰':q.verdict);last??=q;if(x.dropped&&(JSON.stringify(q.dropped)!==JSON.stringify(x.dropped)||x.dropped.some(k=>!q.said.includes(k))))r.push('列出的不同：'+q.dropped+' '+q.said);if(x.problems&&JSON.stringify(q.invalid?.map(p=>p.problem))!==JSON.stringify(x.problems))r.push('問題不同：'+JSON.stringify(q.invalid))}let v;try{const q=truth(batch,'c',{},{size:1,subjects:2});v=(V[q.verdict]??q.verdict)+(q.verdict==='unfinished'?`（${q.reason}）`:'')}catch(e){v='丟出 '+e.message}const good=r.every(v=>v===want);if(!good)wrong++;console.log(good?'✔':'✘',t,'→',want,'｜',r.join('、'),`第 ${last.stage} 段`,last.why??'',last.limits?.join('；')??'','｜驗算',v,process.env.CEX&&last.cex?whole(last.cex).steps.map(word).join(' → '):'')}
console.log(wrong?`${wrong} 題不對`:'全部符合')}
