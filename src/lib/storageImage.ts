import { httpsCallable } from 'firebase/functions'
import { functions } from './firebase'

/**
 * 讀取存在 Storage 的主圖／頁首 logo。
 *
 * bucket 沒有 CORS 設定，瀏覽器的程式（fetch／canvas）不能直接讀這些圖片，
 * 所以改請後端的 readPressImage 用 Admin SDK 讀取。路徑由後端依新聞稿與設定
 * 決定，這裡只說「哪一篇、哪個語言、哪一張」。截圖與 Word 下載共用這一支。
 */
const callReadPressImage = httpsCallable<
  { pressReleaseId: string; lang: string; kind: 'hero' | 'logo' },
  { contentType: string; data: string }
>(functions, 'readPressImage')

export function isStorageImageHost(host: string): boolean {
  return host === 'firebasestorage.googleapis.com'
}

export async function readPressImage(
  pressReleaseId: string,
  lang: string,
  kind: 'hero' | 'logo',
): Promise<{ contentType: string; data: string }> {
  const res = await callReadPressImage({ pressReleaseId, lang, kind })
  return res.data
}

export function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const bin = atob(base64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return bytes.buffer
}

/**
 * 把 readPressImage 的錯誤轉成給使用者看的一句話。
 * 後端（Firebase callable）的訊息本身就是中文說明；權限類錯誤統一成同一句。
 */
export function describeReadImageError(label: string, err: unknown): string {
  const code = (err as { code?: string })?.code
  if (code === 'functions/permission-denied' || code === 'functions/unauthenticated') {
    return `${label}無法讀取：你的帳號沒有權限，請重新登入後再試`
  }
  const detail = (err as { message?: string })?.message
  return `${label}無法讀取：${detail || '後端讀取失敗'}`
}
