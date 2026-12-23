// 折疊在附錄裡的 JSON：一行放得下就放一行，放不下只在逗號後面換行，續行縮排 4 格。
const s=v=>v===null||typeof v!=='object'?JSON.stringify(v):Array.isArray(v)?'['+v.map(s).join(',\u0001')+']':Object.keys(v).length?'{ '+Object.entries(v).map(([k,x])=>JSON.stringify(k)+': '+s(x)).join(',\u0001')+' }':'{}'
export function fmt(v,w=165){const out=[];let line='';for(const p of s(v).split('\u0001')){if(line&&line.length+1+p.length>w){out.push(line);line='    '+p}else line=line?line+' '+p:p}out.push(line);return out.join('\n')}
