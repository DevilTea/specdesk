// 放回錯誤：把已知的錯逐一放回 engine/model.mjs，只靠隨機的對照（不靠固定檢查），看第幾份抓到。
// 用法：run.sh compare/mutate.mjs [編號,編號...|all] [check|fixed]；check 只確認字串對得上，fixed 改跑固定檢查（隨機沒抓到的再看）。改過的引擎寫在暫存資料夾的複本，不動 repo。兩個程序輪流跑。RANGE=從:幾份 換成跑那一段。
import { readFileSync, writeFileSync, cpSync, mkdirSync, symlinkSync, mkdtempSync, rmSync } from 'node:fs'; import { spawn } from 'node:child_process'; import { tmpdir } from 'node:os'; import { join, dirname, relative } from 'node:path'; import { fileURLToPath } from 'node:url'
const here=join(dirname(fileURLToPath(import.meta.url)),'..'),root=join(here,'../../..'),src=readFileSync(join(here,'engine/model.mjs'),'utf8')
const G=[1,1500],T=[20001,200],W=[25001,200],K=[30001,200],R=[35001,300],M1=[45001,200],D1=[50001,300],C1=[55001,300],X1=[60001,200],S=[70001,500],Q=g=>[g*1000+1,300]
const COUNTS="counts=d.outcome!==undefined?undefined:!real.length?'no':own.every(win)?'yes':own.some(i=>i<0||win(i))||!allReal?'maybe':!q.may?'yes':q.sure?'no':'maybe'"
/** [規則, 錯在哪裡, 只跑有這些寫法的（空的是全部）, [[原本, 換成, 出現次數]], 跑哪幾組, 要不要看漏報] */
export const M=[
 ['A1','別的主體做的事當成不會發生，也不說','',[["...(many||plainExists.has(S)?[]:['*'])]","]"]],[G,S]],
 ['A2','會留下紀錄的失敗，一律算做了','會記錄的失敗',[[COUNTS,"counts=d.outcome!==undefined?undefined:!real.length?'no':allReal?'yes':'maybe'"]],[G,D1]],
 ['A3','拿整份規格重放，對不上就不輸出（看漏報）','無關的保證',[["return{...r,cex:{...x,states:seen}}}catch(e)","if(live&&!off.includes('slice')){const f=new Set(D.duty.map((_,i)=>i));for(const d of duty)f.delete(d.i);if(f.size)throw 0}return{...r,cex:{...x,states:seen}}}catch(e)"]],[G]],
 ['A4','整數編號照數字處理，刪掉之後重複用','整數 fresh',[["return nameIds(D)}","D.named=new Set();D.ids=new Set();return D}"],["&&!old.includes('#'+ch.noun+'='+v)",""]],[G,R]],
 ['A4','消失過的名字還當成同一個','總有一次',[["gone:k=>k.split(SEP).slice(1).some(v=>pool.includes(v)&&!rig.includes(v)&&!inside.has(v))","gone:()=>false"]],[Q(81),G,R]],
 ['B1','碰不到門檻也說成立','',[["if(no)return unsure(no);farOps();","farOps();",3]],[G,C1]],
 ['B4','放不下時，每份清單都不加，也不當成問題','清單|失敗新增一筆|一對多的規格',[["{loose.add(z.k);if(cut)looseLists.add(cut);","{"]],[G,M1,S]],
 ['B5','清單的計數器封頂少一格','清單的計數器',[["(fieldCaps[l]??={})[k]=Math.max(0,...A)+1","(fieldCaps[l]??={})[k]=Math.max(0,...A)"]],[G,C1]],
 ['B6','時間點參數不試前後一格','日期參數',[["return[...new Set([...sums].flatMap(d=>[d-1,d,d+1]))]})()","return[...sums]})()"]],[Q(82),G]],
 ['§6','時間點之間的空檔縮得太短','時間點互比|日期參數|時間點互比的規格',[["wide=past+spanSum+2","wide=1"]],[G,X1]],
 ['§5.2','寫死日期時，只從日期之後開始','寫死的日期',[["[d-spanSum-1,d,d+1]","[d+1]"]],[Q(83),G]],
 ['§1.5','時間往前走，不管可能到期的保證','期限：試過|期限：成功',[["if(m>=q.w)doubt=true}","}"],["if(loose.has(k)||s.$half)doubt=true;else{stop=true;","if(loose.has(k)||s.$half);else{stop=true;"]],[G,T]],
 ['M2','事件都從操作之前判斷，不依序','同一份依序兩個事件',[["const from=l in at?at[l]:","const from="],["t['$'+e.lifecycleId]=move(e.lifecycleId,t['$'+e.lifecycleId],e.event);unview","t['$'+e.lifecycleId]=move(e.lifecycleId,t['$'+e.lifecycleId],e.event)??t['$'+e.lifecycleId];unview"]],[G]],
 ['M5','期限只對 eventually 有效','期限：試過|期限：成功',[["if(q.g>=q.w){","if(q.g>=q.w&&live){"]],[G,T]],
 ['M8','參數同時是存下來的，就用存著的值','參數也是存下來的',[["const paramsOf=o=>o.params.filter(p=>p!==clock&&","const paramsOf=o=>o.params.filter(p=>p!==clock&&!stored.includes(p)&&"]],[G]],
 ['M10','會減的計數器也封頂','',[["if(x.op==='add'&&x.args[0]?.noun===m&&!x.args[0].op&&Number(x.args[1]?.literal?.value)>0){plus=true;continue}","if(['add','sub'].includes(x.op)&&x.args[0]?.noun===m&&!x.args[0].op&&Number(x.args[1]?.literal?.value)>0){plus=true;continue}"]],[G,K,S]],
 ['M10','過多久算一樣，只看最長的一段','期限的規格',[["sum+=ticks(seconds(y.literal.value))","sum=Math.max(sum,ticks(seconds(y.literal.value)))"],["sum+=fixedSetting(y.noun)?ticks(seconds(D.nouns[y.noun].initial)):Infinity","sum=Math.max(sum,fixedSetting(y.noun)?ticks(seconds(D.nouns[y.noun].initial)):Infinity)"]],[W]],
 ['O1','條件不通過時的外部失敗當成確定','外部失敗',[["(O1==='A'||(wins===sel.length))","true"]],[G]],
 // ---- D503 之後的規則
 ['§2','happens 算到別的主體做的','happens|happens.with|共用的資料一組',[["finish(t,w.mine?{op:c.o.key,","finish(t,true?{op:c.o.key,"],["finish(t,w.mine?{op:l.op,","finish(t,true?{op:l.op,"],["on.every(S=>!about.has(S)||inst[S]===1)","true"]],[G,S]],
 ['§1.1','沒寫 per，當成整個系統一份','漏寫',[["return p===undefined?undefined:p==='system'?null","return p===undefined?null:p==='system'?null"]],[G]],
 ['§1.2','建立時不管 effect，只用 initial','creates|建立',[["t[n]=x;if(!raw&&(hide","t[n]=q.creates&&w.made&&owner[n]===w.made&&D.nouns[n].initial!==undefined?parse(T(n),D.nouns[n].initial):x;if(!raw&&(hide"]],[G,S]],
 ['§1.3','不知道是哪一對主體，卻當成確定','一個操作碰兩種主體|兩種主體|共用的資料',[["return!(old.length>1&&!old.every(fixed))&&!(byItem&&old.some(S=>S[0]==='L'))&&","return "]],[G,S]],
 ['§1.3','別的主體要先有人建立，卻當成確定','creates|建立',[["sure:sure&&!vs.some(([S,i])=>i==='*'&&S!==made&&born.has(S))","sure"]],[Q(84),G,S]],
 ['§3.1','each 沒列主體，也拿來說成立','each 沒列主體',[["&&!anon&&w.sure&&!d.weak.length&&canMake","&&!anon&&w.sure&&canMake"],["d.weak.length>0,triesOf","false,triesOf"]],[[80001,1000],S]],
 ['§5.1','不看放幾個主體的門檻','',[["if(ok&&!miss.length)return end(q","if(ok)return end(q"]],[Q(85),G,S]],
 ['§5.1','放好幾個主體查，還說確定走不到','',[["if(!peer&&!limits.some(l=>l.startsWith('每一種主體')))return real","if(true)return real"],["!limits.some(l=>!l.startsWith('設定'))","!limits.some(l=>!l.startsWith('設定')&&!l.startsWith('每一種主體'))"]],[G,S]],
 ['§5.1','數字上限不列成限定，也不算有沒看的走法','',[["if(t==='cut'){open=true;if(cut){cutLists.add(cut);say(","if(t==='cut'){if(!(cut in numCap||cut in numFloor))open=true;if(cut&&(cut in numCap||cut in numFloor))continue;if(cut){cutLists.add(cut);say("]],[G,K,S]],
 // ---- 先少放資料（§6）和只放相關的
 ['§6','被省略的名詞不查會不會不合型別','',[["if(w.ok)return end(withRange","if(true)return end(withRange"]],[G,S]],
 ['§6','被省略的 ref 指到的那一筆可能不在，不查','ref',[["if(a.dangling.length)return","if(false)return"]],[Q(86),G]],
 ['§6','省略資料之後，忘了操作還碰到別種主體','',[["ghosts=solo?","ghosts=solo||hide?"]],[Q(87),G,S]],
 ['§6','主張讀到的名詞靠省略的資料算出來，不查','',[["if(!raw&&(hide||solo||w.far)&&","if(!raw&&solo&&"]],[Q(88),G,S]],
 ['§1.5','挑值的限制不知道，還當成一定挑得到','',[["if(!any||!firm1&&!part)lost(","if(!any)lost("]],[Q(89),G]],
 ['§1.1','清單不知道有沒有任何一筆，ref 參數還當成給得出來','ref',[["(readNouns.has(n)||T(n).ref))","readNouns.has(n))",2]],[Q(90),G]],
 ['§1.2','建立主體的操作不算會影響','creates|建立',[["o.outcomes.some(q=>q.creates&&S.has(lifeOwner(D,q.creates)))||","false||"]],[G,S]],
 // ---- 2026-12-27 定案的三題
 ['§1.4','寫了 whenExists 還是不知道會變成什麼','',[["return[c.outs.findIndex(z=>z.key===q.whenExists)]","return[-1]"]],[Q(91)]],
 ['§1.4','先看主體有沒有，再看事件可不可用','',[["const d=decide(c,{...s,...p});if(!w.dup)return d;","const d=decide(w.dup?{...c,outs:c.outs.map(q=>q.creates?{...q,events:[]}:q)}:c,{...s,...p});if(!w.dup)return d;"]],[Q(91)]],
 ['§1.2','參數指的已經有了，條件還照新的主體算','',[["const z=how==='param'?","const z=false?"]],[Q(91)]],
 ['§5.1','別的主體已經有了沒有不知道，建立當成確定','',[["&&ok===true&&!doubt&&safeAway(","&&ok===true&&safeAway("],["&&!doubt&&!fuzzy","&&!fuzzy"]],[Q(91)]],
 ['§3.2','換成 whenExists 也算做得到','',[["real=own.filter(i=>i<0||c.outs[i].real)","real=own.filter(i=>i<0||c.outs[i].real||w.dup)"]],[Q(94),Q(91)]],
 ['§1.3','透過無關的名詞碰到別種主體，不算碰到','',[["ghosts=solo?","ghosts=solo||!hide?"]],[Q(80)]],
 ['§6','相關的操作碰到的主體，建立它的操作不算相關','',[["...[...ops].flatMap(touched)",""]],[Q(80)]],
 ['§1.3','無關的名詞沒寫屬於誰，當成沒碰到別種','',[["S===undefined?everChanged.has(n)?'?':null:S","S===undefined?null:S"]],[Q(80)]],
 ['§1.2','建立的主體沒有指出來，照樣往下查','',[["if(own&&!o.params.includes(own)&&!pick)say('creates_unnamed');",""]],[Q(80)]],
 ['§6','剛做的事停在 a，沒有把會換掉它的操作和「現在」放進來','',[["pushed=new Set(claim.kind==='eventually'&&happensOff(D,claim.assert)?","pushed=new Set(false?"],["if(claim.kind==='eventually'&&happensOff(D,claim.assert))for","if(false)for"]],[Q(92)]],
 ['§1.3','指出主體的選填參數沒有給值，當成不能這樣呼叫','',[["const none=nilable.reduce(","const none=[].reduce("]],[Q(92)]],
 ['§1.3','參數蓋過同名的名詞，仍然當成讀到那個名詞','',[["if(!o.params.includes(n)||","if(true||"]],[Q(92)]],
 ['§6','改識別欄位不算移除','',[["||typeOf(D,D.nouns[n].type).identity in(x.edit.change?.set??{})",""]],[Q(92)]],
 // ---- 2026-12-27 第三輪定案
 ['§1.3','時間被期限擋住時，不能沒有人做事','',[["if(!s.$half&&(s.$last||(watch&&atoms.length)))push","if(false)push"]],[Q(93)]],
 ['§1.5','兩個條件給同一個失敗，一個確定不通過就算確定','',[["v=TOP;dim.add(i)}","v=TOP}"]],[Q(93)]],
 ['§1.5','決策表另一列給同一個結果、讀到不知道，還算確定','',[["if(un||to===undefined||may.size)","may.delete(to);if(un||to===undefined||may.size)"]],[Q(93)]],
 ['§5.1','主體由操作建立時，不看門檻','',[["miss=q.more?q.subjProbes.filter(p=>!hits?.includes(p)):[]","miss=q.allBorn?[]:q.subjProbes.filter(p=>!hits?.includes(p))"]],[Q(93)]],
 // ---- 2026-12-27 對照找到、已經修好的
 ['§3.2','不知道主體是不是都有了，還當成一定建立得了','',[["const canMake=(c,w,s,p,R,absent)=>{","const canMake=(c,w,s,p,R,absent)=>{return true;"]],[Q(94)]],
 ['§5.1','先少放資料時，建立的主體是不是已經有了當成知道','',[["w.inst[newS]==='*':!types.includes(newS))","w.inst[newS]==='*':false)"]],[[94001,500]]],
 ['§1.5','型別的值都建立過了，fresh 挑不到當成不能這樣呼叫','',[["{const k=spent(c,s0);","{const k=undefined;"]],[Q(80)]],
 ['§1.1','主張說兩種主體，happens 的操作只看得出碰到一種，就不問沒寫屬於誰的','',[["[...about].every(S=>t.has(S))","[...t].some(S=>about.has(S))"]],[[100801,100]]],
 ['§3.1','保證的操作會建立主體，條件又讀到它的資料，each 沒寫是哪一個也拿來說成立','',[["S=>t.has(S)&&!(made.has(S)&&(S[0]!=='N'||","S=>t.has(S)&&!(made.has(S)&&(true||"]],[Q(94)]],
 // ---- 2026-12-27 第四輪定案；專門的規格是第二批編號的 295001 起（295001–296000 只拿來開發，不算沒看過的）
 ['§1.1','fresh 可以和已經建立的主體同名','',[["...(rig.includes(called)?[called]:","...(false?[called]:"]],[[295001,1000]]],
 ['§5.1','數字參數被存入、和會變的數比、with 或 each 讀到，也不算限定','',[["!enough(o,p)","!(enough(o,p)||group.has(p))"]],[[295001,1000]]],
 ['§5.1','只要有一種主體的值全部放進來，別種主體也當成放完了','',[["types.filter(S=>!plainExists.has(S)).every(S=>finite(S)<=many)","types.filter(S=>!plainExists.has(S)).some(S=>finite(S)<=many)"]],[[295001,1000]]],
 ['§5.1','有保證的事超出範圍，當成之後都不知道','',[["if(t==='cut'){open=true;","if(t==='cut'){open=true;if(keys.length)lost({...label,note:'超出'},{});"]],[[295001,1000]],1],
 ['§5.1','成立時不寫哪些保證的走法沒有看','',[["verdict==='成立'?[...limits,...over]:limits","limits"]],[]],
 ['§3.1','保證的操作建立匿名的主體，each 沒列也當成靠不住','',[["S=>t.has(S)&&!(made.has(S)&&(S[0]!=='N'||","S=>t.has(S)&&!(made.has(S)&&S[0]==='N'&&("]],[[295001,1000]],1],
 ['§3.1','each 列了正要建立的主體，照樣往下查','',[["[...badCreates(D),...badEach(D)]","badCreates(D)"]],[[295001,1000]]],
 ['§5.1','只問數字參數有沒有值，也列成限定','',[["if(/* 只問有沒有值 */y.op==='isPresent'&&me(y.args[0]))return true;",""]],[[295001,1000]],1],
 ['§2','沒寫 when 時，主體還沒建立也判斷','',[["g.states[i].$lost||aboutHere(g.states[i])","true"]],[[295001,1000]]],
 ['§2','沒寫 when 當成不知道','',[["g.states[i].$lost||aboutHere(g.states[i])","TOP"]],[[295001,1000]],1],
 ['§1.5','試的值都不合挑值的限制，當成不能這樣呼叫','',[["if(q.choices.some(h=>h.fresh&&NUM.includes(T(h.noun).type)))continue}","continue}"]],[[295001,1000]]],
 ['§5.1','和設定加一這種算出來的數比，也不算限定','',[["if(v===undefined)ok=false;else K.push(v)","if(v===undefined)ok=ok&&y.args.some(z=>z.op==='add'&&!z.args.some(me));else K.push(v)"]],[[295001,1000]]],
 ['§1.2','沒有放進來的帳號，當成不存在','',[["rest=many&&duties.length?","rest=false?"]],[[295001,1000]]],
 ['§1.2','沒有放進來的帳號，當成不知道在什麼狀態','',[["w.onlyMay&&still(n)&&(w.untouched||!stirred(S))?","false?"]],[[1801,10]],1],
 ['§2','for 列了指出主體的名詞，主張沒讀它的資料就不等它存在','',[["for(const S of byFor)about.add(S)\n","\n"]],[[295001,1000]]],
 ['§1.2','沒有名詞指出來的主體，當成只有放進來的那幾個','',[["away=on.filter(S=>!born.has(S)&&","away=on.filter(S=>S[0]==='N'&&!born.has(S)&&"]],[[301,100]],1],
 ['§5.3','沒有放進來的主體，沒寫一開始是多少的，當成和放進來的那一個一樣','',[["parse(T(n),D.nouns[n].initial):TOP:TOP;","parse(T(n),D.nouns[n].initial):w.onlyMay?s[n]:TOP:TOP;"]],[[295001,1000]]],
 ['§1.2','「沒有」也算一個主體','',[["named=n=>[","named=n=>false&&["]],[[295001,1000]]],
 ['§1.5','指出主體的參數沒有給值，不管用不用得到都當成不知道','',[["usesNil=(c,q,w)=>!!w.nil&&","usesNil=(c,q,w)=>!!w.nil||false&&"]],[[295001,1000]],1],
 ['§1.5','指出主體的參數沒有給值，用到它也當成照常做完','',[["usesNil=(c,q,w)=>!!w.nil&&","usesNil=(c,q,w)=>false&&"]],[[295001,1000]]],
 ['§1.5','指出主體的參數沒有給值，happens 還是算對主張說的那一個做的','',[["nil:new Set(Z),who:","nil:new Set(Z),mine:true,who:"]],[[295001,1000]]],
 ['§1.1','欄位沒有人讀的清單，空的和有一筆的當成同一個狀態','',[["L[n].length+':'+",""]],[[295001,1000]]],
 // ---- 別的主體會超出型別、自己也會動（查沒看過的 9,000 份之後找到的）；79、81 驗算自己沒有做那一條，只有固定檢查抓得到
 ['§1.5','別的主體做了會不合型別，那一步照樣當成確定','',[["&&safeAway(q,w,s0,{...p,...z})",""]],[[96001,1000]]],
 ['§5.1','同一種主體每一個都保證會做、會不合型別，當成沒有人做','',[["if(peerLost((c,S)=>","if(false&&peerLost((c,S)=>"]],[[96001,1000]]],
 ['§1.2','沒放進來的主體自己也有保證，還當成在一開始的樣子','',[["(w.untouched||!stirred(S))","true"]],[[96001,1000]]],
 ['§5.1','別的同一種主體會走到不知道，還說一定沒有路','',[["const peer=peerLost(()=>true);","const peer=false;"]],[[96001,1000]]],
 ['§5.1','同一種主體的保證沒列是哪一個、做了會不合型別，當成沒有人做','',[["duties.some(d=>live?!perOne(d,S):clock&&d.within)","false"]],[[96001,1000]]],
 ['§1.2','建立主體時只改到別種主體的資料，當成看不到效果','',[["made!==undefined&&inst[made]!=='*'||","false||"]],[[97001,1000]]],
 ['§1.1','別的主體把 fresh 能挑的值用完，當成看不到效果','',[["outs.some(q=>q.choices.some(h=>h.fresh&&runsOut(h.noun)))||","false||"]],[[97001,1000]]],
 ['§3.2','fresh 挑不到值時，保證的事當成做不到','',[["for(const{d,k:z}of mine){","for(const{d,k:z}of []){"]],[[97001,1000]]],
]
if(process.argv[1].endsWith('mutate.mjs')){const[which='all',mode]=process.argv.slice(2),pick=which==='all'?M.map((_,i)=>i):which.split(',').map(Number),made=pick.map(i=>{const[code,name,,reps]=M[i];let s=src;for(const[a,b,n=1]of reps){const c=s.split(a).length-1;if(c!==n)throw new Error(`${i} ${name}：字串出現 ${c} 次，應該 ${n} 次：${a.slice(0,90)}`);s=s.split(a).join(b)}return{i,s}});if(mode==='write'){for(const{i,s}of made)writeFileSync(join(here,`engine/.bug${i}.mjs`),s);console.log(made.map(m=>m.i).join());process.exit()}else if(mode==='check'){console.log(`${made.length} 種都對得上`);process.exit(0)}
 const box=mkdtempSync(join(process.env.TMP_DIR??tmpdir(),'mutate-')),rel=relative(root,here);mkdirSync(join(box,dirname(rel)),{recursive:true});cpSync(here,join(box,rel),{recursive:true});for(const l of['packages','src','node_modules'])symlinkSync(join(root,l),join(box,l));for(const{i,s}of made)writeFileSync(join(box,rel,`engine/model-bug${i}.mjs`),s)
 const one=(i,[from,count])=>new Promise(done=>{const[code,name,tags]=M[i],p=spawn('sh',[join(box,rel,'run.sh'),'compare/fuzz.mjs',String(from),String(count),'0'],{cwd:box,env:{...process.env,MODEL:`../engine/model-bug${i}.mjs`,BASE:'../engine/model.mjs',STOP:'1',QUIET:'1',...(tags&&from<80000?{ONLY:tags}:{}),...(M[i][5]||code==='A3'||name.startsWith('寫了 whenExists 還是不知道')?{MISS:'1'}:{})}});let o='';p.stdout.on('data',d=>o+=d);p.stderr.on('data',d=>o+=d);const t=setTimeout(()=>p.kill(),+(process.env.EACH??900000));p.on('close',c=>{clearTimeout(t);const hit=/第 (\d+) 份抓到（seed (\d+)[^\n]*/.exec(o),same=[...o.matchAll(/"和最終版一樣":(\d+)/g)].reduce((a,m)=>a+ +m[1],0);done(hit?{at:+hit[1],text:hit[0]}:{text:c===0?`沒抓到（和正確的結論相同 ${same} 份）`:`沒跑完（${c}）${o.slice(-200)}`})})})
 /* 專門的一組先跑，抓到就不跑一般的 */if(mode==='fixed'){/* 隨機沒抓到的，看固定檢查抓不抓得到：和沒改的引擎比，輸出不同（狀態數、時間以外的結論）就算 */const files=process.env.FILES?.split(',')??['subjects','creator','omitted','creates-named','others-lose','touch-irrelevant','oracle-gaps','third-round','fourth-round','others-over','others-skip','checks','fx','ex',...['c1','d1','d3','d5','d6','d7','d8','d9','d10','s1','s2','s3','s4','s5','s6'].map(f=>'rd/'+f)],run=f=>new Promise(ok=>{const p=spawn('sh',[join(box,rel,'run.sh'),`checks/${f}.mjs`],{cwd:box,env:{...process.env,...(/^(rd|checks$|fx|ex)/.test(f)?{SYS:'1'}:{})}});let o='';p.stdout.on('data',d=>o+=d);p.stderr.on('data',d=>o+=d);p.on('close',()=>ok(o.replace(/\d+(\.\d+)? ?(ms|個狀態)/g,'')))}),good={};for(const f of files)good[f]=await run(f);for(const{i,s}of made){writeFileSync(join(box,rel,'engine/model.mjs'),s);const hit=[];for(const f of files)if(await run(f)!==good[f])hit.push(f);console.log([i,M[i][0],M[i][1],hit.join('、')||'固定檢查也沒抓到'].join('\t'))}rmSync(box,{recursive:true,force:true});process.exit(0)}
 const jobs=[...pick],work=async()=>{for(let i;(i=jobs.shift())!==undefined;)for(const s of process.env.RANGE?[process.env.RANGE.split(':').map(Number)]:[...M[i][4].filter(g=>g!==G),...M[i][4].filter(g=>g===G)]){const r=await one(i,s);console.log([i,M[i][0],M[i][1],`${s[0]}–${s[0]+s[1]-1}`,r.at??'—',r.text].join('\t'));if(r.at)break}};await Promise.all([work(),work()]);rmSync(box,{recursive:true,force:true})}
