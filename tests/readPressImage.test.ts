import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { CallableRequest } from 'firebase-functions/v2/https'
import {
  getFirestore,
  getStorage,
} from '../functions/scripts/emulator-test-support.mjs'

/**
 * readPressImage：給「截圖」功能讀主圖／頁首 logo 的 callable。
 *
 * 重點是證明它「只能讀到該讀的檔案」：路徑完全由後端從 Firestore 決定，
 * request 裡塞什麼路徑都沒用；Firestore 文件被竄改成指向別處也讀不到。
 * Firestore／Storage 都用本機 emulator，需透過 `npm run test:rules` 執行。
 * 匯入順序同 maintenanceCallableGate.test.ts：先設環境變數、再 import index、
 * 最後才取得同一個預設 App 的 Firestore／Storage。
 */
const HOST = '127.0.0.1'
const BUCKET = 'ts-press-read-image-test.appspot.com'

type Handler = (request: CallableRequest<unknown>) => Promise<unknown>
let handler: Handler
let db: FirebaseFirestore.Firestore
let bucket: ReturnType<ReturnType<typeof getStorage>['bucket']>

const USER = 'read-image-user@x.com'
const INACTIVE_USER = 'read-image-inactive@x.com'
const PRESS = 'read-image-press'
const OTHER_PRESS = 'read-image-other-press'
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

const HERO_PATH = `press/${PRESS}/hero/cover.png`
const OTHER_HERO_PATH = `press/${OTHER_PRESS}/hero/secret.png`
const ATTACHMENT_PATH = `press/${PRESS}/attachments/secret.png`
const PDF_HERO_PATH = `press/${PRESS}/hero/not-image.png`
const BIG_HERO_PATH = `press/${PRESS}/hero/big.png`
const LOGO_PATH = 'branding/logo.png'

// 同一個 process 裡先跑的測試檔可能已經設好 FIREBASE_CONFIG，所以一律用實際的 bucket 名稱
const downloadUrl = (path: string, bucketName = bucket.name) =>
  `https://firebasestorage.googleapis.com/v0/b/${bucketName}/o/${encodeURIComponent(path)}?alt=media&token=t`

const request = (email: string | undefined, data: unknown) =>
  ({
    auth: email
      ? { uid: `uid-${email}`, token: { email, email_verified: true } }
      : undefined,
    data,
  }) as unknown as CallableRequest<unknown>

async function setPress(versions: Record<string, unknown>) {
  await db.collection('pressReleases').doc(PRESS).set({ title: 't', versions })
}

async function setLogoUrl(logoUrl: string | undefined) {
  await db.doc('settings/email').set(logoUrl === undefined ? {} : { logoUrl })
}

beforeAll(async () => {
  process.env.FIRESTORE_EMULATOR_HOST = `${HOST}:8080`
  process.env.FIREBASE_STORAGE_EMULATOR_HOST ??= `${HOST}:9199`
  process.env.GCLOUD_PROJECT ??= 'ts-press-rules-ci'
  process.env.FIREBASE_CONFIG ??= JSON.stringify({ storageBucket: BUCKET })

  const indexModule = await import('../functions/src/index')
  handler = indexModule.readPressImageHandler as unknown as Handler
  db = getFirestore()
  bucket = getStorage().bucket()

  await db.collection('users').doc(USER).set({ email: USER, role: 'specialist', active: true })
  await db.collection('users').doc(INACTIVE_USER).set({ email: INACTIVE_USER, role: 'specialist', active: false })

  for (const path of [HERO_PATH, OTHER_HERO_PATH, ATTACHMENT_PATH, LOGO_PATH]) {
    await bucket.file(path).save(PNG, { contentType: 'image/png' })
  }
  await bucket.file(PDF_HERO_PATH).save(Buffer.from('%PDF-1.4'), { contentType: 'application/pdf' })
  await bucket
    .file(BIG_HERO_PATH)
    .save(Buffer.alloc(6 * 1024 * 1024 + 1), { contentType: 'image/png' })

  await setPress({ tw: { heroImage: { path: HERO_PATH } } })
})

afterAll(async () => {
  await db.collection('pressReleases').doc(PRESS).delete()
  await db.collection('users').doc(USER).delete()
  await db.collection('users').doc(INACTIVE_USER).delete()
  await db.doc('settings/email').delete()
  await Promise.all(
    [HERO_PATH, OTHER_HERO_PATH, ATTACHMENT_PATH, LOGO_PATH, PDF_HERO_PATH, BIG_HERO_PATH].map((p) =>
      bucket.file(p).delete({ ignoreNotFound: true }),
    ),
  )
})

describe('readPressImage — 身分與參數', () => {
  it('未登入 → permission-denied', async () => {
    await expect(handler(request(undefined, { kind: 'logo' }))).rejects.toMatchObject({
      code: 'permission-denied',
    })
  })

  it('帳號已停用 → permission-denied', async () => {
    await expect(
      handler(request(INACTIVE_USER, { pressReleaseId: PRESS, lang: 'tw', kind: 'hero' })),
    ).rejects.toMatchObject({ code: 'permission-denied' })
  })

  it('後台把行銷專員的「檢視新聞稿」關掉 → 一樣被擋', async () => {
    await db.doc('settings/permissions').set({ roles: { specialist: { viewPress: false } } })
    try {
      await expect(
        handler(request(USER, { pressReleaseId: PRESS, lang: 'tw', kind: 'hero' })),
      ).rejects.toMatchObject({ code: 'permission-denied' })
    } finally {
      await db.doc('settings/permissions').delete()
    }
  })

  it('種類不是 hero／logo → invalid-argument', async () => {
    for (const kind of [undefined, 'attachment', '../x', 42]) {
      await expect(handler(request(USER, { kind })), String(kind)).rejects.toMatchObject({
        code: 'invalid-argument',
      })
    }
  })

  it('主圖：語言不合法或新聞稿 ID 帶斜線 → invalid-argument', async () => {
    await expect(
      handler(request(USER, { pressReleaseId: PRESS, lang: 'xx', kind: 'hero' })),
    ).rejects.toMatchObject({ code: 'invalid-argument' })
    await expect(
      handler(request(USER, { pressReleaseId: `${PRESS}/x`, lang: 'tw', kind: 'hero' })),
    ).rejects.toMatchObject({ code: 'invalid-argument' })
  })
})

