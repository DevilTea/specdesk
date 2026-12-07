// bedrock 各模組共用的型別（D311）。這裡只放不改變任何執行時行為的型別；各 subpath 自己 re-export，
// 沒有公開的 `bedrock/core`。

/** 深層唯讀：物件的每一層欄位都是 readonly。 */
export type DeepReadonly<T> = T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> } : T

/**
 * 原始資料裡的位置：物件的 key 是字串，陣列的索引是數字。
 *
 * lifecycle 的 path 是它的子型別 `readonly string[]`（陣列索引也寫成字串），對外維持原本的型別。
 */
export type SourcePath = readonly (string | number)[]
