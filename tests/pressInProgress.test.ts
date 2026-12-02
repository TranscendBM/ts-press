import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { Request } from 'firebase-functions/v2/https'
import type { Response } from 'express'
import { getFirestore } from '../functions/scripts/emulator-test-support.mjs'

/**
 * pressInProgress：給 team-scheduler 讀「進行中新聞稿」的唯讀 HTTP 介面。
 *
 * 直接呼叫匯出的 pressInProgressHandler，用最小的 req／res 替身——不透過
 * onRequest() 的 HTTPS wrapper，也不需要真正的 HTTP 連線。Firestore 用本機
 * emulator，所以要跟其他整合測試一樣透過 `npm run test:rules` 執行。
 *
 * 匯入順序同 maintenanceCallableGate.test.ts：先設好 emulator 環境變數，
 * 再 import functions/src/index（它頂層會 initializeApp()），最後才取得
 * 同一個預設 App 的 Firestore，種進去的資料 handler 才讀得到。
 */
const HOST = '127.0.0.1'
const PORT = 8080
const API_KEY = 'test-press-api-key-not-a-real-secret'

type Handler = (req: Request, res: Response) => Promise<unknown>
let handler: Handler
let db: FirebaseFirestore.Firestore

const SEEDED_IDS = [
  'pip-draft',
  'pip-archived',
  'pip-sent',
  'pip-sparse',
  'pip-secret-fields',
]

beforeAll(async () => {
  process.env.FIRESTORE_EMULATOR_HOST = `${HOST}:${PORT}`
  process.env.GCLOUD_PROJECT ??= 'ts-press-rules-ci'
  process.env.FIREBASE_CONFIG ??= JSON.stringify({
    storageBucket: 'ts-press-in-progress-test.appspot.com',
  })
  process.env.PRESS_API_KEY = API_KEY

  const indexModule = await import('../functions/src/index')
  handler = indexModule.pressInProgressHandler as unknown as Handler
  db = getFirestore()

  const col = db.collection('pressReleases')
  await col.doc('pip-draft').set({
    status: 'draft',
    title: '進行中的稿',
    category: 'product',
    scheduledDate: '2026-12-10',
    ownerEmail: 'owner@x.com',
    ownerName: 'Owner',
    updatedAt: new Date('2026-12-01T00:00:00Z'),
  })
  await col.doc('pip-archived').set({ status: 'draft', archived: true, title: '已封存' })
  await col.doc('pip-sent').set({ status: 'sent', title: '已發送' })
  // 欄位缺漏或型別不對時要給空字串，不能讓整個回應壞掉
  await col.doc('pip-sparse').set({ status: 'draft', scheduledDate: 20261210, ownerEmail: 42 })
  // 內文、版本、收件人相關欄位絕對不能被帶出去
  await col.doc('pip-secret-fields').set({
    status: 'draft',
    title: '含內文的稿',
    versions: { tw: { subject: '機密主旨', bodyText: '機密內文' } },
    attachments: [{ name: 'secret.pdf', path: 'press/secret.pdf' }],
    heroImagePath: 'press/hero.png',
  })
})

afterEach(() => {
  process.env.PRESS_API_KEY = API_KEY
})

afterAll(async () => {
  await Promise.all(SEEDED_IDS.map((id) => db.collection('pressReleases').doc(id).delete()))
})

interface FakeResult {
  status: number
  body: unknown
  headers: Record<string, string>
}

async function call(opts: { method?: string; key?: string | undefined }): Promise<FakeResult> {
  const result: FakeResult = { status: 0, body: undefined, headers: {} }
  const req = {
    method: opts.method ?? 'GET',
    get: (name: string) => (name.toLowerCase() === 'x-api-key' ? opts.key : undefined),
  } as unknown as Request
  const res = {
    status(code: number) {
      result.status = code
      return res
    },
    set(name: string, value: string) {
      result.headers[name.toLowerCase()] = value
      return res
    },
    send(body: unknown) {
      result.body = body
      return res
    },
    json(body: unknown) {
      result.body = body
      return res
    },
  } as unknown as Response
  await handler(req, res)
  return result
}

