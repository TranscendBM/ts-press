import { renderEmailHtml, type TemplateInput } from '../../shared/emailTemplate'
import { httpsCallable } from 'firebase/functions'
import { functions } from './firebase'
import { saveBlob } from './exportDoc'

interface ScreenshotContext {
  pressReleaseId: string
  lang: string
}

/**
 * 新聞稿畫面截圖：把「預覽」看到的信件版面存成 PNG。
 *
 * 不靠第三方截圖套件，流程是：
 * 1. 用 renderEmailHtml() 產生與預覽、寄出完全相同的 HTML。
 * 2. 先把所有外部圖片（logo、主圖）換成 data URL ——
 *    存在 Storage 的圖片瀏覽器不能直接讀（bucket 沒有 CORS 設定），改由後端的
 *    readPressImage 讀取；其他網站的圖片則直接抓。
 *    當成 SVG 圖片繪製時瀏覽器不會載入任何外部資源，不先內嵌圖就會是空白。
 * 3. 放進螢幕外的 iframe 讓瀏覽器排版並量出實際高度。
 * 4. 把排好版的文件包進 SVG <foreignObject>，畫到 canvas，輸出 PNG。
 *
 * 字型沿用使用者電腦上的系統字型，所以截出來的樣子跟預覽一致。
 */

/** 信件寬 640px 加上左右各 32px 的灰色底，與預覽視窗看到的比例相近。 */
const CAPTURE_WIDTH = 704
/** 抓圖逾時：網路異常時要明確報錯，而不是卡住或默默少一張圖。 */
const IMAGE_TIMEOUT_MS = 15000
/** 瀏覽器 canvas 單邊上限約 16384～32767px，保守取 16000。 */
const MAX_CANVAS_SIDE = 16000

class HttpStatusError extends Error {
  status: number
  constructor(status: number) {
    super(String(status))
    this.status = status
  }
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(new Error('圖片讀取失敗'))
    reader.readAsDataURL(blob)
  })
}

const readPressImage = httpsCallable<
  { pressReleaseId: string; lang: string; kind: 'hero' | 'logo' },
  { contentType: string; data: string }
>(functions, 'readPressImage')

/**
 * Storage 的圖片瀏覽器不能直接讀（bucket 沒有 CORS 設定），
 * 改請後端用 Admin SDK 讀取。路徑由後端依新聞稿與設定決定，這裡只說「哪一張」。
 */
async function fetchStorageImageViaBackend(
  ctx: ScreenshotContext,
  kind: 'hero' | 'logo',
): Promise<string> {
  const res = await readPressImage({
    pressReleaseId: ctx.pressReleaseId,
    lang: ctx.lang,
    kind,
  })
  return `data:${res.data.contentType};base64,${res.data.data}`
}

function isStorageUrl(host: string): boolean {
  return host === 'firebasestorage.googleapis.com'
}

/** 把文件裡所有 http(s) 圖片換成 data URL。任何一張失敗就丟錯，不輸出缺圖的截圖。 */
async function inlineImages(doc: Document, ctx: ScreenshotContext): Promise<void> {
  const imgs = Array.from(doc.querySelectorAll('img')).filter((img) =>
    /^https?:/i.test(img.getAttribute('src') ?? ''),
  )
  await Promise.all(
    imgs.map(async (img) => {
      const url = img.src // 屬性值已還原 &amp; 等跳脫
      // 頁首 logo 的 alt 是 TRANSCEND，其餘是內文主圖
      const label = img.alt === 'TRANSCEND' ? '頁首 logo' : '主圖'
      let host = ''
      try {
        host = new URL(url).hostname
      } catch {
        /* 網址不合法時 fetch 會自己失敗 */
      }
      try {
        if (isStorageUrl(host)) {
          img.setAttribute(
            'src',
            await fetchStorageImageViaBackend(
              ctx,
              img.alt === 'TRANSCEND' ? 'logo' : 'hero',
            ),
          )
          return
        }
        const res = await fetch(url, { signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS) })
        if (!res.ok) throw new HttpStatusError(res.status)
        img.setAttribute('src', await blobToDataUrl(await res.blob()))
      } catch (err) {
        const where = host ? `（${host}）` : ''
        // 後端回的錯誤（Firebase callable）訊息本身就是給使用者看的中文說明
        const backendCode = (err as { code?: string })?.code
        if (typeof backendCode === 'string' && backendCode.startsWith('functions/')) {
          const detail = (err as { message?: string }).message
          throw new Error(
            backendCode === 'functions/permission-denied' ||
              backendCode === 'functions/unauthenticated'
              ? `${label}無法讀取：你的帳號沒有權限，請重新登入後再試`
              : `${label}無法讀取：${detail || '後端讀取失敗'}`,
          )
        }
        if (err instanceof HttpStatusError) {
          throw new Error(`${label}載入失敗${where}：伺服器回應 ${err.status}`)
        }
        if (err instanceof DOMException && err.name === 'TimeoutError') {
          throw new Error(`${label}載入逾時${where}，請確認網路連線後再試一次`)
        }
        // fetch 被瀏覽器擋下（最常見是來源網站不允許跨網站讀取圖片）
        throw new Error(
          `${label}無法讀取${where}：該網站不允許跨網站讀取圖片，請改用「上傳」把圖片存到系統內`,
        )
      }
    }),
  )
}

