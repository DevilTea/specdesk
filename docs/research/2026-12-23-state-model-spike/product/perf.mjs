import { load, check, stats } from '../engine/model-before-d503.mjs'; import { refund, waitlist, stock } from '../engine/examples.mjs'; import { changeSet, token, topics } from './specs.mjs'
const [what,pm]=process.argv.slice(2),big={maxStates:400000,maxMs:60000,grow:0,pm:pm!=='proto'},I={
 'w-inv5':[waitlist,'confirmedWithinCapacity',{size:5}],'w-ev4':[waitlist,'vacancyGetsFilled',{size:4}],'o-inv3':[stock,'reservedWithinStock',{size:3}],'o-ev2':[stock,'reservationEnds',{size:2}],
 'refund3':[refund,'failedShipmentIsRefunded',{}],'refund1000':[refund,'failedShipmentIsRefunded',{},D=>{D.nouns.maxAttempts.initial='1000'}],
 'cs-A1':[changeSet(),'A1',{numLimit:2,size:2}],'cs-A3':[changeSet(),'A3',{numLimit:2,size:2}],'cs-A6':[changeSet(),'A6',{numLimit:2,size:2}],'tk-B2':[token(),'B2',{size:2}],'tp-C2':[topics(),'C2',{size:3}]}
const[b,c,o,f]=I[what],D=load(b);f?.(D);const u=process.cpuUsage(),r=await check(D,c,{...big,...o}),v=process.cpuUsage(u),ms=Math.round((v.user+v.system)/1000);console.log([what,pm??'產品',r.verdict,r.states,r.edges,ms,Math.round(r.edges/ms*1000),stats.evaluate,stats.hit].join('\t'))
