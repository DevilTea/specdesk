import { n,op,int,eq,all,Nat,noun,operation,A,ok,bad,eff,cond,must,claim,run } from './b.mjs'
console.log('== 自己補的：要付的金額不在試過的值裡（63）')
const pay=[noun('owed',Nat,{initial:'100'}),noun('amount',Nat),operation('payOff',['amount'],[bad('wrongAmount'),ok('paid',['owed'])]),cond('payOff','wrongAmount','exact',all(eq(op('add',n('amount'),int(37)),n('owed')),op('gt',n('owed'),int(0)))),eff('payOff','paid',{owed:int(0)}),must('payOff')]
run('折 37 之後付清：最後一定還清（不能說停在這裡）',[...pay,claim({kind:'eventually',when:op('gt',n('owed'),int(0)),assert:eq(n('owed'),int(0))})])
run('折 37 之後付清：還有路可以還清（不能說沒有路）',[...pay,claim({kind:'recoverability',when:op('gt',n('owed'),int(0)),assert:eq(n('owed'),int(0))})])
import { en,any,not,Bool,Inst,enumT } from './b.mjs'
console.log('== 自己補的：用做不到的參數一直試，不算有做')
run('一直用不對的選項去試，不算有做',[noun('done',Bool,{initial:false}),noun('now',Inst,{outside:'increasing'}),noun('way',enumT('X','Y')),operation('finish',['way','now'],[bad('wrongWay'),ok('finished',['done'])]),cond('finish','wrongWay','rightWay',eq(n('way'),en('X'))),eff('finish','finished',{done:{literal:{type:'boolean',value:true}}}),must('finish'),claim({kind:'eventually',when:not(n('done')),assert:any(n('done'),op('lt',n('now'),n('now')))})])
