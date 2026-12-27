// specdesk-spec（main ef37316）的章節改寫成操作：Lifecycle 用原本的檔案，名詞的型別照原本的，操作、effect、起始值和主張都是我寫的（驗證用）。
import { n,f,op,int,en,bool,eq,not,all,any,T,Nat,Bool,list,enumT,noun,rule,operation,A,ok,bad,happens } from '../engine/b.mjs'
import { readFileSync, readdirSync } from 'node:fs'
const dir=new URL('./lifecycles/',import.meta.url).pathname,L=Object.fromEntries(readdirSync(dir).map(x=>{const{id,...data}=JSON.parse(readFileSync(dir+x,'utf8'));return[data.machines[data.root].key,{id,product:data}]}))
export const lifecycles=L
const life=key=>({kind:'lifecycle',data:{key,...L[key]}}),env=(key,changes=[],x={})=>({key,kind:'failure',source:'environment',changes,...x}),ev=(l,event,whenUnavailable)=>({events:[{lifecycleId:l,event,...(whenUnavailable?{whenUnavailable}:{})}]})
export const at=(l,member,...s)=>({state:{lifecycleId:l,...(member?{member}:{})},in:s})
const conds=(o,x,kind='condition')=>Object.entries(x).map(([k,p])=>rule({anchors:[A(o,p.perm?'permission':kind,p.out??k,o+'_'+k)],expression:{predicates:{[o+'_'+k]:{predicate:p.perm??p.p??p}}}})),eff=(o,k,set)=>rule({anchors:[A(o,'effect',k)],expression:{effects:[{outcome:k,set}]}}),must=(o,x={})=>rule({anchors:[{operationId:o,kind:'mustRun',...x}]}),claims=x=>rule({expression:{claims:x}}),pred=(k,p)=>rule({expression:{predicates:{[k]:{predicate:p}}}}),P=k=>({predicate:k}),plus=(k,d)=>op('add',n(k),int(d)),minus=(k,d)=>op('sub',n(k),int(d)),ex=(l,holds)=>({op:'exists',list:l,as:'x',...(holds?{holds}:{})}),cnt=(l,w)=>({op:'count',list:l,as:'x',...(w?{where:w}:{})})
// ── A 變更集（23 章）：真實的 changeSet Lifecycle（status × sync）
const S=(...s)=>at('changeSet','status',...s),Y=(...s)=>at('changeSet','sync',...s)
export const changeSet=({counters=true,creates=false}={})=>[life('changeSet'),noun('approvalsRequired',Nat,{initial:'1'}),noun('approvalsGiven',Nat,{initial:'0'}),noun('hasChanges',Bool,{initial:false}),noun('changesOutsideWorkspace',Bool,{initial:false}),noun('mergedResultValid',Bool,{outside:'free'}),noun('actorMayMerge',Bool),noun('actorIsAuthor',Bool),noun('actorMayAbandon',Bool),noun('touchesOutside',Bool),
 ...(counters?[noun('openBlockingThreads',Nat,{initial:'0'}),noun('unconfirmedImpacts',Nat,{initial:'0'}),noun('newImpacts',{type:'integer',min:'0',max:'2'})]:[]),
 ...(creates?[operation('openChangeSet',[],[ok('opened',['approvalsGiven','hasChanges'],{creates:'changeSet'})]),eff('openChangeSet','opened',{approvalsGiven:int(0),hasChanges:bool(false)})]:[]),
 operation('markReady',['actorIsAuthor'],[bad('forbidden'),bad('notDraft'),ok('ready',[],ev('changeSet','markReady','notDraft'))]),conds('markReady',{forbidden:{perm:eq(n('actorIsAuthor'),bool(true))}}),
 operation('write',['touchesOutside',...(counters?['newImpacts']:[])],[bad('notOpen'),ok('written',['approvalsGiven','hasChanges','changesOutsideWorkspace',...(counters?['unconfirmedImpacts']:[])],ev('changeSet','write','notOpen'))]),eff('write','written',{approvalsGiven:int(0),hasChanges:bool(true),changesOutsideWorkspace:any(eq(n('changesOutsideWorkspace'),bool(true)),eq(n('touchesOutside'),bool(true))),...(counters?{unconfirmedImpacts:n('newImpacts')}:{})}),
 operation('syncTarget',[],[bad('notOpen'),env('conflicted',[],ev('changeSet','syncConflicted','notOpen')),ok('synced')]),
 operation('resolveConflicts',[],[bad('nothingToResolve'),ok('resolved',['approvalsGiven','hasChanges'],ev('changeSet','resolveConflicts','nothingToResolve'))]),eff('resolveConflicts','resolved',{approvalsGiven:int(0),hasChanges:bool(true)}),
 operation('approve',['actorIsAuthor'],[bad('ownChange'),bad('notReady'),ok('approved',['approvalsGiven'])]),conds('approve',{notReady:S('ready'),ownChange:{perm:eq(n('actorIsAuthor'),bool(false))}}),eff('approve','approved',{approvalsGiven:plus('approvalsGiven',1)}),
 ...(counters?[operation('withdrawApproval',[],[bad('notReady'),bad('noApproval'),ok('withdrawn',['approvalsGiven'])]),conds('withdrawApproval',{notReady:S('ready'),noApproval:op('gt',n('approvalsGiven'),int(0))}),eff('withdrawApproval','withdrawn',{approvalsGiven:minus('approvalsGiven',1)}),
  operation('openThread',[],[ok('opened',['openBlockingThreads'])]),eff('openThread','opened',{openBlockingThreads:plus('openBlockingThreads',1)}),operation('resolveThread',[],[bad('none'),ok('done',['openBlockingThreads'])]),conds('resolveThread',{none:op('gt',n('openBlockingThreads'),int(0))}),eff('resolveThread','done',{openBlockingThreads:minus('openBlockingThreads',1)}),
  operation('confirmImpact',[],[bad('none'),ok('done',['unconfirmedImpacts'])]),conds('confirmImpact',{none:op('gt',n('unconfirmedImpacts'),int(0))}),eff('confirmImpact','done',{unconfirmedImpacts:minus('unconfirmedImpacts',1)})]:[]),
 operation('merge',['actorMayMerge'],[bad('notOpen'),bad('refused',ev('changeSet','mergeRefused','notOpen')),ok('accepted',[],ev('changeSet','mergeAccepted','refused'))]),conds('merge',{permission:{perm:eq(n('actorMayMerge'),bool(true)),out:'refused'},empty:{p:eq(n('hasChanges'),bool(true)),out:'refused'},outside:{p:eq(n('changesOutsideWorkspace'),bool(false)),out:'refused'},conflicts:{p:Y('inSync'),out:'refused'},approvals:{p:op('gte',n('approvalsGiven'),n('approvalsRequired')),out:'refused'},...(counters?{threads:{p:eq(n('openBlockingThreads'),int(0)),out:'refused'},impacts:{p:eq(n('unconfirmedImpacts'),int(0)),out:'refused'}}:{}),result:{p:eq(n('mergedResultValid'),bool(true)),out:'refused'}}),
 operation('mergeAgain',[],[bad('notUnknown'),ok('pushed',[],ev('changeSet','mergeAgain','notUnknown'))]),
 operation('fetchResult',[],[bad('nothingPending'),env('notLanded',[],ev('changeSet','confirmedNotLanded','nothingPending')),ok('landed',[],ev('changeSet','confirmedLanded','nothingPending'))]),must('fetchResult'),
 operation('abandon',['actorMayAbandon'],[bad('forbidden'),bad('closed'),ok('abandoned',[],ev('changeSet','abandon','closed'))]),conds('abandon',{forbidden:{perm:eq(n('actorMayAbandon'),bool(true))}}),
 claims({
  A1:{kind:'invariant',assert:any(not(S('pushing','resultUnknown','merged')),op('gte',n('approvalsGiven'),n('approvalsRequired')))},
  A2:{kind:'invariant',assert:any(not(happens('merge','accepted')),Y('inSync'))},
  A3:{kind:'absence',after:any(happens('write','written'),happens('resolveConflicts','resolved')),until:happens('approve','approved'),never:happens('merge','accepted')},
  A4:{kind:'recoverability',when:S('draft','ready','pushing','resultUnknown','abandonedPending'),assert:S('merged','abandoned')},
  A5:{kind:'reachability',assert:S('merged')},
  A6:{kind:'eventually',when:S('resultUnknown'),assert:not(S('resultUnknown'))},
  A7:{kind:'absence',after:S('abandoned'),never:not(S('abandoned'))},
  A8:{kind:'absence',after:happens('markReady','ready'),never:S('draft')},
  A9:{kind:'absence',after:S('resultUnknown','pushing'),until:not(S('resultUnknown','pushing')),never:happens('write','written')},
  A10:{kind:'invariant',assert:any(not(happens('merge','accepted')),eq(n('hasChanges'),bool(true)))},
  A11:{kind:'eventually',when:S('pushing'),assert:not(S('pushing'))},
  ...(counters?{A12:{kind:'invariant',assert:any(not(happens('merge','accepted')),all(eq(n('openBlockingThreads'),int(0)),eq(n('unconfirmedImpacts'),int(0))))}}:{}),
 })]