interface Item {
  id: string
  title: string
  category: string
  scheduledDate: string
  ownerEmail: string
  ownerName: string
  updatedAt: string
}
const itemsOf = (r: FakeResult) => (r.body as { items: Item[] }).items

describe('pressInProgress — 驗證', () => {
  it('非 GET 一律 405，連金鑰都不看', async () => {
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const r = await call({ method, key: API_KEY })
      expect(r.status, method).toBe(405)
    }
  })

  it('金鑰錯誤 → 401', async () => {
    const r = await call({ key: 'wrong-key' })
    expect(r.status).toBe(401)
    expect(r.body).toBe('unauthorized')
  })

  it('沒帶金鑰或空字串 → 401', async () => {
    expect((await call({ key: undefined })).status).toBe(401)
    expect((await call({ key: '' })).status).toBe(401)
  })

  it('金鑰只差一個字元也拒絕，長度不同也拒絕', async () => {
    expect((await call({ key: API_KEY.slice(0, -1) })).status).toBe(401)
    expect((await call({ key: `${API_KEY}x` })).status).toBe(401)
    expect((await call({ key: API_KEY.toUpperCase() })).status).toBe(401)
  })

  it('伺服器端沒設定金鑰時，連空的 x-api-key 都不能通過', async () => {
    process.env.PRESS_API_KEY = ''
    expect((await call({ key: '' })).status).toBe(401)
    expect((await call({ key: 'anything' })).status).toBe(401)
  })

  it('驗證失敗的回應不含任何資料', async () => {
    const r = await call({ key: 'wrong-key' })
    expect(typeof r.body).toBe('string')
  })
})

describe('pressInProgress — 回傳內容', () => {
  it('金鑰正確 → 200，且不允許快取', async () => {
    const r = await call({ key: API_KEY })
    expect(r.status).toBe(200)
    expect(r.headers['cache-control']).toBe('private, no-store')
  })

  it('只回傳未封存、尚未發送的稿件', async () => {
    const ids = itemsOf(await call({ key: API_KEY })).map((i) => i.id)
    expect(ids).toContain('pip-draft')
    expect(ids).not.toContain('pip-archived')
    expect(ids).not.toContain('pip-sent')
  })

  it('欄位內容正確，updatedAt 轉成 ISO 字串', async () => {
    const item = itemsOf(await call({ key: API_KEY })).find((i) => i.id === 'pip-draft')
    expect(item).toEqual({
      id: 'pip-draft',
      title: '進行中的稿',
      category: 'product',
      scheduledDate: '2026-12-10',
      ownerEmail: 'owner@x.com',
      ownerName: 'Owner',
      updatedAt: '2026-12-01T00:00:00.000Z',
    })
  })

  it('欄位缺漏或型別不對時退回空字串', async () => {
    const item = itemsOf(await call({ key: API_KEY })).find((i) => i.id === 'pip-sparse')
    expect(item).toEqual({
      id: 'pip-sparse',
      title: '',
      category: '',
      scheduledDate: '',
      ownerEmail: '',
      ownerName: '',
      updatedAt: '',
    })
  })

  it('不會帶出內文、各語言版本、附件或圖片路徑', async () => {
    const r = await call({ key: API_KEY })
    const item = itemsOf(r).find((i) => i.id === 'pip-secret-fields')
    expect(item).toBeDefined()
    expect(Object.keys(item as Item).sort()).toEqual(
      ['category', 'id', 'ownerEmail', 'ownerName', 'scheduledDate', 'title', 'updatedAt'],
    )
    const raw = JSON.stringify(r.body)
    for (const leaked of ['機密主旨', '機密內文', 'secret.pdf', 'hero.png']) {
      expect(raw, leaked).not.toContain(leaked)
    }
  })

  it('呼叫不會寫入任何資料', async () => {
    const before = await db.collection('pressReleases').doc('pip-draft').get()
    await call({ key: API_KEY })
    const after = await db.collection('pressReleases').doc('pip-draft').get()
    expect(after.data()).toEqual(before.data())
    expect(after.updateTime?.isEqual(before.updateTime!)).toBe(true)
  })
})
