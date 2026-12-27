// 2026-12-27 主張和時間無關時，「期限內要成功」和推不出來的保證擋不擋得住反例（§3.3、§3.4、§1.5）。答案手推。
// 用法：run.sh checks/deadline.mjs；ORACLE、MODEL 可以換成別的檔。
const{load,check}=await import(process.env.MODEL??'../engine/model.mjs'),{truth}=await import(process.env.ORACLE??'../oracle/oracle.mjs')
const n=x=>({noun:x}),op=(o,...a)=>({op:o,args:a}),bo=v=>({literal:{type:'boolean',value:v}}),B={type:'boolean'},H='PT1H',sys={per:'system'}
/** go 成功就把 flag 改成 true。env：可能是外部失敗；life：事件從現在的狀態用不了、又沒寫 whenUnavailable（不知道會變成什麼）；off：條件不通過；blink：另一個操作讓條件時好時壞。 */
const mk=({must,env,life,off,blink,acc,now})=>{const cond=off||blink,own=acc?{per:{noun:'acc'}}:sys;return[...(now?[{kind:'noun',data:{key:'now',type:{type:'instant'},outside:'increasing'}}]:[]),...(acc?[{kind:'noun',data:{key:'acc',type:{type:'text'}}}]:[]),{kind:'noun',data:{key:'flag',type:B,initial:false,...own}},{kind:'noun',data:{key:'on',type:B,initial:!off,...sys}},...(life?[{kind:'lifecycle',data:{key:'l',...sys,initial:'a',states:{a:{on:{}},b:{on:{e:'a'}}}}}]:[]),
 {kind:'operation',data:{key:'go',params:acc?['acc']:[],outcomes:[...(cond?[{key:'no',kind:'failure',changes:[]}]:[]),...(env?[{key:'down',kind:'failure',source:'environment',changes:[]}]:[]),{key:'ok',kind:'success',changes:['flag'],...(life?{events:[{lifecycleId:'l',event:'e'}]}:{})}]}},
 {kind:'rule',data:{anchors:[...(cond?[{operationId:'go',kind:'condition',outcome:'no',predicate:'p'}]:[]),{operationId:'go',kind:'effect',outcome:'ok'},{operationId:'go',kind:'mustRun',...must,...(acc?{each:['acc']}:{})}],expression:{effects:[{outcome:'ok',set:{flag:bo(true)}}],...(cond?{predicates:{p:{predicate:n('on')}}}:{})}}},
 ...(blink?[{kind:'operation',data:{key:'flip',params:[],outcomes:[{key:'ok',kind:'success',changes:['on']}]}},{kind:'rule',data:{anchors:[{operationId:'flip',kind:'effect',outcome:'ok'}],expression:{effects:[{outcome:'ok',set:{on:op('not',n('on'))}}]}}}]:[]),
 {kind:'rule',data:{expression:{claims:{c:{kind:'eventually',when:bo(true),assert:n('flag')}}}}}]}
const win={outcome:'ok',within:H}
const Q=[['一小時內要成功',{must:win},'成立'],['同上，可能外部失敗',{must:win,env:1},'成立'],['同上，條件一直不通過',{must:win,off:1},'不成立'],['同上，條件時好時壞：中間不通過就重新計時',{must:win,env:1,blink:1},'不成立'],['要成功，沒有期限：可以都不試',{must:{outcome:'ok'},env:1},'不成立'],['一小時內要試：每次都外部失敗',{must:{within:H},env:1},'不成立'],
 ['一小時內要成功，成功了不知道會變成什麼',{must:win,life:1},'沒有查完'],['一小時內要試，成功了不知道會變成什麼',{must:{within:H},life:1},'沒有查完'],['要成功，沒有期限，成功了不知道會變成什麼：可以都不試',{must:{outcome:'ok'},life:1},'不成立'],['每個帳號一小時內要成功：帳號有無限多個，期限之後只算可能，但是可能的走法裡這一個也都成功了（§5.1）',{must:win,acc:1},'成立']]
const word={holds:'成立',fails:'不成立',unfinished:'沒有查完'};let bad=0,differ=0
for(const[name,o,want]of Q)for(const now of[0,1]){const b=mk({...o,now}),r=await check(load(structuredClone(b)),'c',{size:1,pm:false,stages:true}),t=truth(structuredClone(b),'c',{},{subjects:1,size:1,tickSeconds:1800}),w=word[t.verdict]??t.verdict;if(r.verdict!==want)bad++;if(w!==want)differ++;console.log(`${r.verdict===want?'✔':'✘'} ${now?'規格有「現在」':'規格沒有「現在」'}：${name} → ${want} ｜引擎 ${r.verdict} ${r.why??''} ｜驗算 ${w}`)}
console.log(`${bad?bad+' 題不對':'全部符合'}；驗算 ${differ} 題不同`)