export const changeSetText={A1:'開始 push 之後，核准數一定夠（bebf64＋393b5f）',A2:'有未解的衝突時不能 merge（conflictBlocksMerge，原本就有的 assertion）',A3:'寫入或解衝突之後，重新核准之前不能 merge（4231c7）',A4:'任何時候都還能走到結束（canFinish，原本就有的 assertion）',A5:'走得到已 merge（canMerge，原本就有的 assertion）',A6:'push 結果不明，最後一定會判定（ae3cce）',A7:'放棄是終點（66529f、abandonedIsFinal）',A8:'標成可以審查之後不會回到草稿（d850ef、readyNeverBackToDraft）',A9:'push 進行中、結果不明時不能寫入（ae3cce、noWriteWhileMerging）',A10:'空的變更集不能 merge（表 mergeRestrictions）',A11:'正在 push 最後一定有結果（ae3cce）',A12:'有阻擋性留言串或沒確認的影響時不能 merge（表 mergeRestrictions）'}
// ── B token（22、29 章）：真實的 token Lifecycle
const TK=(...s)=>at('token',undefined,...s),Reason=enumT('owner','project_admin','cli','max_lifetime','member_removed','account_deactivated'),Act=enumT('write','approve','finalize','changesetMerge','handoffDeliver')
export const token=({creates=false,ids=false}={})=>{const id=ids?['tokenId']:[];return[life('token'),noun('tokenLifetimeDays',{type:'integer',min:'1'},{outside:'fixed'}),noun('maxLifetimeDays',{type:'integer',min:'1',max:'3650'},{initial:'365'}),noun('newMax',{type:'integer',min:'1',max:'3650'}),noun('tokenType',enumT('agent','personal'),{outside:'fixed'}),noun('permissionSelected',Bool,{initial:true}),noun('newSelected',Bool),noun('permissionAction',Act),noun('ownerHoldsPermission',Bool,{outside:'free'}),noun('actorIsAdmin',Bool),noun('revokeReason',Reason),noun('revokeLog',list({at:{type:'integer',min:'0'},reason:Reason}),{initial:[]}),...(ids?[noun('tokenId',T)]:[]),
 ...(creates?[operation('createToken',[],[ok('created',['permissionSelected'],{creates:'token'})]),eff('createToken','created',{permissionSelected:bool(true)})]:[]),
 operation('adjustToken',[...id,'newSelected'],[bad('notActive'),ok('adjusted',['permissionSelected'],ev('token','adjust','notActive'))]),eff('adjustToken','adjusted',{permissionSelected:n('newSelected')}),
 ...[['revokeOwn','owner'],['revokeByAdmin','project_admin'],['revokeByCli','cli']].flatMap(([o,why])=>[operation(o,[...id,...(o==='revokeByAdmin'?['actorIsAdmin']:[])],[...(o==='revokeByAdmin'?[bad('forbidden')]:[]),bad('notActive'),ok('revoked',['revokeLog'],ev('token','revoke','notActive'))]),...(o==='revokeByAdmin'?[conds(o,{forbidden:{perm:eq(n('actorIsAdmin'),bool(true))}})]:[]),eff(o,'revoked',{revokeLog:{edit:{add:[{record:{at:int(0),reason:en(why)}}]}}})]),
 operation('setMaxLifetime',['newMax'],[ok('changed',['maxLifetimeDays']),ok('changedAndRevoked',['maxLifetimeDays','revokeLog'],ev('token','maxLifetimeLowered'))]),rule({anchors:[A('setMaxLifetime','condition')],expression:{predicates:{mustRevoke:{predicate:all(TK('active'),op('gt',n('tokenLifetimeDays'),n('newMax')))}}},decisionTable:{key:'lowerMax',inputs:['mustRevoke'],hitPolicy:'unique',outputs:[{key:'result',type:{outcome:true}}],rules:[{key:'revoke',when:{mustRevoke:true},then:{result:'changedAndRevoked'}},{key:'keep',when:{mustRevoke:false},then:{result:'changed'}}]}}),eff('setMaxLifetime','changed',{maxLifetimeDays:n('newMax')}),eff('setMaxLifetime','changedAndRevoked',{maxLifetimeDays:n('newMax'),revokeLog:{edit:{add:[{record:{at:int(0),reason:en('max_lifetime')}}]}}}),
 operation('removeOwner',[],[ok('removed',[],ev('token','ownerRemoved','stillRemoved')),bad('stillRemoved')]),operation('disableOwner',[],[ok('disabled',[],ev('token','ownerDisabled','stillDisabled')),bad('stillDisabled')]),operation('restoreOwner',[],[ok('restored')]),
 operation('useToken',[...id,'permissionAction'],[bad('denied'),ok('used')]),conds('useToken',{active:{p:TK('active'),out:'denied'},selected:{p:eq(n('permissionSelected'),bool(true)),out:'denied'},owner:{p:eq(n('ownerHoldsPermission'),bool(true)),out:'denied'},grantable:{p:any(eq(n('tokenType'),en('personal')),any(eq(n('permissionAction'),en('write')),eq(n('permissionAction'),en('handoffDeliver')))),out:'denied'}}),
 claims({
  B1:{kind:'absence',after:TK('revoked','expired','ownerGone'),never:happens('useToken','used')},
  B2:{kind:'invariant',assert:any(not(TK('active')),op('lte',n('tokenLifetimeDays'),n('maxLifetimeDays'))),assume:op('lte',n('tokenLifetimeDays'),n('maxLifetimeDays'))},
  B3:{kind:'absence',after:any(happens('setMaxLifetime','changedAndRevoked'),TK('ownerGone')),never:TK('active')},
  B4:{kind:'invariant',assert:any(not(TK('revoked')),op('gt',cnt('revokeLog'),int(0)))},
  B5:{kind:'reachability',assert:TK('revoked')},
  B6:{kind:'invariant',assert:any(not(happens('useToken','used',{permissionAction:en('approve')})),eq(n('tokenType'),en('personal')))},
  B7:{kind:'invariant',assert:any(not(happens('useToken','used')),eq(n('ownerHoldsPermission'),bool(true)))},
  B8:{kind:'recoverability',when:TK('active'),assert:TK('revoked')},
 })]}
