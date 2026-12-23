// 七章規格加上「屬於誰」。omit：故意漏寫的名詞；true 是都沒寫
import { changeSet, token, topics, waiver, evidence, changeSetText, tokenText, topicsText, waiverText, evidenceText } from './specs.mjs'
import { approvals, expiry } from './specs2.mjs'
const cs={lifecycleId:'changeSet'},tk={lifecycleId:'token'},by=noun=>({noun}),T={type:'text'}
const need=(k,b)=>[...b.flat(Infinity),...(k?[{kind:'noun',data:{key:k,type:T}}]:[])]
// 補拍要說是哪一個變更集的：capture 帶 changeSetId，each 列它
const evidence2=()=>need('changeSetId',evidence()).map(x=>{x=structuredClone(x);if(x.kind==='operation'&&x.data.key==='capture')x.data.params=[...(x.data.params??[]),'changeSetId'];if(x.kind==='rule')for(const a of x.data.anchors??[])if(a.kind==='mustRun')a.each=['changeSetId'];return x})
export const chapters=[
 {name:'變更集',make:()=>need(null,changeSet({creates:true})).map(x=>{x=structuredClone(x);if(process.env.NOEACH)return x;if(x.kind==='rule')for(const a of x.data.anchors??[])if(a.kind==='mustRun')a.each=[cs];return x}),per:{approvalsGiven:cs,hasChanges:cs,changesOutsideWorkspace:cs,openBlockingThreads:cs,unconfirmedImpacts:cs},text:changeSetText,real:true},
 {name:'token',make:()=>need(null,token({creates:true})),per:{permissionSelected:tk,revokeLog:tk,maxLifetimeDays:'system',tokenLifetimeDays:tk},text:tokenText,real:true},
 {name:'主題和 Rule',make:()=>need('changeSetId',topics()),per:{topics:by('changeSetId'),abandoned:by('changeSetId'),rules:'system',featureDeleted:'system'},text:topicsText,real:true},
 {name:'豁免',make:()=>need('findingId',waiver()),per:{nodeDigest:by('findingId'),boundDigest:by('findingId'),waived:by('findingId')},text:waiverText,real:true},
 {name:'證據和版本',make:evidence2,per:{currentVersion:'system',draftVersion:by('changeSetId'),capturedVersion:by('changeSetId')},text:evidenceText,real:true},
 {name:'每個分類各要幾位核准',make:()=>need('changeSetId',approvals()),per:{categories:by('changeSetId'),approvals:by('changeSetId'),merged:by('changeSetId')},text:{F1:'',F2:'',F3:''}},
 {name:'token 到期日',make:()=>need('tokenId',expiry()),per:{tokenExpiresAt:by('tokenId'),createdAt:by('tokenId')},text:{G1:'',G2:'',G3:'',G4:''}},
]
export const build=(ch,omit)=>ch.make().map(x=>x.kind==='noun'&&ch.per[x.data.key]!==undefined&&omit!==true&&omit!==x.data.key?{...x,data:{...x.data,per:ch.per[x.data.key]}}:x)
