// 2026-12-27 用不完的 fresh，一開始的資料裡的識別值算以前挑過的（§1.1）。答案手推；! 開頭是「只要不是這一種」。最後三題看反例是不是真的那種時刻。
// 用法：run.sh checks/issued.mjs；ORACLE、MODEL 可以換成別的檔。
const{load,check}=await import(process.env.MODEL??'../engine/model.mjs'),{truth}=await import(process.env.ORACLE??'../oracle/oracle.mjs'),{make}=await import('../compare/gen-subjects.mjs')
const n=noun=>({noun}),op=(o,...args)=>({op:o,args}),not=x=>op('not',x),i=v=>({literal:{type:'integer',value:String(v)}}),tx=v=>({literal:{type:'text',value:v}}),f=(field,of)=>({field,of}),I={type:'integer',min:'1'},I9={type:'integer',min:'1',max:'9'},T={type:'text'},opt=t=>({...t,optional:true}),sys={per:'system'}
const N=(key,type,x={})=>({kind:'noun',data:{key,type,...x}}),list=(key,t,ids=[])=>N(key,{type:'list',identity:'id',fields:{id:t}},{initial:ids.map(id=>({id})),...sys}),claim=(kind,assert)=>({kind:'rule',data:{expression:{claims:{c:{kind,...(kind==='recoverability'?{when:{literal:{type:'boolean',value:true}}}:{}),assert}}}}})
const O=(key,params,set,x={},cond)=>[{kind:'operation',data:{key,params,outcomes:[...(cond?[{key:'no',kind:'failure',changes:[]}]:[]),{key:'ok',kind:'success',changes:Object.keys(set),...x}]}},...(cond?[{kind:'rule',data:{anchors:[{operationId:key,kind:'condition',outcome:'no',predicate:key+'If'}],expression:{predicates:{[key+'If']:{predicate:cond}}}}}]:[]),{kind:'rule',data:{anchors:[{operationId:key,kind:'effect',outcome:'ok'}],expression:{effects:[{outcome:'ok',set}]}}}]
const has=(l,x)=>({op:'exists',list:l,as:'j',holds:op('eq',f('id','j'),x)}),put=(l,x)=>({[l]:{edit:{add:[{record:{id:x}}]}}}),cut=(l,x)=>({[l]:{edit:{remove:{as:'j',where:op('eq',f('id','j'),x)}}}}),is=(a,v)=>op('all',op('isPresent',n(a)),op('eq',n(a),v))
/** jobs 的編號由 fresh 發，可以刪；last 記最後發的是哪一個。 */
const jobs=(t,ids,...x)=>[N('id',t),N('old',t),N('last',opt(t),{initial:null,...sys}),list('jobs',t,ids),...O('add',[],{...put('jobs',n('id')),last:n('id')},{choices:[{noun:'id',fresh:true}]}),...O('drop',['old'],cut('jobs',n('old')),{},has('jobs',n('old'))),...x]
const seed=(m={})=>{const b=make(398052,'recoverability').batch;for(const[k,v]of Object.entries(m))b.find(z=>z.data.key===k).data.type.min=v;return b},picked=r=>(r.cex?.steps??[]).filter(s=>s.op==='save').map(s=>String(s.choices.a))
const Q=[
 ['起始有 1，刪掉之後再挑到 1',jobs(I,['1'],claim('reachability',is('last',i(1)))),'不成立'],
 ['起始是空的，挑得到 1',jobs(I,[],claim('reachability',is('last',i(1)))),'成立'],
 ['起始有 1，編號永遠不是 1',jobs(I,['1'],claim('invariant',not(is('last',i(1))))),'成立'],
 ['起始沒有 1（有 2），編號永遠不是 1',jobs(I,['2'],claim('invariant',not(is('last',i(1))))),'不成立'],
 ['起始是空的，編號永遠不是 1',jobs(I,[],claim('invariant',not(is('last',i(1))))),'不成立'],
 ['1 是不是識別值的起始值（數量）：挑得到',jobs(I,[],N('cnt',I,{initial:'1',...sys}),...O('up',[],{cnt:op('add',n('cnt'),i(1))}),claim('reachability',is('last',i(1)))),'成立'],
 ['1 是條件裡寫的數：挑得到',jobs(I,['2'],...O('see',['old'],{last:{absent:true}},{},op('eq',n('old'),i(1))),claim('reachability',is('last',i(1)))),'成立'],
 ['1 是別的清單一開始的編號：一樣算挑過',jobs(I,[],N('row',I),list('rows',I,['1']),...O('clear',['row'],cut('rows',n('row'))),claim('reachability',is('last',i(1)))),'不成立'],
 ['同上，那份清單沒有操作會改',jobs(I,[],list('rows',I,['1']),claim('reachability',is('last',i(1)))),'不成立'],
 ['用得完的（1 到 9）：起始有 1，刪掉之後可以再挑到',jobs(I9,['1'],claim('reachability',is('last',i(1)))),'成立'],
 ['文字：起始有 A，刪掉之後再挑到 A',jobs(T,['A'],claim('reachability',is('last',tx('A')))),'不成立'],
 ['拿來比大小（照數字處理）：起始有 1，挑得到比 2 小的',jobs(I,['1'],claim('reachability',op('all',op('isPresent',n('last')),op('lt',n('last'),i(2))))),'!成立'],
 ['同上，起始是空的',jobs(I,[],claim('reachability',op('all',op('isPresent',n('last')),op('lt',n('last'),i(2))))),'成立'],
 ['刪掉的起始編號用參數可以再加回來，不是 fresh 就不擋',[...jobs(I,['1']),...O('back',['old'],{...put('jobs',n('old')),last:n('old')},{},not(has('jobs',n('old')))),claim('reachability',is('last',i(1)))],'成立'],
 ['398052：3 用掉又蓋掉就回不來；反例要挑過 1（不然之後可能挑到 1，存進 old 不合型別）',seed(),'不成立',r=>['1','3'].every(v=>picked(r).includes(v))&&!['1','3'].includes(picked(r).at(-1))],
 ['同上，a 從 2 開始：只要 3 用掉又蓋掉',seed({a:'2'}),'不成立',r=>picked(r).includes('3')&&picked(r).at(-1)!=='3'],
 ['同上，old 從 1 開始：1 沒有不合型別的問題',seed({old:'1'}),'不成立',r=>picked(r).includes('3')&&picked(r).at(-1)!=='3'],
]
const word={holds:'成立',fails:'不成立',unfinished:'沒有查完'},fit=(v,w)=>w[0]==='!'?v!==w.slice(1):v===w;let bad=0,differ=0
for(const[name,b,want,cex]of Q){const v=[],why=[];let ok=true;for(const o of[{size:1},{size:2}]){const r=await check(load(structuredClone(b)),'c',{pm:false,stages:true,maxStates:20000,maxMs:20000,...o});v.push(r.verdict);if(!fit(r.verdict,want)||cex&&!cex(r))ok=false;if(cex)why.push(picked(r).join('→'));else if(r.why)why.push(r.why)}const o=(()=>{try{const x=truth(structuredClone(b),'c',{},{subjects:1,size:2,ms:15000,maxStates:40000});return word[x.verdict]??x.verdict}catch(e){return e.message.slice(0,60)}})();if(!ok)bad++;if(!fit(o,want))differ++;console.log(`${ok?'✔':'✘'} ${name} → ${want} ｜引擎 ${[...new Set(v)].join('、')} ${[...new Set(why)].join('；')} ｜驗算 ${o}`)}
console.log(`${bad?bad+' 題不對':'全部符合'}；驗算 ${differ} 題不同`)
