// 真實規格裡會碰到「一對多」和「日期參數」的兩章（操作和主張是我寫的）
import { n,f,op,int,en,bool,dur,eq,not,all,any,T,Nat,Bool,Inst,Dur,list,enumT,noun,rule,operation,A,ok,bad,happens } from '../engine/b.mjs'
const conds=(o,x)=>Object.entries(x).map(([k,p])=>rule({anchors:[A(o,p.perm?'permission':'condition',p.out??k,o+'_'+k)],expression:{predicates:{[o+'_'+k]:{predicate:p.perm??p.p??p}}}})),eff=(o,k,set)=>rule({anchors:[A(o,'effect',k)],expression:{effects:[{outcome:k,set}]}}),claims=x=>rule({expression:{claims:x}}),must=(o,x={})=>rule({anchors:[{operationId:o,kind:'mustRun',...x}]})
const cat=(as,x)=>({op:'exists',list:'categories',as,...(x?{holds:x}:{})}),given=c=>({op:'count',list:'approvals',as:'a',where:eq(f('a','category'),c)})
// F：每個被改到的分類各要 N 位有效的核准；同一個人只算一次（bebf64、4231c7）
export const approvals=({dup=true}={})=>[noun('categories',list({id:T,required:{type:'integer',min:'0',max:'2'}},{identity:'id'}),{initial:[]}),noun('approvals',list({id:T,category:{type:'ref',list:'categories'},by:T}, {identity:'id'}),{initial:[]}),noun('merged',Bool,{initial:false}),noun('categoryId',T),noun('approver',T),noun('newApproval',T),noun('required',{type:'integer',min:'0',max:'2'}),
 operation('touchCategory',['categoryId','required'],[bad('closed'),bad('already'),ok('touched',['categories'])]),conds('touchCategory',{closed:eq(n('merged'),bool(false)),already:not(cat('c',eq(f('c','id'),n('categoryId'))))}),eff('touchCategory','touched',{categories:{edit:{add:[{record:{id:n('categoryId'),required:n('required')}}]}}}),
 operation('approveCategory',['categoryId','approver'],[bad('closed'),bad('notTouched'),...(dup?[bad('already')]:[]),ok('approved',['approvals'],{choices:[{noun:'newApproval',fresh:true}]})]),conds('approveCategory',{closed:eq(n('merged'),bool(false)),notTouched:cat('c',eq(f('c','id'),n('categoryId'))),...(dup?{already:not({op:'exists',list:'approvals',as:'a',holds:all(eq(f('a','category'),n('categoryId')),eq(f('a','by'),n('approver')))})}:{})}),eff('approveCategory','approved',{approvals:{edit:{add:[{record:{id:n('newApproval'),category:n('categoryId'),by:n('approver')}}]}}}),
 operation('writeAgain',[],[bad('closed'),ok('written',['approvals'])]),conds('writeAgain',{closed:eq(n('merged'),bool(false))}),eff('writeAgain','written',{approvals:{edit:{remove:{as:'a'}}}}),
 operation('mergeAll',[],[bad('notApproved'),ok('merged',['merged'])]),conds('mergeAll',{notApproved:{op:'forall',list:'categories',as:'c',holds:op('gte',given(f('c','id')),f('c','required'))}}),eff('mergeAll','merged',{merged:bool(true)}),
 claims({
  F1:{kind:'invariant',assert:any(eq(n('merged'),bool(false)),{op:'forall',list:'categories',as:'c',holds:op('gte',given(f('c','id')),f('c','required'))})},
  F2:{kind:'invariant',assert:{op:'forall',list:'approvals',as:'a',holds:not({op:'exists',list:'approvals',as:'b',holds:all(op('neq',f('a','id'),f('b','id')),eq(f('a','category'),f('b','category')),eq(f('a','by'),f('b','by')))})}},
  F3:{kind:'recoverability',when:eq(n('merged'),bool(false)),assert:eq(n('merged'),bool(true))},
 })]
// G：token 的到期日（387e78、4b8418、52be21）：到期時間是建立時給的參數
export const expiry=({future=true,max=true,check=true}={})=>[noun('now',Inst,{outside:'increasing'}),noun('expiresAt',Inst),noun('tokenExpiresAt',{...Inst,optional:true},{initial:null}),noun('createdAt',{...Inst,optional:true},{initial:null}),noun('maxLifetime',Dur,{initial:'P365D'}),noun('usedLate',Bool,{initial:false}),
 operation('createToken',['expiresAt','now'],[bad('exists'),...(future?[bad('notInFuture')]:[]),...(max?[bad('tooLong')]:[]),ok('created',['tokenExpiresAt','createdAt'])]),conds('createToken',{exists:not(op('isPresent',n('tokenExpiresAt'))),...(future?{notInFuture:op('gt',n('expiresAt'),n('now'))}:{}),...(max?{tooLong:op('lte',n('expiresAt'),op('add',n('now'),n('maxLifetime')))}:{})}),eff('createToken','created',{tokenExpiresAt:n('expiresAt'),createdAt:n('now')}),
 operation('useToken',['now'],[bad('denied'),ok('used')]),conds('useToken',{denied:all(op('isPresent',n('tokenExpiresAt')),...(check?[op('lt',n('now'),n('tokenExpiresAt'))]:[]))}),
 claims({
  G1:{kind:'invariant',assert:any(not(happens('useToken','used')),op('lt',n('now'),n('tokenExpiresAt')))},
  G2:{kind:'invariant',assert:any(not(op('isPresent',n('tokenExpiresAt'))),op('lte',n('tokenExpiresAt'),op('add',n('createdAt'),n('maxLifetime'))))},
  G3:{kind:'reachability',assert:happens('useToken','used')},
  G4:{kind:'invariant',assert:any(not(op('isPresent',n('tokenExpiresAt'))),op('gt',n('tokenExpiresAt'),n('createdAt')))},
 })]