export const tokenText={B1:'撤銷、到期或擁有者離開之後不能再用（71df99、4b8418、9b0038）',B2:'有效的 token 總效期不超過目前的最長效期（52be21）',B3:'因為調低最長效期或擁有者離開而失效的，調回來也不會恢復（52be21、9b0038）',B4:'被撤銷的都有操作紀錄（23b899）',B5:'有效的 token 走得到已撤銷（canRevoke，原本就有的 assertion）',B6:'Agent token 不能用來核准（2d9631）',B7:'本人失去權限，token 立即失去（c3bb3c）',B8:'有效的 token 隨時都還能撤銷（71df99）'}
// ── C 主題和 Rule 的刪除（12、11 章）：清單，沒有 Lifecycle
const TS=enumT('active','archived'),mine=x=>ex('topics',x?all(eq(f('x','id'),n('topicId')),x):eq(f('x','id'),n('topicId'))),setT=set=>({topics:{edit:{change:{as:'x',where:eq(f('x','id'),n('topicId')),set}}}})
export const topics=()=>[noun('topics',list({id:T,status:TS,inBase:Bool},{identity:'id'}),{initial:[]}),noun('topicId',T),noun('newTopicId',T),noun('abandoned',Bool,{initial:false}),noun('rules',list({id:T,deleted:Bool},{identity:'id'}),{initial:[]}),noun('ruleId',T),noun('newRuleId',T),noun('featureDeleted',Bool,{initial:false}),
 operation('createTopic',[],[bad('closed'),ok('created',['topics'],{choices:[{noun:'newTopicId',fresh:true}]})]),conds('createTopic',{closed:eq(n('abandoned'),bool(false))}),eff('createTopic','created',{topics:{edit:{add:[{record:{id:n('newTopicId'),status:en('active'),inBase:bool(false)}}]}}}),
 operation('archiveTopic',['topicId'],[bad('missing'),ok('archived',['topics'])]),conds('archiveTopic',{missing:mine()}),eff('archiveTopic','archived',setT({status:en('archived')})),operation('reopenTopic',['topicId'],[bad('missing'),ok('reopened',['topics'])]),conds('reopenTopic',{missing:mine()}),eff('reopenTopic','reopened',setT({status:en('active')})),
 operation('mergeTopics',[],[bad('closed'),ok('merged',['topics'])]),conds('mergeTopics',{closed:eq(n('abandoned'),bool(false))}),eff('mergeTopics','merged',{topics:{edit:{change:{as:'x',set:{inBase:bool(true)}}}}}),
 operation('abandonTopics',[],[ok('abandoned',['topics','abandoned'])]),eff('abandonTopics','abandoned',{topics:{edit:{remove:{as:'x',where:eq(f('x','inBase'),bool(false))}}},abandoned:bool(true)}),
 operation('createRule',[],[ok('created',['rules'],{choices:[{noun:'newRuleId',fresh:true}]})]),eff('createRule','created',{rules:{edit:{add:[{record:{id:n('newRuleId'),deleted:bool(false)}}]}}}),...[['deleteRule',true],['restoreRule',false]].flatMap(([o,v])=>[operation(o,['ruleId'],[bad('missing'),ok('done',['rules'])]),conds(o,{missing:ex('rules',eq(f('x','id'),n('ruleId')))}),eff(o,'done',{rules:{edit:{change:{as:'x',where:eq(f('x','id'),n('ruleId')),set:{deleted:bool(v)}}}}})]),
 operation('deleteFeature',[],[ok('done',['featureDeleted'])]),eff('deleteFeature','done',{featureDeleted:bool(true)}),operation('restoreFeature',[],[ok('done',['featureDeleted'])]),eff('restoreFeature','done',{featureDeleted:bool(false)}),
 claims({
  C1:{kind:'invariant',assert:any(eq(n('abandoned'),bool(false)),{op:'forall',list:'topics',as:'x',holds:eq(f('x','inBase'),bool(true))})},
  C2:{kind:'recoverability',for:['topicId'],when:mine(eq(f('x','status'),en('archived'))),assert:mine(eq(f('x','status'),en('active')))},
  C3:{kind:'recoverability',for:['ruleId'],when:ex('rules',all(eq(f('x','id'),n('ruleId')),eq(f('x','deleted'),bool(true)))),assert:ex('rules',all(eq(f('x','id'),n('ruleId')),eq(f('x','deleted'),bool(false))))},
  C4:{kind:'absence',for:['topicId'],after:all(mine(eq(f('x','inBase'),bool(true)))),never:not(mine())},
 })]
