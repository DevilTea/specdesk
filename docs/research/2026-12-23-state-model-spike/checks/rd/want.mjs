// 工具照規則應該回的，和 reviewer 手推的實際情況不同時才列：[結論, 原因, 另外要成立的條件]
const V='沒有查完'
export const rules={
 'd6:最多只會':[V,'實際不成立；看得出有好幾個變更集，狀態是不知道（A1）',r=>r.limits.some(l=>l.includes('changeSet 有好幾個主體'))&&!!r.maybe],
 'd6:走得到':[V,'實際走得到；同上（A1）',r=>r.limits.some(l=>l.includes('changeSet 有好幾個主體'))],
 'd5:版本數':[V,'實際不成立；幾筆碰不到 500 的門檻（B1）',r=>/碰不到門檻/.test(r.why)],
 'd1:T3 ':[V,'主張沒有查完，但另外附不合型別的整串操作（B7）',r=>!!r.broken],
 's4:h4':['成立','when 限定庫存大於 0'],
 'd7:c1':[V,'取消會一直把庫存加回來，工具不知道是哪一張訂單，數字沒有上限',r=>r.budget],
 'd7:c3':[V,'工具不知道取消的是哪一張',r=>!!r.maybe],
 'd7:f1 先到先服務，只照時間排；排隊的人最後會輪到@1':['成立','只有一個人排隊時沒有先後的問題'],
 's1:a1':[V,'owner 的決定；可能的走法列得出是還沒到期的扣款失敗',r=>r.maybe.steps.some(l=>l.unsure&&l.outcome==='declined')],
 's1:a2':[V,'同上',r=>r.maybe.steps.some(l=>l.unsure&&l.outcome==='declined')],
 's1:a6':[V,'和 a1 相同；多記一筆紀錄沒有影響'],
}