/** 等 iframe 內的圖片都解碼完，避免截到一半沒畫出來的圖。 */
async function waitForImages(doc: Document): Promise<void> {
  await Promise.all(
    Array.from(doc.images).map((img) =>
      img.complete && img.naturalWidth > 0
        ? Promise.resolve()
        : img.decode().catch(() => {
            throw new Error('圖片解碼失敗')
          }),
    ),
  )
}

function loadIframe(html: string): Promise<HTMLIFrameElement> {
  return new Promise((resolve, reject) => {
    const iframe = document.createElement('iframe')
    iframe.setAttribute('aria-hidden', 'true')
    iframe.style.cssText = `position:fixed;left:-10000px;top:0;width:${CAPTURE_WIDTH}px;height:800px;border:0;visibility:hidden;`
    iframe.onload = () => resolve(iframe)
    iframe.onerror = () => reject(new Error('無法建立截圖畫面'))
    iframe.srcdoc = html
    document.body.appendChild(iframe)
  })
}

function loadSvgImage(svg: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('無法繪製截圖'))
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
  })
}

/** 產生新聞稿畫面的 PNG。 */
export async function renderPressScreenshot(
  input: TemplateInput,
  pressReleaseId: string,
): Promise<Blob> {
  const parsed = new DOMParser().parseFromString(renderEmailHtml(input), 'text/html')
  await inlineImages(parsed, { pressReleaseId, lang: input.language })

  const iframe = await loadIframe(`<!doctype html>${parsed.documentElement.outerHTML}`)
  try {
    const doc = iframe.contentDocument
    if (!doc) throw new Error('無法建立截圖畫面')
    await doc.fonts?.ready
    await waitForImages(doc)

    const width = CAPTURE_WIDTH
    const height = Math.ceil(
      Math.max(doc.documentElement.scrollHeight, doc.body.scrollHeight),
    )

    const xhtml = new XMLSerializer().serializeToString(doc.documentElement)
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
      `<foreignObject x="0" y="0" width="100%" height="100%">${xhtml}</foreignObject></svg>`
    const image = await loadSvgImage(svg)

    // 預設 2 倍輸出讓文字清楚；太長的稿自動降低倍率，避免超過 canvas 上限
    const scale = Math.min(2, MAX_CANVAS_SIDE / height)
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(width * scale)
    canvas.height = Math.round(height * scale)
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('瀏覽器不支援截圖')
    ctx.fillStyle = '#f4f5f7'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.scale(scale, scale)
    ctx.drawImage(image, 0, 0, width, height)

    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error('無法輸出圖片'))),
        'image/png',
      ),
    )
  } finally {
    iframe.remove()
  }
}

export async function downloadScreenshot(
  input: TemplateInput,
  pressReleaseId: string,
  filename: string,
) {
  saveBlob(await renderPressScreenshot(input, pressReleaseId), `${filename}.png`)
}