export const topicsText={C1:'放棄之後，只存在變更集裡的主題都刪掉了（b2cdf5）',C2:'已封存的主題可以改回進行中（8cb292）',C3:'刪除的 Rule 可以用同一個 ID 復原（8be07a）',C4:'已經 merge 的主題不會因為放棄變更集而消失（b2cdf5）'}
// ── D 豁免（11 §7）：digest、finding
export const waiver=()=>[noun('nodeDigest',T,{initial:'d0'}),noun('boundDigest',T,{initial:'d0'}),noun('waived',Bool,{initial:false}),noun('findingPresent',Bool,{outside:'free'}),noun('newDigest',T),noun('mayFinalize',Bool),noun('isAgent',Bool),pred('effective',all(eq(n('waived'),bool(true)),eq(n('boundDigest'),n('nodeDigest')),eq(n('findingPresent'),bool(true)))),
 operation('waive',['mayFinalize','isAgent'],[bad('forbidden'),bad('nothingToWaive'),ok('waived',['waived','boundDigest'])]),conds('waive',{forbidden:{perm:all(eq(n('mayFinalize'),bool(true)),eq(n('isAgent'),bool(false)))},nothingToWaive:eq(n('findingPresent'),bool(true))}),eff('waive','waived',{waived:bool(true),boundDigest:n('nodeDigest')}),
 operation('editContent',[],[ok('edited',['nodeDigest'],{choices:[{noun:'newDigest',fresh:true}]})]),eff('editContent','edited',{nodeDigest:n('newDigest')}),operation('editNotes',[],[ok('edited')]),
 claims({
  D1:{kind:'absence',after:happens('editContent','edited'),until:happens('waive','waived'),never:P('effective')},
  D2:{kind:'absence',after:all(happens('editNotes','edited'),P('effective')),until:any(happens('editContent','edited'),eq(n('findingPresent'),bool(false))),never:not(P('effective'))},
  D3:{kind:'invariant',assert:any(not(happens('waive','waived',{isAgent:bool(true)})),eq(n('waived'),bool(false)))},
 })]
