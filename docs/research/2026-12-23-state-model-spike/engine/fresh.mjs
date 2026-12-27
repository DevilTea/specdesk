// `fresh` 要和哪些值不同（§1.1）：型別的值用得完時，值會從一個流到另一個的名詞和欄位是同一組。比較、with、主張都不連。
import { typeOf } from './logic3.mjs'
const arr=x=>x??[],memo=new WeakMap()
/** ref 看它指的那份清單的識別欄位是哪一種型別。 */
export const rootType=(D,t)=>{for(let k=0;t?.ref&&k<9;k++){const l=typeOf(D,D.nouns[t.ref.replace(/#\d+$/,'')].type);t=typeOf(D,l.fields[l.identity])}return t}
/** 型別的值用不用得完：enum、boolean，和上下限都有寫的整數。 */
export const usesUp=(D,t0)=>{const t=rootType(D,t0);return t.type==='enum'||t.type==='boolean'||t.type==='integer'&&t.min!==undefined&&t.max!==undefined}
/** 用得完的型別有哪些值。 */
export const countOf=(D,t0)=>{const t=rootType(D,t0);return t.type==='enum'?t.values.length:t.type==='boolean'?2:Number(t.max)-Number(t.min)+1}
/** 節點：n:名詞、f:清單.欄位。回傳 { of(名詞) => 那一組的節點（Set）, src(運算式, 範圍) => 值從哪些節點來 }。 */
export function flowGroups(D){if(memo.has(D))return memo.get(D);const up=new Map(),find=k=>{if(!up.has(k))up.set(k,k);while(up.get(k)!==k)k=up.get(k);return k},union=(a,b)=>up.set(find(a),find(b)),T=n=>typeOf(D,D.nouns[n].type),fieldsOf=n=>T(n).fields??{}
 const src=(x,sc={})=>{if(!x||typeof x!=='object'||x.literal||x.absent)return[];if(x.op==='if')return[...src(x.then,sc),...src(x.else,sc)];if(x.op==='coalesce')return x.args.flatMap(y=>src(y,sc));if(x.op==='collect'&&x.first&&typeof x.list==='string'){const s={...sc,[x.as]:x.list};return x.of?src(x.of,s):[{row:x.list}]}if(x.op)return[];
  if(typeof x.formula==='string')return src(D.formulas[x.formula]?.expression,{});if(typeof x.noun==='string'&&D.nouns[x.noun]){const d=D.nouns[x.noun].definedBy;if(d)return d.formula?src(D.formulas[d.formula].expression,{}):[];if(x.follow?.length)return[{node:`f:${x.noun}.${x.follow[0]}`}];return[{node:'n:'+x.noun},...(T(x.noun).fields?[{row:x.noun}]:[])]}if(x.field&&sc[x.of])return[{node:`f:${sc[x.of]}.${x.field}`}];return[]}
 /** 存進去：to 是節點；整筆、整份存的，同名的欄位各自連。 */
 const put=(to,x,sc)=>{for(const s of src(x,sc))if(s.node)union(to,s.node)},rows=(n,x,sc)=>{if(x?.record){for(const[k,v]of Object.entries(x.record))put(`f:${n}.${k}`,v,sc);return}for(const s of src(x,sc))if(s.row)for(const k of Object.keys(fieldsOf(n)))if(k in fieldsOf(s.row))union(`f:${n}.${k}`,`f:${s.row}.${k}`)}
 for(const r of D.rules)for(const e of arr(r.effects))for(const[n,x]of Object.entries(e.set)){if(!D.nouns[n])continue;if(!x?.edit){put('n:'+n,x,{});if(T(n).fields)rows(n,x,{});continue}const{change:H,add:A}=x.edit;if(H)for(const[k,v]of Object.entries(H.set))put(`f:${n}.${k}`,v,{[H.as]:n});for(const v of arr(A))rows(n,v,{})}
 for(const n of Object.keys(D.nouns)){const t=T(n);if(t.ref)union('n:'+n,`f:${t.ref}.${T(t.ref).identity}`);for(const[k,f]of Object.entries(t.fields??{})){const q=typeOf(D,f);if(q.ref)union(`f:${n}.${k}`,`f:${q.ref}.${T(q.ref).identity}`)}}
 const root=new Map(),of=n=>{const r=find('n:'+n);if(!root.has(r))root.set(r,new Set([r,...[...up.keys()].filter(k=>find(k)===r)]));return root.get(r)},r={of,src,find};memo.set(D,r);return r}
/** 一組裡面的清單（和 record）與它的欄位、名詞。 */
export const membersOf=G=>{const nouns=[],fields={};for(const k of G)if(k[0]==='n')nouns.push(k.slice(2));else{const i=k.lastIndexOf('.');(fields[k.slice(2,i)]??=[]).push(k.slice(i+1))}return{nouns,fields}}
/** 拿兩個不會互相流過去、用不完的整數編號比相等（§5.3）：回傳比的是哪幾對。編號：那一組有 fresh 挑的名詞、清單的識別欄位，或指出主體的名詞；至少一邊有 fresh。 */
export function apartIds(D,exprs){const F=flowGroups(D),picked=new Set(),ids=new Set(),T=n=>typeOf(D,D.nouns[n].type),out=new Set();for(const o of Object.values(D.operations))for(const q of o.outcomes)for(const c of arr(q.choices))if(c.fresh)picked.add(F.find('n:'+(c.noun??c)));for(const n of Object.keys(D.nouns))if(T(n).identity)ids.add(F.find(`f:${n}.${T(n).identity}`));for(const x of[...Object.values(D.nouns),...Object.values(D.lifecycles)])if(x.per?.noun)ids.add(F.find('n:'+x.per.noun))
 const isInt=k=>{if(D.named?.has(k))return true;const s=k.slice(2),i=s.lastIndexOf('.'),t=rootType(D,k[0]==='n'?T(s):typeOf(D,T(s.slice(0,i)).fields[s.slice(i+1)]));return t.type==='integer'&&!usesUp(D,t)},seen=new Set(),pair=(a,b,sc)=>{for(const x of F.src(a,sc))for(const y of F.src(b,sc)){if(!x.node||!y.node)continue;const p=F.find(x.node),q=F.find(y.node);if(p===q||!isInt(x.node)||!isInt(y.node)||!(picked.has(p)||picked.has(q))||![p,q].every(k=>picked.has(k)||ids.has(k)))continue;out.add([x.node,y.node].map(k=>k.slice(2)).sort().join('、'))}}
 const go=(x,sc)=>{if(!x||typeof x!=='object')return;if(Array.isArray(x)){x.forEach(y=>go(y,sc));return}if(!x.op){const d=typeof x.noun==='string'?D.nouns[x.noun]?.definedBy:undefined;for(const[k,v]of[['p',x.predicate??d?.predicate],['f',x.formula??d?.formula]])if(typeof v==='string'){if(!seen.has(k+v)){seen.add(k+v);go(k==='p'?D.predicates[v].predicate:D.formulas[v].expression,{})}return}if(x.happens){for(const[k,e]of Object.entries(x.happens.with??{})){pair({noun:k},e,sc);go(e,sc)}return}}
  if(['eq','neq'].includes(x.op))pair(x.args[0],x.args[1],sc);const s=x.as&&typeof x.list==='string'?{...sc,[x.as]:x.list}:sc;for(const[k,v]of Object.entries(x))if(k!=='list')go(v,s)}
 for(const x of exprs)go(x,{});return[...out]}
