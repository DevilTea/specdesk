import {n,f,op,int,en,dur,eq,not,all,any,T,Nat,Int,Inst,Dur,list,enumT,Bool,noun,rule,operation,A,ok,bad,happens,st,eff,cond,must,claim,ask,env,ex,bool,absent,is,lc,txt} from './h.mjs'
const w=process.argv[2]?.split(',');const go=(k,...a)=>{if(!w||w.includes(k))ask(k+' '+a[0],...a.slice(1))}
// ── 審核流程：要兩個人核准，作者自己不能核准；改內容就清掉核准；退回之後要能再送
const ev=(event,whenUnavailable)=>({events:[{lifecycleId:'doc',event,whenUnavailable}]})
const doc=({role=1,clear=1}={})=>[lc('doc','draft',{draft:{on:{submit:'review',edit:'draft'}},review:{on:{edit:'review',reject:'draft',publish:'published'}},published:{type:'final'}}),
 noun('author',T,{outside:'fixed'}),noun('approvals',list({by:T},{identity:'by'}),{initial:[]}),noun('needed',{type:'integer',min:'1'},{initial:'2'}),noun('who',T),noun('role',enumT('MEMBER','ADMIN')),
 operation('submit',[],[bad('closed'),ok('submitted',[],ev('submit','closed'))]),operation('edit',[],[bad('closed'),ok('edited',['approvals'],ev('edit','closed'))]),
 operation('approve',['who'],[bad('notInReview'),bad('ownDocument'),bad('already'),ok('approved',['approvals'])]),
 operation('reject',['who'],[bad('closed'),ok('rejected',['approvals'],ev('reject','closed'))]),
 operation('publish',['role'],[bad('closed'),bad('forbidden'),bad('notEnough'),ok('published',[],ev('publish','closed'))]),
 cond('approve','notInReview','inReview',st('doc','review')),cond('approve','ownDocument','notAuthor',op('neq',n('who'),n('author'))),cond('approve','already','isNew',not(ex('approvals','a',eq(f('a','by'),n('who'))))),
 ...(role?[cond('publish','forbidden','isAdmin',eq(n('role'),en('ADMIN')))]:[]),cond('publish','notEnough','enough',op('gte',{op:'count',list:'approvals',as:'a'},n('needed'))),
 eff('edit','edited',{approvals:clear?{edit:{remove:{as:'a'}}}:n('approvals')}),eff('approve','approved',{approvals:{edit:{add:[{record:{by:n('who')}}]}}}),eff('reject','rejected',{approvals:{edit:{remove:{as:'a'}}}})]