export const waiverText={D1:'綁定的內容改了之後，重新豁免之前豁免不算數（72d519）',D2:'只改說明時豁免不失效（ef8df3）',D3:'Agent 不能豁免（c7360a）'}
// ── E 正式證據和 Design System 切換（13、14 章）
export const evidence=()=>[noun('currentVersion',T,{initial:'v0'}),noun('draftVersion',T,{initial:'v0'}),noun('newVersion',T),noun('capturedVersion',{...T,optional:true},{initial:null}),noun('missingEvidenceCount',Nat,{initial:'1'}),noun('packageLoads',Bool,{outside:'free'}),pred('upToDate',all(op('isPresent',n('capturedVersion')),eq(n('capturedVersion'),n('draftVersion')))),
 operation('switchVersion',[],[ok('switched',['draftVersion'],{choices:[{noun:'newVersion',fresh:true}]})]),eff('switchVersion','switched',{draftVersion:n('newVersion')}),
 operation('capture',[],[bad('packageBroken'),env('rendererFailed'),ok('captured',['capturedVersion'])]),conds('capture',{packageBroken:eq(n('packageLoads'),bool(true))}),eff('capture','captured',{capturedVersion:n('draftVersion')}),must('capture'),
 operation('mergeVersion',[],[bad('evidenceStale'),ok('merged',['currentVersion'])]),conds('mergeVersion',{evidenceStale:P('upToDate')}),eff('mergeVersion','merged',{currentVersion:n('draftVersion')}),
 claims({
  E1:{kind:'invariant',assert:any(not(happens('mergeVersion','merged')),P('upToDate'))},
  E2:{kind:'absence',after:happens('switchVersion','switched'),until:happens('mergeVersion','merged'),never:eq(n('currentVersion'),n('draftVersion'))},
  E3:{kind:'eventually',when:not(P('upToDate')),assert:P('upToDate')},
  E4:{kind:'recoverability',when:not(P('upToDate')),assert:P('upToDate')},
 })]
export const evidenceText={E1:'證據不是最新的不能 merge（c351c7）',E2:'切換的版本要等 merge 才成為目前的版本（5a86e2）',E3:'渲染輸入改了之後，證據最後會補拍（f960a2、8f077c）',E4:'證據過期之後隨時都還補得回來（8f077c）'}
const F=x=>x.flat(Infinity)
export const all5=[['變更集',F(changeSet()),changeSetText],['token',F(token()),tokenText],['主題和 Rule',F(topics()),topicsText],['豁免',F(waiver()),waiverText],['證據和版本',F(evidence()),evidenceText]]
