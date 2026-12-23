# 把錯逐一放回 prototype，看隨機的對照（不靠固定檢查）第幾份抓到。每一種先跑一般的規格，再跑專門的規格。
import subprocess,os,sys,re
src=open('model.mjs').read(); lg=open('logic3.mjs').read()
COUNTS="counts=d.outcome!==undefined?undefined:!real.length?'no':own.every(win)?'yes':own.some(i=>i<0||win(i))||!allReal?'maybe':!q.may?'yes':q.sure?'no':'maybe'"
LOOSE="if(z.d.outcome===undefined?z.counts!=='no':z.chance||i===z.o){loose.add(z.k);looseLists.add(cut)}"
G=(1,2400); T=(20001,20400); W=(25001,25300); K=(30001,30300); R=(35001,35400); M1=(45001,45400); D1=(50001,50500); C1=(55001,55400); X1=(60001,60400)
M=[('A1','只看一份，不列成限定','',[("if(single.length)say(`只看一份：${single.join('、')}`)",""),("if(!single.length)return real(","if(true)return real(")],[G]),
('A1','看得出有好幾個主體，仍然當成一份','很多主體',[("if(both.length)","if(false)")],[G]),
('A2','會留下紀錄的失敗，一律算做了','會記錄的失敗',[(COUNTS,"counts=d.outcome!==undefined?undefined:!real.length?'no':allReal?'yes':'maybe'")],[G,D1]),
('A3','拿整份規格重放，對不上就不輸出（看漏報）','無關的保證',[("return{...r,cex:{...x,states:seen}}}catch(e)","if(live&&!off.includes('slice')){const q=run(D,name,{size:sizes,maxStates,maxMs,fine,off:[...off,'slice'],follow:x});if(q.verdict!=='重放得出')throw 0}return{...r,cex:{...x,states:seen}}}catch(e)")],[G]),
('A4','整數編號照數字處理，刪掉之後重複用','整數 fresh',[("return nameIds(D)}","D.named=new Set();D.ids=new Set();return D}"),("&&!old.includes('#'+ch.noun+'='+v)","")],[G,R]),
('A4','消失過的名字還當成同一個','總有一次',[("gone:k=>k.split(SEP).slice(1).some(v=>pool.includes(v)&&!rig.includes(v)&&!inside.has(v))","gone:()=>false")],[G,R]),
('B1','碰不到門檻也說成立','',[("if(no)return unsure(no);farOps();","farOps();",3)],[G,C1]),
('B4','放不下時，每份清單都不加，也不當成問題','清單|失敗新增一筆|一對多的規格',[(LOOSE,";")],[G,M1]),
('B5','清單的計數器封頂少一格','清單的計數器',[("(fieldCaps[l]??={})[k]=Math.max(0,...A)+1","(fieldCaps[l]??={})[k]=Math.max(0,...A)")],[G,C1]),
('B6','時間點參數不試前後一格','日期參數',[("return[...new Set([...sums].flatMap(d=>[d-1,d,d+1]))]})()","return[...sums]})()")],[G]),
('§6','時間點之間的空檔縮得太短','時間點互比|日期參數|時間點互比的規格',[("wide=past+spanSum+2","wide=1")],[G,X1]),
('§5.2','寫死日期時，只從日期之後開始','寫死的日期',[("[d-spanSum-1,d,d+1]","[d+1]")],[G]),
('§1.5','時間往前走，不管可能到期的保證','期限：試過|期限：成功',[("if(m>=q.w&&!s.$half)doubt=true}","}"),("if(loose.has(k))doubt=true;else{stop=true;","if(loose.has(k));else{stop=true;")],[G,T]),
('M2','事件都從操作之前判斷，不依序','同一份依序兩個事件',[("const from=l in at?at[l]:","const from="),("t['$'+e.lifecycleId]=move(e.lifecycleId,t['$'+e.lifecycleId],e.event);return t}\n // ---- 回答","t['$'+e.lifecycleId]=move(e.lifecycleId,t['$'+e.lifecycleId],e.event)??t['$'+e.lifecycleId];return t}\n // ---- 回答")],[G]),
('M5','期限只對 eventually 有效','期限：試過|期限：成功',[("if(q.g>=q.w&&!s.$half){if(loose.has(k))","if(q.g>=q.w&&!s.$half&&live){if(loose.has(k))")],[T]),
('M8','參數同時是存下來的，就用存著的值','參數也是存下來的',[("const paramsOf=o=>o.params.filter(p=>p!==clock&&","const paramsOf=o=>o.params.filter(p=>p!==clock&&!stored.includes(p)&&")],[G]),
('M10','會減的計數器也封頂','計數器的規格',[("if(x.op==='add'&&x.args[0]?.noun===m&&!x.args[0].op&&Number(x.args[1]?.literal?.value)>0){plus=true;continue}","if(['add','sub'].includes(x.op)&&x.args[0]?.noun===m&&!x.args[0].op&&Number(x.args[1]?.literal?.value)>0){plus=true;continue}")],[K]),
('M10','過多久算一樣，只看最長的一段','期限的規格',[("sum+=ticks(seconds(y.literal.value))","sum=Math.max(sum,ticks(seconds(y.literal.value)))"),("sum+=fixedSetting(y.noun)?ticks(seconds(D.nouns[y.noun].initial)):Infinity","sum=Math.max(sum,fixedSetting(y.noun)?ticks(seconds(D.nouns[y.noun].initial)):Infinity)")],[W]),
('O1','條件不通過時的外部失敗當成確定','外部失敗',[("(O1==='A'||(wins===sel.length))","true")],[G])]
if __name__=='__main__':
    which=[int(x) for x in sys.argv[2].split(',')] if len(sys.argv)>2 and sys.argv[2]!='all' else range(len(M))
    for i in which:
        code,name,tags,reps,spans=M[i]; s=src; f=f'model-bug{i}.mjs'
        for a,b,*c in reps:
            assert s.count(a)==(c or [1])[0],(name,s.count(a),a[:80]); s=s.replace(a,b)
        open(f,'w').write(s)
        if len(sys.argv)<2: continue
        for a0,a1 in [x for x in spans if x[0]>=20000 or not os.environ.get('FOCUS')]:
            found=None; lost=diff=0
            for a in range(a0,a1+1,100):
                env={**os.environ,'MODEL':'./'+f,'BASE':'./model.mjs','STOP':'1','CAP':'1500',**({'ONLY':tags} if tags else {}),**({'MISS':'1'} if code=='A3' else {})}
                o=subprocess.run(['timeout','400','fnm','exec','--using=24.18.0','node','--max-old-space-size=2200','--experimental-transform-types','--no-warnings','fuzz.mjs',str(a),'100','0'],env=env,capture_output=True,text=True)
                hit=next((l for l in o.stdout.split('\n') if l.startswith('第')),'')
                if hit: found=int(re.match(r'第 \d+ 份抓到（seed (\d+)',hit)[1])-a0+1; break
                if o.returncode: lost+=1; print('  跑不完',i,a,o.returncode,o.stderr[-300:].replace('\n',' '),file=sys.stderr,flush=True)
                diff+=sum(int(x) for x in re.findall(r'"和最終版不同":(\d+)',o.stdout))
            print(f"{i}\t{code}\t{name}\t{a0}-{a1}\t{found or '—'}\t{hit if found else f'輸出不同 {diff} 份'}\t{lost}",flush=True)
