/**
 * 授權與附件的判斷邏輯。
 *
 * 刻意獨立成沒有任何 SDK 相依的純函式，理由有二：
 * 1. Cloud Functions 的 index.ts 在載入時就會 initializeApp()，測試無法直接匯入
 * 2. 同一份規則要同時給 Functions 與測試使用，避免兩邊各寫一套而分歧
 */

export type AppRole = 'admin' | 'manager' | 'editor'

export interface UserDoc {
  role?: string
  active?: unknown
}

export type AccessVerdict = { ok: true } | { ok: false; reason: string }

/**
 * 與 firestore.rules 的 isWhitelisted() 條件一致：
 * 信箱已驗證、users 文件存在、且 active === true。
 *
 * 用嚴格比對而非 `active !== false`，否則舊資料缺欄位就會被當成啟用。
 */
export function evaluateAccess(input: {
  email?: string
  emailVerified?: boolean
  userDoc?: UserDoc
  needsSendRole: boolean
}): AccessVerdict {
  if (!input.email) return { ok: false, reason: '請先登入。' }
  if (input.emailVerified !== true) {
    return { ok: false, reason: 'Google 帳號的信箱尚未通過驗證。' }
  }
  const doc = input.userDoc
  if (!doc || doc.active !== true) {
    return { ok: false, reason: '這個帳號未被授權使用本系統。' }
  }
  if (input.needsSendRole && doc.role !== 'admin' && doc.role !== 'manager') {
    return { ok: false, reason: '你的角色沒有正式發送權限。' }
  }
  return { ok: true }
}

/** 後端對附件的硬性上限，不採信前端或 Firestore 記錄的數值。 */
export const ATTACHMENT_LIMITS = {
  maxCount: 10,
  maxFileBytes: 10 * 1024 * 1024,
  maxTotalBytes: 15 * 1024 * 1024,
}

/**
 * 驗證檔案路徑只落在該篇新聞稿指定子目錄底下（attachments 或 hero）。
 *
 * Firestore 的 path 欄位是前端寫入的。若不檢查，被竄改的文件就能讓
 * Functions（Admin SDK 不受 Storage 規則限制）讀走或刪除 bucket 內任何檔案。
 */
export function isAllowedPressFilePath(
  path: string | undefined,
  pressReleaseId: string,
  folder: 'attachments' | 'hero',
): boolean {
  if (!path || typeof path !== 'string' || !pressReleaseId) return false
  if (pressReleaseId.includes('/') || pressReleaseId.includes('..')) return false
  // 路徑穿越、絕對路徑、跨 bucket 前綴、空位元組、反斜線一律拒絕
  if (path.includes('..') || path.startsWith('/') || path.includes('://')) {
    return false
  }
  if (path.includes('\0') || path.includes('\\')) return false
  const prefix = `press/${pressReleaseId}/${folder}/`
  if (!path.startsWith(prefix)) return false
  // 前綴之後必須有檔名，且不得再有目錄階層
  const rest = path.slice(prefix.length)
  return rest.length > 0 && !rest.includes('/')
}

/** 品牌素材（信件頁首 logo）只能是 branding/ 底下的單層檔案。 */
export function isAllowedBrandingPath(path: string | undefined): boolean {
  if (!path || typeof path !== 'string') return false
  if (path.includes('..') || path.startsWith('/') || path.includes('://')) {
    return false
  }
  if (path.includes('\0') || path.includes('\\')) return false
  const prefix = 'branding/'
  if (!path.startsWith(prefix)) return false
  const rest = path.slice(prefix.length)
  return rest.length > 0 && !rest.includes('/')
}

/**
 * 從 Firebase Storage 的下載網址取出物件路徑。
 *
 * 只認 https://firebasestorage.googleapis.com/v0/b/<bucket>/o/<編碼過的路徑>，
 * 而且 bucket 必須就是本專案的 bucket；其他網站、其他 bucket 一律回傳 null，
 * 避免後端被拿去讀別人的檔案。
 */
export function storagePathFromDownloadUrl(
  url: string | undefined,
  bucket: string,
): string | null {
  if (!url || typeof url !== 'string' || !bucket) return null
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  if (u.protocol !== 'https:' || u.hostname !== 'firebasestorage.googleapis.com') {
    return null
  }
  const m = /^\/v0\/b\/([^/]+)\/o\/([^/]+)$/.exec(u.pathname)
  if (!m || m[1] !== bucket) return null
  try {
    return decodeURIComponent(m[2])
  } catch {
    return null
  }
}

/** 附件路徑驗證，向下相容既有呼叫端。 */
export function isAllowedAttachmentPath(
  path: string | undefined,
  pressReleaseId: string,
): boolean {
  return isAllowedPressFilePath(path, pressReleaseId, 'attachments')
}

/**
 * Firestore 的 batch 一次最多 500 筆。留餘裕避免其他寫入把額度用滿。
 */
export const BATCH_SIZE = 450

export function chunk<T>(items: T[], size = BATCH_SIZE): T[][] {
  if (!Number.isInteger(size) || size <= 0) {
    throw new Error('chunk size must be a positive integer')
  }
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size))
  }
  return out
}

/**
 * 把逗號／分號／換行分隔的信箱字串解析成陣列。
 * 只保留格式合法的信箱，並以小寫比對去重（保留原始大小寫）。
 * 用於「測試信收件人」等由使用者輸入的多信箱欄位。
 */
export function parseEmailList(raw: unknown): string[] {
  if (typeof raw !== 'string') return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of raw.split(/[,;\n]/)) {
    const e = part.trim()
    if (e && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) && !seen.has(e.toLowerCase())) {
      seen.add(e.toLowerCase())
      out.push(e)
    }
  }
  return out
}

/**
 * 「寄測試信給我」實際寄到哪個信箱。
 *
 * 登入帳號不一定是公司信箱（有人用 Gmail 登入），所以管理員可以在
 * users 文件另外指定 testEmail（公司信箱）。有指定且格式合法就寄到那裡，
 * 否則維持寄到登入信箱，不會因為欄位髒了就讓測試信寄不出去。
 */
export function resolveSelfTestEmail(
  loginEmail: string,
  testEmail: unknown,
): string {
  if (typeof testEmail !== 'string') return loginEmail
  const t = testEmail.trim()
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(t) ? t : loginEmail
}

/**
 * 展開「內部副本」收件人：把選取名單設定的公司同事攤平成清單。
 *
 * 每人只保留一份 —— excludeEmails（通常是媒體收件人）已經有的、以及跨名單
 * 重複的都會去掉。回傳時保留每個信箱來自哪個名單，呼叫端據此決定語言版本。
 * 去重一律以小寫比對，但輸出保留原始大小寫。
 */
export function expandInternalCopies(
  copies: Record<string, string | undefined> | undefined,
  selectedLists: string[],
  excludeEmails: Iterable<string> = [],
): { email: string; list: string }[] {
  const seen = new Set<string>()
  for (const e of excludeEmails) seen.add(e.toLowerCase())
  const out: { email: string; list: string }[] = []
  for (const list of selectedLists) {
    for (const email of parseEmailList(copies?.[list])) {
      const key = email.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ email, list })
    }
  }
  return out
}
