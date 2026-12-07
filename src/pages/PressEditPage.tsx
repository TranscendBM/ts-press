import { useEffect, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import {
  collection,
  doc,
  getDoc,
  getDocs,
  serverTimestamp,
  updateDoc,
} from 'firebase/firestore'
import { createAutosaveController, type AutosaveController } from '../lib/autosave'
import {
  ArrowLeft,
  Camera,
  Check,
  Code2,
  Copy,
  Download,
  Eye,
  FileDown,
  FileType,
  ImageIcon,
  Paperclip,
  Save,
  Send,
  Trash2,
  Upload,
} from 'lucide-react'
import { db } from '../lib/firebase'
import PageHeader from '../components/PageHeader'
import { Badge, Button, Field, Modal, Select, TextArea, TextInput } from '../components/ui'
import {
  CATEGORIES,
  CATEGORY_LABELS,
  LANGUAGES,
  LANGUAGE_LABELS,
  MAX_ATTACHMENT_TOTAL_BYTES,
  type Category,
  type Language,
} from '../constants'
import type { AppUser, EmailSettings, PressRelease, StoredFile } from '../types'
import { blankVersions, formatBytes } from '../lib/helpers'
import { canonicalizePressForSync, createPressPatcher, type PressPatcher } from '../lib/pressContentSync'
import {
  deletePressFile,
  describeStorageError,
  uploadPressFile,
} from '../lib/storage'
import { renderBodyHtml, renderEmailHtml } from '../../shared/emailTemplate'
import { downloadPdf, downloadWord, downloadWordTemplate } from '../lib/exportDoc'
import { downloadScreenshot } from '../lib/exportImage'
import { parseWordDocument, type ParsedWordDocument } from '../lib/wordImport'
import { saveThenNavigate } from '../lib/saveThenNavigate'

export default function PressEditPage() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()

  const [press, setPress] = useState<PressRelease | null>(null)
  const [lang, setLang] = useState<Language>('tw')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [lastSavedAt, setLastSavedAt] = useState<Date | null>(null)
  // 版本控制的自動儲存：一次只允許一個網路 request 在飛行，儲存期間又有新
  // 編輯就自動追加送出，避免「較新的內容還沒寫入卻被標成已儲存」。
  // 詳見 src/lib/autosave.ts 的說明。
  const controllerRef = useRef<AutosaveController<PressRelease> | null>(null)
  // round 30 提交前審查追加：patch() 的 stale-closure 修正——見
  // src/lib/pressContentSync.ts 的 createPressPatcher() 說明。用這個 ref
  // 取代直接讀取 `press` state，確保同一個 tick 內連續呼叫 patch() 時，
  // 第二次一定是基於第一次呼叫「最新的結果」，不會讀到尚未 re-render 的
  // 舊值而遺失第一次的修改。
  const patcherRef = useRef<PressPatcher | null>(null)
  // 存最新的 save，讓自動儲存的計時器永遠呼叫到當前 render 的版本
  const saveRef = useRef<() => Promise<boolean>>(() => Promise.resolve(false))
  const [previewOpen, setPreviewOpen] = useState(false)
  const [htmlOpen, setHtmlOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const [templateDownloading, setTemplateDownloading] = useState(false)
  const [capturing, setCapturing] = useState(false)
  const [error, setError] = useState('')

  // round 34 新增：Word 匯入——選檔後先在這個 modal 裡預覽解析結果，
  // 使用者確認後才真的覆蓋目前分頁的 subject/bodyText（見下方
  // onWordImportPick／confirmWordImport）。
  const [wordImportOpen, setWordImportOpen] = useState(false)
  const [parsingImport, setParsingImport] = useState(false)
  const [parsedImport, setParsedImport] = useState<ParsedWordDocument | null>(null)
  const [importError, setImportError] = useState('')

  const heroInput = useRef<HTMLInputElement>(null)
  const attachInput = useRef<HTMLInputElement>(null)
  const wordImportInput = useRef<HTMLInputElement>(null)
  // 預覽要跟實際寄出的信一致，所以 logo 與新聞聯絡人也要帶進來
  const [emailSettings, setEmailSettings] = useState<EmailSettings | null>(null)
  // 負責人下拉：列出所有白名單使用者
  const [users, setUsers] = useState<AppUser[]>([])

  useEffect(() => {
    getDoc(doc(db, 'settings', 'email')).then((snap) => {
      if (snap.exists()) setEmailSettings(snap.data() as EmailSettings)
    })
    getDocs(collection(db, 'users')).then((snap) => {
      const list = snap.docs.map((d) => d.data() as AppUser)
      list.sort((a, b) =>
        (a.displayName || a.email).localeCompare(b.displayName || b.email),
      )
      setUsers(list)
    })
  }, [])

  useEffect(() => {
    if (!id) return
    getDoc(doc(db, 'pressReleases', id)).then((snap) => {
      if (snap.exists()) {
        const data = snap.data() as PressRelease
        // canonicalizePressForSync()：防禦性地在載入當下就確保一致性
        // （見該函式說明）——正常情況下 Firestore 裡的資料本來就該是一致
        // 的（寫入路徑與 Rules 都會保證），這裡只是多一層保險，不假設
        // 資料庫內容一定正確。
        const initial: PressRelease = canonicalizePressForSync({
          ...data,
          id: snap.id,
          versions: { ...blankVersions(), ...data.versions },
          attachments: data.attachments ?? [],
        })
        setPress(initial)
        // patcherRef 是 patch() 真正讀寫「最新內容」的地方（見上方欄位
        // 宣告的說明）——onChange 在這裡才呼叫 setPress／markEdited，
        // 兩者都是一般同步函式呼叫，沒有包在任何 React setState 的
        // updater function 裡，不會被 Strict Mode 的雙重呼叫影響到副作用。
        patcherRef.current = createPressPatcher(initial, (next) => {
          setPress(next)
          controllerRef.current?.markEdited(next)
        })
        controllerRef.current = createAutosaveController(initial, {
          write: async (snapshot) => {
            const { id: _id, createdAt: _c, ...rest } = snapshot
            void _id
            void _c
            await updateDoc(doc(db, 'pressReleases', id), {
              ...rest,
              updatedAt: serverTimestamp(),
            })
          },
          onSavingChange: (v) => {
            setSaving(v)
            if (v) setError('')
          },
          onDirtyChange: setDirty,
          onSaved: setLastSavedAt,
          onError: (err) => {
            console.error('儲存新聞稿失敗', err)
            setError(
              `儲存失敗，內容尚未寫入資料庫：${(err as Error)?.message ?? '請確認網路連線後再試。'}`,
            )
          },
        })
      }
      setLoading(false)
    })
  }, [id])

  // 只在瀏覽器關閉分頁／重新整理時提醒 —— 站內導航（返回、前往發送）
  // 各自已透過 saveThenNavigate 保證離開前存檔或阻擋離開。
  useEffect(() => {
    if (!dirty) return
    function onBeforeUnload(e: BeforeUnloadEvent) {
      e.preventDefault()
      e.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [dirty])

  // round 30 新增：patch() 是這個頁面唯一的狀態變更入口（不管是編輯欄位、
  // 上傳圖片、勾選同步 checkbox，還是任何未來新增的欄位），所以「US 版本
  // 是否要跟 WWW 保持一致」這條規則只需要在這裡強制一次——見
  // canonicalizePressForSync() 的說明，這樣不管哪個 onChange handler
  // 觸發了 patch()，結果一定符合同步規則，不會有任何修改路徑漏接。
  //
  // 提交前審查追加：實際的讀寫改成透過 patcherRef（見上方欄位宣告與
  // src/lib/pressContentSync.ts 的 createPressPatcher() 說明），不再直接
  // 讀取 `press` state——`press` 只在 render 完成後才會更新，若同一個
  // tick 內連續呼叫兩次 patch()，直接讀 `press` 會讓第二次呼叫看到第一次
  // 呼叫之前的舊值，蓋掉第一次剛做的修改。patcherRef 內部用同步更新的
  // 閉包變數取代，保證第二次呼叫一定是基於第一次的最新結果。
  // canonicalize 過的結果同時用於 setPress（畫面顯示）與
  // controllerRef.markEdited（autosave／手動儲存都走同一個 controller），
  // 兩者保證看到完全一致的內容，不會有「畫面看起來同步了，但存進資料庫
  // 的還是舊內容」這種分歧。
  function patch(updater: (p: PressRelease) => PressRelease) {
    patcherRef.current?.patch(updater)
  }

  function patchVersion(field: 'subject' | 'bodyText', value: string) {
    patch((p) => ({
      ...p,
      versions: {
        ...p.versions,
        [lang]: { ...p.versions[lang], [field]: value },
      },
    }))
  }

  /**
   * 儲存稿件。回傳是否成功 —— 呼叫端（例如「前往發送」）必須依這個結果
   * 決定要不要離開頁面，否則儲存失敗時使用者會帶著未存檔的內容去發送。
   *
   * 若儲存期間又發生新編輯，controllerRef 會自動追送最新內容，這裡回傳的
   * 是「呼叫當下最新的內容」是否確實寫入，而不是某一次過期 request 的結果。
   */
  async function save(): Promise<boolean> {
    return (await controllerRef.current?.save()) ?? false
  }

  saveRef.current = save

  // 自動儲存：停止編輯約 1.5 秒後自動存一次。
  // 依賴 press，每次內容變動就重設計時器，達成「停止輸入才存」的效果。
  useEffect(() => {
    if (!dirty || saving) return
    const timer = setTimeout(() => {
      void saveRef.current()
    }, 1500)
    return () => clearTimeout(timer)
  }, [press, dirty, saving])

  /**
   * 檔案異動一律「先確認 Firestore 已經寫入新的參照，才刪除舊檔案」。
   *
   * 先前是反過來：本地狀態一改就先刪 Storage 檔案，實際寫進 Firestore
   * 要等 1.5 秒的自動儲存防抖才會發生。如果那個空檔內分頁被關掉、或
   * 這次自動儲存剛好失敗，資料庫裡留著的就是「已經被刪除的舊檔案路徑」
   * ——記者收到的信、後台的下載連結都會指到一個不存在的檔案。
   * 换成先寫 Firestore（呼叫 save() 立即送出，不等防抖），確認成功後
   * 才刪舊檔，最壞情況只是留下一個沒人引用的孤兒檔案，而不是壞掉的參照。
   */
  async function onHeroPick(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file || !press || !id) return
    setUploading(true)
    setError('')
    try {
      const old = press.versions[lang].heroImage
      const stored = await uploadPressFile(id, 'hero', file)
      patch((p) => ({
        ...p,
        versions: {
          ...p.versions,
          [lang]: { ...p.versions[lang], heroImage: stored },
        },
      }))
      const saved = await save()
      if (saved && old?.path) {
        await deletePressFile(old.path)
      } else if (!saved) {
        setError(
          '圖片已上傳，但儲存變更時發生錯誤，請確認網路連線，系統會自動重試。',
        )
      }
    } catch (err) {
      setError(`圖片上傳失敗：${describeStorageError(err)}`)
    } finally {
      setUploading(false)
    }
  }

  async function removeHero() {
    if (!press) return
    const old = press.versions[lang].heroImage
    if (!old) return
    setError('')
    patch((p) => {
      const next = { ...p.versions[lang] }
      delete next.heroImage
      return { ...p, versions: { ...p.versions, [lang]: next } }
    })
    const saved = await save()
    if (!saved) {
      setError(
        '圖片移除尚未儲存成功，請確認網路連線，系統會自動重試；重試成功前檔案不會被刪除。',
      )
      return
    }
    try {
      await deletePressFile(old.path)
    } catch (err) {
      // Firestore 已經確認移除參照，這裡失敗只留下孤兒檔案，不影響資料正確性
      console.error('刪除舊圖片檔案失敗（僅留下孤兒檔案，資料本身正確）', err)
    }
  }

  async function onAttachPick(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? [])
    e.target.value = ''
    if (files.length === 0 || !press || !id) return

    const current = press.attachments.reduce((sum, a) => sum + a.size, 0)
    const incoming = files.reduce((sum, f) => sum + f.size, 0)
    if (current + incoming > MAX_ATTACHMENT_TOTAL_BYTES) {
      setError(
        `附件總大小超過 ${formatBytes(MAX_ATTACHMENT_TOTAL_BYTES)}，請壓縮圖片或減少檔案數。`,
      )
      return
    }

    setUploading(true)
    setError('')
    const uploaded: StoredFile[] = []
    try {
      for (const f of files) uploaded.push(await uploadPressFile(id, 'attachments', f))
    } catch (err) {
      // 這批裡已經成功上傳、但整批因為某個檔案失敗而不會寫入 Firestore 的
      // 檔案要立刻清掉，否則會變成沒有任何文件引用的孤兒檔案。
      for (const u of uploaded) {
        try {
          await deletePressFile(u.path)
        } catch (cleanupErr) {
          console.error('回收上傳失敗的附件時發生錯誤（可能留下孤兒檔案）', cleanupErr)
        }
      }
      setError(`附件上傳失敗：${describeStorageError(err)}`)
      setUploading(false)
      return
    }

    patch((p) => ({ ...p, attachments: [...p.attachments, ...uploaded] }))
    const saved = await save()
    if (!saved) {
      // 這裡不能刪除剛上傳的檔案 —— 本地狀態已經記著它們，一旦之後自動
      // 儲存重試成功，Firestore 就會引用到它們；現在刪掉反而會造成
      // 「引用已刪除檔案」的問題。留著讓自動儲存重試即可。
      setError(
        '附件已上傳，但儲存變更時發生錯誤，請確認網路連線，系統會自動重試。',
      )
    }
    setUploading(false)
  }

  async function removeAttachment(file: StoredFile) {
    setError('')
    patch((p) => ({
      ...p,
      attachments: p.attachments.filter((a) => a.path !== file.path),
    }))
    const saved = await save()
    if (!saved) {
      setError(
        '附件移除尚未儲存成功，請確認網路連線，系統會自動重試；重試成功前檔案不會被刪除。',
      )
      return
    }
    try {
      await deletePressFile(file.path)
    } catch (err) {
      console.error('刪除孤立附件檔案失敗（僅留下孤兒檔案，資料本身正確）', err)
    }
  }

  // round 34 新增：選好 .docx 後先純本機解析（不碰 Firestore/Storage），
  // 解析結果放進 modal 讓使用者確認過再真的寫進目前分頁——見下方
  // confirmWordImport()。解析失敗（例如選錯檔案格式）就地顯示錯誤，
  // 不開 modal。
  async function onWordImportPick(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    setParsingImport(true)
    setImportError('')
    try {
      const buffer = await file.arrayBuffer()
      const result = await parseWordDocument(buffer)
      setParsedImport(result)
      setWordImportOpen(true)
    } catch (err) {
      console.error('Word 匯入解析失敗', err)
      setImportError(
        `匯入失敗：無法解析這個檔案，請確認是 .docx 格式。（${(err as Error)?.message ?? '未知錯誤'}）`,
      )
    } finally {
      setParsingImport(false)
    }
  }

  // 匯入是覆蓋，不是附加——確認前已在 modal 裡明確提示過。
  function confirmWordImport() {
    if (!parsedImport) return
    patchVersion('subject', parsedImport.subject)
    patchVersion('bodyText', parsedImport.bodyText)
    setWordImportOpen(false)
    setParsedImport(null)
  }

  if (loading) {
    return <p className="p-16 text-center text-sm text-slate-400">載入中…</p>
  }
  if (!press) {
    return <p className="p-16 text-center text-sm text-slate-400">找不到這篇新聞稿。</p>
  }

  const version = press.versions[lang]
  const attachTotal = press.attachments.reduce((s, a) => s + a.size, 0)
  // round 30 新增：US 頁籤在同步中時，主旨／內文唯讀，避免使用者在畫面上
  // 打字卻馬上被下一次 canonicalize 蓋掉，造成「打了字又消失」的錯覺——
  // 這只是 UI 層的防呆，真正保證一致性的是 patch() 裡的
  // canonicalizePressForSync()。
  const usReadOnly = lang === 'us' && press.usSyncedWithWww === true

  // 下載與預覽共用同一份資料，確保看到的跟寄出的一致
  const templateInput = {
    subject: version.subject || '（尚未填寫主旨）',
    bodyText: version.bodyText || '（尚未填寫內文）',
    heroImageUrl: version.heroImage?.url,
    recipientName: '',
    language: lang,
    releaseDate: press.releaseDate,
    logoUrl: emailSettings?.logoUrl,
    contact: emailSettings?.contacts?.[lang],
    about: emailSettings?.about?.[lang]?.text,
    aboutLink: emailSettings?.about?.[lang]?.link,
  }
  const downloadName = `${press.title || '新聞稿'}_${lang}`

  // 內文轉乾淨語意 HTML（<p>/<h4>/<a>），供貼進公司 CMS 後台
  const bodyHtml = renderBodyHtml(version.bodyText || '')
  async function copyBodyHtml() {
    try {
      await navigator.clipboard.writeText(bodyHtml)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      setCopied(false)
    }
  }

  return (
    <>
      <PageHeader
        title="編輯新聞稿"
        description={
          saving
            ? '儲存中…'
            : dirty
              ? '編輯中，將自動儲存…'
              : lastSavedAt
                ? `已自動儲存 ${lastSavedAt.toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`
                : '所有變更已儲存'
        }
        actions={
          <>
            <Button
              onClick={() => {
                // 還有未儲存的內容（例如剛打完字、自動儲存的 1.5 秒防抖還沒到）
                // 就提醒一次，避免使用者以為已經存了、其實還沒送出。
                if (dirty && !confirm('有尚未儲存的變更，確定要離開嗎？')) return
                navigate('/press')
              }}
            >
              <ArrowLeft className="size-4" />
              返回
            </Button>
            <Button onClick={() => setPreviewOpen(true)}>
              <Eye className="size-4" />
              預覽
            </Button>
            <Button
              onClick={async () => {
                setDownloading(true)
                setError('')
                try {
                  await downloadWord(templateInput, downloadName, press.id)
                } catch (err) {
                  setError(
                    `Word 下載失敗：${err instanceof Error ? err.message : '請稍後再試'}`,
                  )
                } finally {
                  setDownloading(false)
                }
              }}
              disabled={downloading}
            >
              <FileType className="size-4" />
              {downloading ? '產生中…' : 'Word'}
            </Button>
            <Button onClick={() => downloadPdf(templateInput, downloadName)}>
              <FileDown className="size-4" />
              PDF
            </Button>
            <Button
              onClick={async () => {
                setCapturing(true)
                setError('')
                try {
                  await downloadScreenshot(templateInput, press.id, downloadName)
                } catch (err) {
                  setError(
                    `截圖失敗：${err instanceof Error ? err.message : '請稍後再試'}`,
                  )
                } finally {
                  setCapturing(false)
                }
              }}
              disabled={capturing}
              title="把預覽畫面存成 PNG 圖片"
            >
              <Camera className="size-4" />
              {capturing ? '產生中…' : '截圖'}
            </Button>
            <Button
              onClick={() => {
                setCopied(false)
                setHtmlOpen(true)
              }}
            >
              <Code2 className="size-4" />
              HTML
            </Button>
            <Button
              onClick={async () => {
                setTemplateDownloading(true)
                try {
                  await downloadWordTemplate(lang)
                } finally {
                  setTemplateDownloading(false)
                }
              }}
              disabled={templateDownloading}
            >
              <Download className="size-4" />
              {templateDownloading ? '產生中…' : 'Word 範本'}
            </Button>
            <Button
              onClick={() => wordImportInput.current?.click()}
              disabled={parsingImport || usReadOnly}
            >
              <Upload className="size-4" />
              {parsingImport ? '解析中…' : '匯入 Word'}
            </Button>
            <input
              ref={wordImportInput}
              type="file"
              accept=".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
              hidden
              onChange={onWordImportPick}
            />
            <Button variant="primary" onClick={save} disabled={saving || !dirty}>
              <Save className="size-4" />
              {saving ? '儲存中…' : '儲存'}
            </Button>
            <Button
              variant="primary"
              onClick={() =>
                // 儲存失敗就留在編輯頁，錯誤訊息已顯示在上方
                saveThenNavigate({
                  dirty,
                  save,
                  navigate: () => navigate(`/send?press=${press.id}`),
                })
              }
            >
              <Send className="size-4" />
              前往發送
            </Button>
          </>
        }
      />

      <div className="p-4 sm:p-6 lg:p-8">
        {error && (
          <div className="mb-5 rounded-lg bg-red-50 p-3 text-sm text-red-700">
            {error}
          </div>
        )}
        {importError && (
          <div className="mb-5 rounded-lg bg-red-50 p-3 text-sm text-red-700">
            {importError}
          </div>
        )}

        <div className="mb-6 grid grid-cols-2 gap-4 rounded-xl border border-slate-200 bg-white p-4 sm:grid-cols-6 sm:p-5">
          <div className="col-span-2">
            <Field label="稿件標題（僅供後台辨識）">
              <TextInput
                value={press.title}
                onChange={(e) => patch((p) => ({ ...p, title: e.target.value }))}
              />
            </Field>
          </div>
          <Field label="分類">
            <Select
              value={press.category}
              onChange={(e) =>
                patch((p) => ({ ...p, category: e.target.value as Category }))
              }
            >
              {CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {CATEGORY_LABELS[c]}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="發佈日期" hint="印在信件標題下方。">
            <TextInput
              type="date"
              value={press.releaseDate ?? ''}
              onChange={(e) =>
                patch((p) => ({ ...p, releaseDate: e.target.value }))
              }
            />
          </Field>
          <Field label="計畫發送日期" hint="內部排程用，不印在信上。">
            <TextInput
              type="date"
              value={press.scheduledDate ?? ''}
              onChange={(e) =>
                patch((p) => ({ ...p, scheduledDate: e.target.value }))
              }
            />
          </Field>
          <Field label="負責人">
            <Select
              value={press.ownerEmail ?? ''}
              onChange={(e) => {
                const email = e.target.value
                const u = users.find((x) => x.email === email)
                patch((p) => ({
                  ...p,
                  ownerEmail: email,
                  ownerName: u?.displayName || email,
                }))
              }}
            >
              <option value="">（未指定）</option>
              {users.map((u) => (
                <option key={u.email} value={u.email}>
                  {u.displayName || u.email}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white">
          <div className="flex gap-1 border-b border-slate-200 px-5 pt-4">
            {LANGUAGES.map((l) => {
              const done = press.versions[l]?.subject?.trim()
              return (
                <button
                  key={l}
                  onClick={() => setLang(l)}
                  className={`flex items-center gap-2 rounded-t-lg px-4 py-2.5 text-sm font-medium transition ${
                    lang === l
                      ? 'border-b-2 border-brand-600 text-brand-700'
                      : 'text-slate-500 hover:text-slate-800'
                  }`}
                >
                  {LANGUAGE_LABELS[l]}
                  {done ? (
                    <span className="size-1.5 rounded-full bg-emerald-500" />
                  ) : (
                    <span className="size-1.5 rounded-full bg-slate-300" />
                  )}
                </button>
              )
            })}
          </div>

          <div className="space-y-5 p-4 sm:p-5">
            {/* round 32：這顆勾選框決定的是「WWW 內容要不要輸出到 US」，
                是 WWW 這邊的動作/決定，所以放在 WWW 分頁；US 分頁只呈現
                同步後唯讀的結果與提示，不重複放勾選框。checkbox 本身的
                行為完全沒變——見 canonicalizePressForSync() 與 patch()
                的說明。 */}
            {lang === 'www' && (
              <label className="flex items-center gap-2 rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-700">
                <input
                  type="checkbox"
                  checked={press.usSyncedWithWww === true}
                  onChange={(e) => {
                    const checked = e.target.checked
                    // patch() 內部的 canonicalizePressForSync() 會在同一次
                    // 呼叫裡立刻把目前的 WWW 內容複製到 US（勾選時）；取消
                    // 勾選時純粹只改這個 boolean，US 目前的內容原封不動保留
                    // 下來，之後可以獨立編輯——見 canonicalizePressForSync()
                    // 與 patch() 的說明。
                    patch((p) => ({ ...p, usSyncedWithWww: checked }))
                  }}
                />
                US 版本與 WWW 版本保持相同
              </label>
            )}

            <Field
              label="信件主旨"
              hint={
                usReadOnly
                  ? '此欄位與 WWW 版本同步中，如需個別編輯請先到 WWW 分頁取消「US 版本與 WWW 版本保持相同」的勾選。'
                  : '按 Enter 可手動斷行；斷行只顯示在信件內文、Word、PDF 的大標題，收件匣看到的主旨仍是一行。'
              }
            >
              <TextArea
                rows={2}
                value={version.subject}
                onChange={(e) => patchVersion('subject', e.target.value)}
                readOnly={usReadOnly}
                className={usReadOnly ? 'bg-slate-50 text-slate-500' : ''}
                placeholder={
                  lang === 'tw' ? '創見資訊發表…' : 'Transcend Announces…'
                }
              />
            </Field>

            <Field
              label="內文"
              hint={
                usReadOnly
                  ? '此欄位與 WWW 版本同步中，如需個別編輯請先到 WWW 分頁取消「US 版本與 WWW 版本保持相同」的勾選。'
                  : '空一行代表分段。開頭加「## 」的行會變成小標題。網址會自動變成連結。'
              }
            >
              <TextArea
                rows={16}
                value={version.bodyText}
                onChange={(e) => patchVersion('bodyText', e.target.value)}
                readOnly={usReadOnly}
                className={usReadOnly ? 'bg-slate-50 text-slate-500 leading-relaxed' : 'leading-relaxed'}
              />
            </Field>

            <Field label="內文圖片" hint="會內嵌顯示在內文最上方，建議寬度 600px 以上。">
              {version.heroImage ? (
                <div className="flex items-center gap-4 rounded-lg border border-slate-200 p-3">
                  <img
                    src={version.heroImage.url}
                    alt=""
                    className="h-16 w-24 rounded object-cover"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm text-slate-700">
                      {version.heroImage.name}
                    </div>
                    <div className="text-xs text-slate-400">
                      {formatBytes(version.heroImage.size)}
                    </div>
                  </div>
                  <Button variant="ghost" onClick={removeHero}>
                    <Trash2 className="size-4" />
                    移除
                  </Button>
                </div>
              ) : (
                <Button
                  onClick={() => heroInput.current?.click()}
                  disabled={uploading}
                >
                  <ImageIcon className="size-4" />
                  上傳圖片
                </Button>
              )}
              <input
                ref={heroInput}
                type="file"
                accept="image/*"
                hidden
                onChange={onHeroPick}
              />
            </Field>
          </div>
        </div>

        <div className="mt-6 rounded-xl border border-slate-200 bg-white p-4 sm:p-5">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-slate-800">
                郵件附件
              </h3>
              <p className="mt-0.5 text-xs text-slate-400">
                三個語言版本共用。已使用 {formatBytes(attachTotal)} /{' '}
                {formatBytes(MAX_ATTACHMENT_TOTAL_BYTES)}
              </p>
            </div>
            <Button
              onClick={() => attachInput.current?.click()}
              disabled={uploading}
            >
              <Paperclip className="size-4" />
              {uploading ? '上傳中…' : '加入附件'}
            </Button>
            <input
              ref={attachInput}
              type="file"
              multiple
              hidden
              onChange={onAttachPick}
            />
          </div>

          {press.attachments.length === 0 ? (
            <p className="py-6 text-center text-sm text-slate-400">
              尚未加入附件
            </p>
          ) : (
            <div className="divide-y divide-slate-100">
              {press.attachments.map((a) => (
                <div key={a.path} className="flex items-center gap-3 py-2.5">
                  <Paperclip className="size-4 shrink-0 text-slate-400" />
                  <a
                    href={a.url}
                    target="_blank"
                    rel="noreferrer"
                    className="min-w-0 flex-1 truncate text-sm text-slate-700 hover:text-brand-700"
                  >
                    {a.name}
                  </a>
                  <Badge>{formatBytes(a.size)}</Badge>
                  <button
                    onClick={() => removeAttachment(a)}
                    className="rounded-lg p-1.5 text-slate-300 transition hover:bg-red-50 hover:text-red-600"
                    title="移除"
                  >
                    <Trash2 className="size-4" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      <Modal
        open={previewOpen}
        wide
        title={`預覽 — ${LANGUAGE_LABELS[lang]}`}
        onClose={() => setPreviewOpen(false)}
        footer={<Button onClick={() => setPreviewOpen(false)}>關閉</Button>}
      >
        <iframe
          title="email-preview"
          className="h-[60vh] w-full rounded-lg border border-slate-200"
          srcDoc={renderEmailHtml(templateInput)}
        />
      </Modal>

      <Modal
        open={htmlOpen}
        wide
        title={`內文 HTML — ${LANGUAGE_LABELS[lang]}`}
        onClose={() => setHtmlOpen(false)}
        footer={
          <>
            <Button onClick={() => setHtmlOpen(false)}>關閉</Button>
            <Button variant="primary" onClick={copyBodyHtml}>
              {copied ? (
                <>
                  <Check className="size-4" />
                  已複製
                </>
              ) : (
                <>
                  <Copy className="size-4" />
                  複製 HTML
                </>
              )}
            </Button>
          </>
        }
      >
        <p className="mb-3 text-xs text-slate-500">
          目前語言版本的內文，已轉成乾淨的 HTML（段落 <code>&lt;p&gt;</code>、小標題{' '}
          <code>&lt;h4&gt;</code>、連結 <code>&lt;a&gt;</code>），可直接貼進公司後台。
          不含標題、圖片與附件。
        </p>
        <textarea
          readOnly
          value={bodyHtml}
          onFocus={(e) => e.currentTarget.select()}
          className="h-[52vh] w-full resize-none rounded-lg border border-slate-200 bg-slate-50 p-3 font-mono text-xs leading-relaxed text-slate-800"
        />
      </Modal>

      <Modal
        open={wordImportOpen}
        wide
        title={`匯入 Word — ${LANGUAGE_LABELS[lang]}`}
        onClose={() => {
          setWordImportOpen(false)
          setParsedImport(null)
        }}
        footer={
          <>
            <Button
              onClick={() => {
                setWordImportOpen(false)
                setParsedImport(null)
              }}
            >
              取消
            </Button>
            <Button variant="primary" onClick={confirmWordImport} disabled={!parsedImport}>
              確認匯入
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <div className="rounded-lg bg-amber-50 p-3 text-xs text-amber-800">
            匯入會直接覆蓋目前「{LANGUAGE_LABELS[lang]}」分頁已輸入的主旨與內文，確認前請先確認下方預覽正確。
          </div>

          {parsedImport && parsedImport.warnings.length > 0 && (
            <div className="rounded-lg bg-amber-50 p-3 text-xs text-amber-800">
              {parsedImport.warnings.map((w, i) => (
                <div key={i}>{w}</div>
              ))}
            </div>
          )}

          <div>
            <p className="mb-1 text-xs font-medium text-slate-500">主旨</p>
            <p className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm text-slate-800">
              {parsedImport?.subject || '（未偵測到標題）'}
            </p>
          </div>

          <div>
            <p className="mb-1 text-xs font-medium text-slate-500">內文預覽</p>
            <iframe
              title="word-import-preview"
              className="h-[40vh] w-full rounded-lg border border-slate-200 bg-white"
              srcDoc={`<style>body{font-family:sans-serif;padding:12px;line-height:1.6;color:#1f2430}table{border-collapse:collapse}td,th{border:1px solid #e6e8ec;padding:4px 8px}</style>${renderBodyHtml(parsedImport?.bodyText ?? '')}`}
            />
          </div>
        </div>
      </Modal>
    </>
  )
}
