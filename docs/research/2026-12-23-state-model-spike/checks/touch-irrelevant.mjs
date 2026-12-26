// 相關的操作透過和主張無關的名詞碰到別種主體（設計文件 §1.3、§6，2026-12-27 定案：照樣算碰到）。答案照文件手推：
// 訂單和車都沒有參數指出是哪一個，看不出是哪一對，那一步只算可能做得到（§1.3、§3.2），所以多半是沒有查完；
// 車要有人建立、又沒有人保證會建立時，一輛都沒有就是確定的反例，所以「最後一定」不成立。
import { load, check } from '../engine/model.mjs'; import { truth } from '../oracle/oracle.mjs'; import { only } from '../compare/only.mjs'
const n=noun=>({noun}),op=(o,...args)=>({op:o,args}),i=v=>({literal:{type:'integer',value:String(v)}}),st=(l,...s)=>({state:{lifecycleId:l},in:s})
const make=(born,per,kind)=>[{kind:'lifecycle',data:{key:'order',initial:'open',states:{open:{on:{ship:'sent'}},sent:{type:'final'}}}},{kind:'lifecycle',data:{key:'car',initial:'idle',states:{idle:{on:{go:'busy'}},busy:{on:{back:'idle'}}}}},
 {kind:'noun',data:{key:'carId',type:{type:'text'}}},{kind:'noun',data:{key:'trips',type:{type:'integer',min:'0'},initial:'0',per}},
 ...(born?[{kind:'operation',data:{key:'addCar',params:[],outcomes:[{key:'ok',kind:'success',changes:[],creates:'car'}]}}]:[]),
 {kind:'operation',data:{key:'ship',params:[],outcomes:[{key:'no',kind:'failure',changes:[]},{key:'ok',kind:'success',changes:['trips'],events:[{lifecycleId:'order',event:'ship',whenUnavailable:'no'}]}]}},
 {kind:'rule',data:{anchors:[{operationId:'ship',kind:'effect',outcome:'ok'},{operationId:'ship',kind:'mustRun',each:[{lifecycleId:'order'}]}],expression:{effects:[{outcome:'ok',set:{trips:op('add',n('trips'),i(1))}}]}}},
 {kind:'rule',data:{expression:{claims:{c:kind==='e'?{kind:'eventually',when:st('order','open'),assert:st('order','sent')}:kind==='r'?{kind:'recoverability',when:st('order','open'),assert:st('order','sent')}:{kind:'reachability',assert:st('order','sent')}}}}}]
const V={holds:'成立',fails:'不成立',unfinished:'沒有查完'},WANT={'false e':'沒有查完','false r':'沒有查完','false x':'沒有查完','true e':'不成立','true r':'沒有查完','true x':'沒有查完'};let bad=0
for(const born of[false,true])for(const kind of['e','r','x']){const b=make(born,{lifecycleId:'car'},kind),want=WANT[born+' '+kind],r=[];for(const pm of[false,true])r.push((await check(load(b),'c',{pm,stages:true})).verdict);const c=b.at(-1).data.expression.claims.c,ask=x=>{const v=truth(b,'c',{},{size:1,subjects:2,...x});return V[v.verdict]??v.verdict},ok=r.every(v=>v===want);if(!ok)bad++;console.log(ok?'✔':'✘',born?'車要建立':'車一開始就有',c.kind,'→',want,'｜prototype、產品的求值器',r.join('、'),'｜驗算',ask(),'｜驗算只放相關的',ask({only:only(b,c)}))}
console.log(bad?`${bad} 題不對`:'全部符合')
