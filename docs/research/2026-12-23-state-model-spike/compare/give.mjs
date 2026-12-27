// 要不要把引擎算出來的範圍交給驗算。預設什麼都不交：引擎算錯時，交了就會兩邊一起錯，對照看不出來（17 章 §7、D566 (4)）。
// GIVE=1 全部交；GIVE=numbers,caps 只交列出來的，用來找差別是哪一種範圍造成的。
//   numbers  試過的數字，和其他整數試 0 到 6
//   caps     會變的整數的上限和下限
//   size     每份清單幾筆
//   subjects 每一種主體幾個
//   tick     時間一格多長
const all=['numbers','caps','size','subjects','tick'],want=process.env.GIVE??'',list=want==='1'?all:want.split(',').filter(Boolean),wrong=list.filter(k=>!all.includes(k))
if(wrong.length){console.error(`GIVE 看不懂：${wrong.join('、')}。可以寫 1，或 ${all.join('、')}`);process.exit(2)}
const pick=l=>Object.fromEntries(all.map(k=>[k,l.includes(k)]))
export const GIVE=pick(list),ALL=pick(all),own=list.length<all.length,told=`交給驗算的範圍：${list.length?all.filter(k=>GIVE[k]).join('、')+'（引擎算的）':'沒有，全部由驗算自己決定'}`
