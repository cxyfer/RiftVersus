/** *_fold 欄位的值（§7.2）：NFKC 加 Unicode lowercase。寫入與查詢條件都用同一個函式。 */
export function fold(value: string): string {
  return value.normalize("NFKC").toLowerCase();
}
