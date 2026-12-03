/**
 * 下載時可以照宣告的類型直接在瀏覽器裡顯示的 media type：只有不會執行程式的點陣圖。其他類型（包括 SVG、HTML、PDF）一律當成附件
 * 下載，避免上傳的內容在 specdesk 的 origin 執行（content-type spoofing、stored XSS）。伺服器（`assets-http.ts`）和 Workbench
 * （顯示縮圖或下載）共用這一份；這個檔案不能依賴 Node 的模組。
 */
export const INLINE_ASSET_MEDIA_TYPES: readonly string[] = Object.freeze(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
