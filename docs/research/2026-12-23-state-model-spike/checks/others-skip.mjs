// 改不到主張看得到的資料的步驟，不一定可以略過：它可能建立了一個主體（§1.2），或把 fresh 能挑的值用掉（§1.1）。
// 執行：sh run.sh checks/others-skip.mjs
import{load,check}from'../engine/model.mjs';import{truth}from'../oracle/oracle.mjs';
/** makelife 建立一份 life，順便把船的 trips 加一；沒有人保證會做 op2，所以「mark 最後會是真的」不成立。 */
const base=({init='0',op2=true,jobs=true,write=true,table=true,ev=false,shipPer=true}={})=>[
{kind:'noun',data:{key:'trips',type:{type:'integer',min:'0'},initial:init,per:shipPer?{lifecycleId:'ship'}:'system'}},
{kind:'noun',data:{key:'jobId',type:{type:'integer',min:'1',max:'2'}}},
{kind:'noun',data:{key:'jobs',type:{type:'list',identity:'id',fields:{id:{type:'integer',min:'1',max:'2'}}},initial:[],per:{lifecycleId:'life'}}},
{kind:'noun',data:{key:'mark',type:{type:'boolean'},initial:false,per:{lifecycleId:'life'}}},
{kind:'lifecycle',data:{key:'life',initial:'s0',states:{s0:{on:{}}}}},{kind:'lifecycle',data:{key:'ship',initial:'s0',states:{s0:{on:{e1:'s1'}},s1:{on:{}}}}},
...(op2?[{kind:'operation',data:{key:'op2',params:['jobId'],outcomes:[{key:'no',kind:'failure',changes:[]},{key:'ok2',kind:'success',changes:['mark']}]}},
{kind:'rule',data:{anchors:[{operationId:'op2',kind:'effect',outcome:'ok2'}],expression:{effects:[{outcome:'ok2',set:{mark:{literal:{type:'boolean',value:true}}}}]}}},
...(table?[{kind:'rule',data:{anchors:[{operationId:'op2',kind:'condition'}],decisionTable:{key:'t',inputs:['p'],outputs:[{key:'result',type:{outcome:true}}],hitPolicy:'unique',rules:[{key:'r0',when:{p:true},then:{result:'no'}},{key:'r1',when:{p:false},then:{result:'ok2'}}]}}}]:[])]:[]),
...(jobs?[{kind:'operation',data:{key:'op1',params:['jobId'],outcomes:[{key:'no',kind:'failure',changes:[]},{key:'ok',kind:'success',changes:['jobs'],events:[{lifecycleId:'ship',event:'e1',whenUnavailable:'no'}]}]}}]:[]),
{kind:'operation',data:{key:'makelife',params:[],outcomes:[{key:'ok',kind:'success',changes:write?['trips']:[],creates:'life'}]}},
...(write?[{kind:'rule',data:{anchors:[{operationId:'makelife',kind:'effect',outcome:'ok'}],expression:{effects:[{outcome:'ok',set:{trips:{op:'add',args:[{noun:'trips'},{literal:{type:'integer',value:'1'}}]}}}]}}}]:[]),
{kind:'rule',data:{expression:{predicates:{p:{predicate:{op:'exists',list:'jobs',as:'j',holds:{op:'eq',args:[{field:'id',of:'j'},{noun:'jobId'}]}}}},formulas:{},claims:{c:{kind:'eventually',assert:{noun:'mark'}}}}}}];
/** 每一個主體用 take 挑一個不重複的代碼；finish 也要挑一個。代碼被別的主體挑完，finish 就挑不到。 */
const V=v=>({type:'enum',values:v}),n=noun=>({noun}),lit=(type,value)=>({literal:{type,value}});
const mk=({kind,vals,life,once=true})=>{const own=life?{lifecycleId:'acc'}:{noun:'acc'};return[
...(life?[{kind:'lifecycle',data:{key:'acc',initial:'s',states:{s:{on:{}}}}},{kind:'operation',data:{key:'make',params:[],outcomes:[{key:'ok',kind:'success',changes:[],creates:'acc'}]}}]:[{kind:'noun',data:{key:'acc',type:{type:'text'}}}]),
{kind:'noun',data:{key:'code',type:V(vals)}},{kind:'noun',data:{key:'took',type:{type:'boolean'},initial:false,per:own}},{kind:'noun',data:{key:'done',type:{type:'boolean'},initial:false,per:own}},
{kind:'operation',data:{key:'take',params:life?[]:['acc'],outcomes:[{key:'no',kind:'failure',changes:[]},{key:'ok',kind:'success',changes:['took'],choices:[{noun:'code',fresh:true}]}]}},
{kind:'rule',data:{anchors:[{operationId:'take',kind:'effect',outcome:'ok'}],expression:{effects:[{outcome:'ok',set:{took:lit('boolean',true)}}]}}},
{kind:'operation',data:{key:'finish',params:life?[]:['acc'],outcomes:[{key:'no',kind:'failure',changes:[]},{key:'ok',kind:'success',changes:['done'],choices:[{noun:'code',fresh:true}]}]}},
{kind:'rule',data:{anchors:[{operationId:'finish',kind:'effect',outcome:'ok'},{operationId:'finish',kind:'mustRun',each:[life?own:'acc']}],expression:{effects:[{outcome:'ok',set:{done:lit('boolean',true)}}]}}},
{kind:'rule',data:{anchors:[{operationId:'finish',kind:'condition',outcome:'no',predicate:'p'}],expression:{predicates:{p:{predicate:{op:'not',args:[n('done')]}}}}}},
{kind:'rule',data:{anchors:[{operationId:'take',kind:'condition',outcome:'no',predicate:'q'}],expression:{predicates:{q:{predicate:{op:'not',args:[n('took')]}}}}}},
{kind:'rule',data:{expression:{claims:{c:{kind,...(kind==='eventually'?{when:lit('boolean',true)}:{}),assert:{op:'any',args:[n('done'),{op:'all',args:[n('took'),{op:'not',args:[n('took')]}]}]}}}}}}]};
const Q=[
 ['建立時只改船的資料','§1.2',base({}),'不成立'],
 ['同上，沒有人會改 mark','§1.2',base({op2:false}),'不成立'],
 ['同上，沒有操作觸發船的事件','§1.2',base({jobs:false}),'不成立'],
 ['建立時什麼都不改','§1.2',base({write:false}),'不成立'],
 ['建立時改整個系統的資料','§1.2',base({shipPer:false}),'不成立'],
 ...['recoverability','eventually'].flatMap(kind=>[false,true].flatMap(life=>[['X'],['X','Y'],['X','Y','Z']].map(vals=>[`${life?'車':'帳號'}各挑一個代碼，只有 ${vals.join('、')}：${kind}`,'§1.1',mk({kind,vals,life}),'沒有查完']))),
];
const word={holds:'成立',fails:'不成立',unfinished:'沒有查完'};let wrong=0,differ=0;
for(const[name,where,b,want]of Q){const r=await check(load(b),'c',{pm:false,stages:true,size:1,maxStates:5000,maxMs:9000}),o=[1,2].map(k=>word[truth(b,'c',{},{subjects:k,size:1,ms:9000,maxStates:20000}).verdict]),ok=r.verdict===want,same=o.includes(want);if(!ok)wrong++;if(!same)differ++;console.log(`${ok?same?' ✔':' ✗':'✘ '} ${where} ${name}：要 ${want}，引擎 ${r.verdict}${r.why?`（${r.why}）`:''}，第 ${r.stage} 段；驗算 ${o.join('、')}`)}
console.log(`${wrong?wrong+' 題不對':'全部符合'}；驗算 ${differ} 題不同`)