describe('readPressImage — 主圖', () => {
  it('回傳圖片的 contentType 與完整內容', async () => {
    const res = (await handler(
      request(USER, { pressReleaseId: PRESS, lang: 'tw', kind: 'hero' }),
    )) as { contentType: string; data: string }
    expect(res.contentType).toBe('image/png')
    expect(Buffer.from(res.data, 'base64').equals(PNG)).toBe(true)
  })

  it('request 裡塞任何路徑欄位都沒用，永遠讀的是 Firestore 記的那一張', async () => {
    const res = (await handler(
      request(USER, {
        pressReleaseId: PRESS,
        lang: 'tw',
        kind: 'hero',
        path: OTHER_HERO_PATH,
        heroPath: ATTACHMENT_PATH,
      }),
    )) as { data: string }
    expect(Buffer.from(res.data, 'base64').equals(PNG)).toBe(true)
  })

  it('這個語言版本沒有主圖 → not-found', async () => {
    await expect(
      handler(request(USER, { pressReleaseId: PRESS, lang: 'www', kind: 'hero' })),
    ).rejects.toMatchObject({ code: 'not-found' })
  })

  it('新聞稿不存在 → not-found', async () => {
    await expect(
      handler(request(USER, { pressReleaseId: 'no-such-press', lang: 'tw', kind: 'hero' })),
    ).rejects.toMatchObject({ code: 'not-found' })
  })

  it('Firestore 被竄改成指向別篇新聞稿或附件資料夾的檔案 → not-found，不會讀出內容', async () => {
    for (const evil of [OTHER_HERO_PATH, ATTACHMENT_PATH, `press/${PRESS}/hero/../attachments/secret.png`, '/etc/passwd']) {
      await setPress({ tw: { heroImage: { path: evil } } })
      await expect(
        handler(request(USER, { pressReleaseId: PRESS, lang: 'tw', kind: 'hero' })),
        evil,
      ).rejects.toMatchObject({ code: 'not-found' })
    }
    await setPress({ tw: { heroImage: { path: HERO_PATH } } })
  })

  it('檔案在 Storage 裡已經不存在 → not-found', async () => {
    await setPress({ tw: { heroImage: { path: `press/${PRESS}/hero/missing.png` } } })
    await expect(
      handler(request(USER, { pressReleaseId: PRESS, lang: 'tw', kind: 'hero' })),
    ).rejects.toMatchObject({ code: 'not-found' })
    await setPress({ tw: { heroImage: { path: HERO_PATH } } })
  })

  it('不是圖片格式（例如 PDF）→ failed-precondition', async () => {
    await setPress({ tw: { heroImage: { path: PDF_HERO_PATH } } })
    await expect(
      handler(request(USER, { pressReleaseId: PRESS, lang: 'tw', kind: 'hero' })),
    ).rejects.toMatchObject({ code: 'failed-precondition' })
    await setPress({ tw: { heroImage: { path: HERO_PATH } } })
  })

  it('超過 6MB → failed-precondition', async () => {
    await setPress({ tw: { heroImage: { path: BIG_HERO_PATH } } })
    await expect(
      handler(request(USER, { pressReleaseId: PRESS, lang: 'tw', kind: 'hero' })),
    ).rejects.toMatchObject({ code: 'failed-precondition' })
    await setPress({ tw: { heroImage: { path: HERO_PATH } } })
  })
})

describe('readPressImage — 頁首 logo', () => {
  it('logo 存在系統內（branding/）→ 回傳圖片', async () => {
    await setLogoUrl(downloadUrl(LOGO_PATH))
    const res = (await handler(request(USER, { kind: 'logo' }))) as {
      contentType: string
      data: string
    }
    expect(res.contentType).toBe('image/png')
    expect(Buffer.from(res.data, 'base64').equals(PNG)).toBe(true)
  })

  it('沒設定 logo、或是外部網站的網址 → failed-precondition', async () => {
    for (const url of [undefined, 'https://www.example.com/logo.png', 'http://firebasestorage.googleapis.com/x']) {
      await setLogoUrl(url)
      await expect(handler(request(USER, { kind: 'logo' })), String(url)).rejects.toMatchObject({
        code: 'failed-precondition',
      })
    }
  })

  it('指向別的 bucket → failed-precondition', async () => {
    await setLogoUrl(downloadUrl(LOGO_PATH, 'someone-elses-bucket.appspot.com'))
    await expect(handler(request(USER, { kind: 'logo' }))).rejects.toMatchObject({
      code: 'failed-precondition',
    })
  })

  it('Storage 網址但路徑不在 branding/ 底下（例如附件）→ failed-precondition，不會讀出內容', async () => {
    for (const path of [ATTACHMENT_PATH, OTHER_HERO_PATH, 'branding/sub/x.png', 'branding/']) {
      await setLogoUrl(downloadUrl(path))
      await expect(handler(request(USER, { kind: 'logo' })), path).rejects.toMatchObject({
        code: 'failed-precondition',
      })
    }
  })
})