go('p1','發布時一定有兩個不是作者的人核准','成立',[...doc(),claim({kind:'invariant',assert:any(not(st('doc','published')),op('gte',{op:'count',list:'approvals',as:'a',where:op('neq',f('a','by'),n('author'))},n('needed')))})],{sizes:[1,2,3]})
go('p2','發布之前一定還有路可以發布','成立（兩人核准就能發布）',[...doc(),claim({kind:'recoverability',when:st('doc','draft','review'),assert:st('doc','published')})],{sizes:[1,2]})
go('p3','改內容之後，沒有人重新核准就不能發布','成立',[...doc(),claim({kind:'absence',after:happens('edit','edited'),until:happens('approve','approved'),never:happens('publish','published')})],{sizes:[2]})
go('p4','同 p3，改錯：改內容沒有清掉核准','不成立',[...doc({clear:0}),claim({kind:'absence',after:happens('edit','edited'),until:happens('approve','approved'),never:happens('publish','published')})],{sizes:[2]})
// ── 任務分派：系統挑一個還有空的人；人離職時他的任務要重新分派
const tasks=({stockCap=1,unassign=1,by='text'}={})=>{const idT=T;return[noun('agents',list({id:idT},{identity:'id'}),{initial:[]}),noun('taskOwner',{...T,optional:true}),noun('tasks',list({id:T,owner:{...T,optional:true},done:Bool},{identity:'id'}),{initial:[]}),noun('capacity',{type:'integer',min:'1'},{initial:'1'}),
 noun('person',T),noun('taskId',T),noun('newTask',T),noun('picked',{type:'ref',list:'agents'}),
 operation('hire',['person'],[bad('already'),ok('hired',['agents'])]),operation('leave',['person'],[bad('unknown'),ok('left',['agents','tasks'])]),
 operation('createTask',[],[ok('created',['tasks'],{choices:[{noun:'newTask',fresh:true}]})]),
 operation('assign',['taskId'],[bad('notWaiting'),bad('nobodyFree'),ok('assigned',['tasks'],{choices:[{noun:'picked'}]})]),operation('finish',['taskId'],[bad('notAssigned'),ok('finished',['tasks'])]),
 cond('hire','already','newPerson',not(ex('agents','a',eq(f('a','id'),n('person'))))),cond('leave','unknown','known',ex('agents','a',eq(f('a','id'),n('person')))),
 cond('assign','notWaiting','waiting',ex('tasks','t',all(eq(f('t','id'),n('taskId')),not(is(f('t','owner'))),not(f('t','done'))))),
 cond('assign','nobodyFree','someoneFree',ex('agents','a',op('lt',{op:'count',list:'tasks',as:'t',where:all(is(f('t','owner')),eq(f('t','owner'),f('a','id')),not(f('t','done')))},n('capacity')))),
 rule({anchors:[A('assign','choice','assigned','pickedIsFree')],expression:{predicates:{pickedIsFree:{predicate:op('lt',{op:'count',list:'tasks',as:'t',where:all(is(f('t','owner')),eq(f('t','owner'),n('picked')),not(f('t','done')))},n('capacity'))}}}}),
 cond('finish','notAssigned','assigned2',ex('tasks','t',all(eq(f('t','id'),n('taskId')),is(f('t','owner')),not(f('t','done'))))),
 eff('hire','hired',{agents:{edit:{add:[{record:{id:n('person')}}]}}}),eff('leave','left',{agents:{edit:{remove:{as:'a',where:eq(f('a','id'),n('person'))}}},...(unassign?{tasks:{edit:{change:{as:'t',where:all(is(f('t','owner')),eq(f('t','owner'),n('person')),not(f('t','done'))),set:{owner:absent}}}}}:{tasks:n('tasks')})}),
 eff('createTask','created',{tasks:{edit:{add:[{record:{id:n('newTask'),owner:absent,done:bool(false)}}]}}}),eff('assign','assigned',{tasks:{edit:{change:{as:'t',where:eq(f('t','id'),n('taskId')),set:{owner:n('picked')}}}}}),
 eff('finish','finished',{tasks:{edit:{change:{as:'t',where:eq(f('t','id'),n('taskId')),set:{done:bool(true)}}}}}),
 must('assign',{each:['taskId']}),must('finish',{each:['taskId']})]}
const busy={op:'forall',list:'agents',as:'a',holds:op('lte',{op:'count',list:'tasks',as:'t',where:all(is(f('t','owner')),eq(f('t','owner'),f('a','id')),not(f('t','done')))},n('capacity'))}
go('k1','每個人手上的任務不超過上限','成立',[...tasks(),claim({kind:'invariant',assert:busy})],{sizes:[1,2]})
go('k2','沒做完的任務，負責人一定還在職','成立',[...tasks(),claim({kind:'invariant',assert:{op:'forall',list:'tasks',as:'t',holds:any(f('t','done'),not(is(f('t','owner'))),ex('agents','a',eq(f('a','id'),f('t','owner'))))}})],{sizes:[1,2]})
go('k3','同 k2，改錯：離職沒有收回任務','不成立',[...tasks({unassign:0}),claim({kind:'invariant',assert:{op:'forall',list:'tasks',as:'t',holds:any(f('t','done'),not(is(f('t','owner'))),ex('agents','a',eq(f('a','id'),f('t','owner'))))}})],{sizes:[1]})
go('k4','每一件任務最後會做完','不成立（可以一直沒有人在職）',[...tasks(),claim({kind:'eventually',for:['taskId'],when:ex('tasks','t',eq(f('t','id'),n('taskId'))),assert:ex('tasks','t',all(eq(f('t','id'),n('taskId')),f('t','done')))})],{sizes:[1]})
