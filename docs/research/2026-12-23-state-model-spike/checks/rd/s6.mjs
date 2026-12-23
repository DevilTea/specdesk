import {n,f,op,int,en,eq,happens,claim,ask} from './h.mjs'
import { subs } from './s1.mjs'
ask('a2 取消之後不會再扣款（照直覺寫）','沒有查完',[...subs({clock:0}),claim({kind:'absence',for:['subId'],after:happens('cancel','cancelled',{subId:n('subId')}),never:happens('charge','charged',{subId:n('subId')})})],{oracle:false,maxStates:4000})
ask('a4 重試次數不超過上限（照直覺寫）','沒有查完',[...subs({clock:0}),claim({kind:'invariant',assert:{op:'forall',list:'subs',as:'s',holds:op('lte',f('s','attempts'),n('retryLimit'))}})],{oracle:false,maxStates:4000})
