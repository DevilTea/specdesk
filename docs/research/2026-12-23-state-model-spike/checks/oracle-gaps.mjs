// 驗算（oracle/）還沒跟上的最小例子：答案照設計文件手推，引擎符合，驗算不符合。驗算改好之後，這裡應該全部是 ✔。
import { load, check } from '../engine/model.mjs'; import { truth } from '../oracle/oracle.mjs'
const n=noun=>({noun}),op=(o,...args)=>({op:o,args}),i=v=>({literal:{type:'integer',value:String(v)}}),N=(key,type,x={})=>({kind:'noun',data:{key,type,...x}}),claim=c=>({kind:'rule',data:{expression:{claims:{c}}}}),V={holds:'成立',fails:'不成立',unfinished:'沒有查完',undeclared:'沒有寫屬於誰'}
const life=(on={})=>({kind:'lifecycle',data:{key:'life',initial:'s0',states:{s0:{on:{go:'s0',...on}},s1:{on:{}}}}}),reach={kind:'reachability',assert:{state:{lifecycleId:'life'},in:['s1']}},K={type:'enum',values:['K1','K2']}
const touch=(params,...nouns)=>[life(),...nouns,{kind:'operation',data:{key:'touch',params,outcomes:[{key:'no',kind:'failure',changes:[]},{key:'ok',kind:'success',changes:[],events:[{lifecycleId:'life',event:'go',whenUnavailable:'no'}]}]}},claim(reach)]
const add=c=>[N('cnt',{type:'integer',min:'0'},{initial:'0',per:'system'}),N('newJob',K),N('jobs',{type:'list',identity:'id',fields:{id:K}},{initial:[]}),{kind:'operation',data:{key:'add',params:['newJob'],outcomes:[{key:'ok',kind:'success',changes:['jobs','cnt']}]}},{kind:'rule',data:{anchors:[{operationId:'add',kind:'effect',outcome:'ok'}],expression:{effects:[{outcome:'ok',set:{cnt:i(1),jobs:{edit:{add:[{record:{id:n('newJob')}}]}}}}]}}},claim(c)]
/** 操作的條件只有文字（731、898、1827）：go 可能是 no，也可能是 ok，ok 把 cnt 從 0 改成 1。 */
const asks={走得到:{kind:'reachability',assert:op('eq',n('cnt'),i(1))},最後一定會:{kind:'eventually',when:op('eq',n('cnt'),i(0)),assert:op('eq',n('cnt'),i(1))},回得去:{kind:'recoverability',when:op('eq',n('cnt'),i(0)),assert:op('eq',n('cnt'),i(1))}}
const vague=c=>[N('cnt',{type:'integer',min:'0',max:'1'},{initial:'0',per:'system'}),{kind:'operation',data:{key:'go',params:[],outcomes:[{key:'no',kind:'failure',changes:[]},{key:'ok',kind:'success',changes:['cnt']}]}},{kind:'rule',data:{anchors:[{operationId:'go',kind:'condition',outcome:'no'},{operationId:'go',kind:'effect',outcome:'ok'},{operationId:'go',kind:'mustRun'}],expression:{effects:[{outcome:'ok',set:{cnt:i(1)}}]}}},claim(c)]
export const gaps=[
 ['206：沒有人讀的整數參數',touch(['amount'],N('amount',{type:'integer',min:'0'})),'不成立','§6「數字分組」、§5.3：哪個值都一樣，不是「只試了幾個值」，s1 沒有任何事件走得到'],
 ['206：沒有人讀的時間點參數',touch(['at'],N('at',{type:'instant'})),'不成立','同上'],
 ['83：同一個操作會改、可能不合型別的清單（隨時成立）',add({kind:'invariant',assert:op('lte',n('cnt'),i(1))}),'沒有寫屬於誰','§6 第一項：相關的操作會改、而且可能不合型別（編號重複）的名詞也算牽連到；§1.1：該寫沒寫就不往下查'],
 ['83：同上（走得到）',add({kind:'reachability',assert:op('eq',n('cnt'),i(1))}),'沒有寫屬於誰','同上'],
 ['83：同上（最後一定會）',add({kind:'eventually',when:op('eq',n('cnt'),i(0)),assert:op('eq',n('cnt'),i(1))}),'沒有寫屬於誰','同上'],
 ['70059：條件只讀到狀態',[{kind:'lifecycle',data:{key:'life',initial:'s0',states:{s0:{on:{go:'s1'}},s1:{type:'final'}}}},{kind:'operation',data:{key:'touch',params:[],outcomes:[{key:'no',kind:'failure',changes:[]},{key:'ok',kind:'success',changes:[]}]}},{kind:'rule',data:{anchors:[{operationId:'touch',kind:'condition',outcome:'no',predicate:'p'}],expression:{predicates:{p:{predicate:{state:{lifecycleId:'life'},in:['s0']}}}}}},claim({kind:'reachability',assert:{happens:{operationId:'touch',outcome:'ok'}}})],'成立','§1.3：讀那份 Lifecycle 的狀態也算碰到，所以條件看的是那一個的狀態，不是不知道'],
 ['176：環境事件的條件只有文字',[life({out:'s1'}),{kind:'rule',data:{anchors:[{lifecycleId:'life',event:'out',kind:'condition'}]}},claim(reach)],'沒有查完','§1.5：只有文字的條件，每一次都可能通過，也可能不通過；走得到只靠不確定的一步'],
 ...Object.entries(asks).map(([k,c])=>['操作的條件只有文字：'+k,vague(c),'沒有查完','§1.5：每一次都可能通過，也可能不通過；§5.3：只靠可能的一步不能說成立']),
]
if(process.argv[1].endsWith('oracle-gaps.mjs'))for(const[t,batch,want,why]of gaps){const r=await check(load(batch),'c',{pm:false,stages:true}),e=r.undeclared?'沒有寫屬於誰':r.verdict;let v;try{const q=truth(batch,'c',{},{size:2});v=V[q.verdict]+(q.verdict===want?'':`（${q.missing??q.reason}）`)}catch(x){v='丟出 '+x.message}console.log(e===want&&v.startsWith(want)?'✔':'✘',t,'→',want,'｜引擎',e,'｜驗算',v,'｜',why)}
