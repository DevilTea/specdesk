// 篩掉不相關的操作，會不會讓「剛做的事」一直停在同一件（§6）。a 把 x 改成是；b 和主張無關，隨時做得到。答案照整份規格手推。
// 「沒有人做事」那一步隨時都有，做完剛做的事是「沒有」（§1.3），所以其他四種主張篩不篩都一樣；只有 eventually 可以停在剛做完 a 的那一刻。
import { load, check } from '../engine/model.mjs'; import { truth } from '../oracle/oracle.mjs'
const n=noun=>({noun}),op=(o,...args)=>({op:o,args}),not=x=>op('not',x),bo=v=>({literal:{type:'boolean',value:v}}),N=(key,x={})=>({kind:'noun',data:{key,type:{type:'boolean'},initial:false,per:'system',...x}}),O=(key,noun)=>({kind:'operation',data:{key,params:[],outcomes:[{key:'ok',kind:'success',changes:[noun]}]}}),did={happens:{operationId:'a'}},R=(key,noun,must)=>({kind:'rule',data:{anchors:[{operationId:key,kind:'effect',outcome:'ok'},...(must?[{operationId:key,kind:'mustRun'}]:[])],expression:{effects:[{outcome:'ok',set:{[noun]:bo(true)}}]}}})
/** 有沒有 b、b 有沒有保證、有沒有「現在」。 */
const make=(c,{b,must,now}={})=>[N('x'),N('y'),N('z'),O('a','x'),R('a','x'),...(b?[O('b','y'),R('b','y',must)]:[]),...(now?[{kind:'noun',data:{key:'now',type:{type:'instant'},outside:'increasing'}}]:[]),{kind:'rule',data:{expression:{claims:{c}}}}]
const inv={kind:'invariant',assert:op('any',not(n('x')),did)},reach={kind:'reachability',assert:op('all',n('x'),not(did))},rec={kind:'recoverability',when:n('x'),assert:not(did)},abs={kind:'absence',after:not(n('x')),never:op('all',n('x'),not(did))},ev={kind:'eventually',when:n('x'),assert:not(did)},evWhen={kind:'eventually',when:op('all',n('x'),not(did)),assert:n('z')}
export const cases=[
 ['x 是的時候，剛做的一定是 a',inv,{},'不成立'],['同上，另外有 b',inv,{b:1},'不成立'],['同上，另外有「現在」',inv,{now:1},'不成立'],
 ['x 是，而且剛做的不是 a，走得到',reach,{},'成立'],['同上，另外有 b',reach,{b:1},'成立'],['同上，另外有「現在」',reach,{now:1},'成立'],
 ['一定還有路走到「剛做的不是 a」',rec,{},'成立'],['同上，另外有 b',rec,{b:1},'成立'],['同上，另外有「現在」',rec,{now:1},'成立'],
 ['x 變成是之前不會……（absence）',abs,{},'不成立'],['同上，另外有 b',abs,{b:1},'不成立'],
 ['最後一定「剛做的不是 a」',ev,{},'不成立'],['同上，b 沒有保證',ev,{b:1},'不成立'],['同上，b 有保證',ev,{b:1,must:1},'成立'],['同上，另外有「現在」',ev,{now:1},'成立'],
 ['when 要剛做的不是 a',evWhen,{},'不成立'],['同上，另外有 b',evWhen,{b:1},'不成立'],
]
const V={holds:'成立',fails:'不成立',unfinished:'沒有查完'};let bad=0
if(process.argv[1].endsWith('happens-off.mjs')){for(const[t,c,x,want]of cases){const b=make(c,x),r=[];for(const pm of[false,true])r.push((await check(load(b),'c',{pm,stages:true})).verdict);let o;try{o=V[truth(b,'c',{},{size:1,wide:[0,3],...(JSON.stringify(b).includes('increasing')?{tickSeconds:1800}:{})}).verdict]}catch(e){o='丟出'}const ok=r.every(v=>v===want);if(!ok)bad++;console.log(ok?'✔':'✘',t,'→',want,'｜引擎',r.join('、'),'｜驗算',o)}console.log(bad?`${bad} 題不對`:'全部符合')}
