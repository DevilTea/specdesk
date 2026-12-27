// 分段跑隨機對照，兩個程序，結果一段一個檔；中斷了用同一個指令接著跑。在 spike 的資料夾執行：node compare/sweep.mjs <輸出資料夾> <從:幾份,...> [每段幾份]；已經跑完的段跳過。GIVE 照 fuzz.mjs：預設不把引擎的範圍交給驗算，每一段的第一行寫有沒有交；資料夾裡有交法不同的段時停下來，不混在一起算
import{spawn}from'node:child_process';import fs from'node:fs';import{told}from'./give.mjs'
const[dir,spec,step=100]=process.argv.slice(2),jobs=[];fs.mkdirSync(dir,{recursive:true});console.log(told)
const mixed=fs.readdirSync(dir).filter(f=>/^\d+\.txt$/.test(f)&&!fs.readFileSync(`${dir}/${f}`,'utf8').startsWith(told+'\n')&&fs.statSync(`${dir}/${f}`).size);if(mixed.length){console.error(`這個資料夾裡有 ${mixed.length} 段的交法不同（${mixed[0]}），換一個資料夾`);process.exit(2)}
for(const s of spec.split(',')){const[f,c]=s.split(':').map(Number);for(let i=0;i<c;i+=+step)jobs.push([f+i,Math.min(+step,c-i)])}
const one=([f,c])=>new Promise(ok=>{const p=`${dir}/${f}.txt`;if(fs.existsSync(p)&&/總共/.test(fs.readFileSync(p,'utf8')))return ok();const o=fs.openSync(p,'w'),k=spawn('sh',['run.sh','compare/fuzz.mjs',f,c,'999'],{stdio:['ignore',o,o],env:{...process.env,MISS:'1',QUIET:'1'}});k.on('close',x=>{if(x)fs.appendFileSync(p,`\n壞掉 ${x}\n`);fs.closeSync(o);ok()})})
const w=async()=>{while(jobs.length)await one(jobs.shift())};await Promise.all([w(),w()]);console.log('done')
