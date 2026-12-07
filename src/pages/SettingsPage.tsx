import { useEffect, useState } from 'react'
import {
  collection,
  deleteDoc,
  deleteField,
  doc,
  onSnapshot,
  serverTimestamp,
  setDoc,
} from 'firebase/firestore'
import { AlertTriangle, Plus, Trash2 } from 'lucide-react'
import { db } from '../lib/firebase'
import { useAuth } from '../lib/AuthContext'
import PageHeader from '../components/PageHeader'
import { Badge, Button, Field, Modal, Select, TextInput } from '../components/ui'
import SmtpSettingsCard from '../components/SmtpSettingsCard'
import RolePermissionsCard from '../components/RolePermissionsCard'
import PressContactsCard from '../components/PressContactsCard'
import InternalCopyCard from '../components/InternalCopyCard'
import StorageCleanupCard from '../components/StorageCleanupCard'
import { ROLES, ROLE_LABELS, normalizeRole, type Role } from '../constants'
import { hasPermission, validateUserDoc } from '../../shared/permissions'
import type { AppUser } from '../types'

/**
 * 狀態開關：啟用中／已停用。做成明確的開關而不是一小段文字，
 * 避免只是滑過、點到就停用了帳號。
 */
function StatusSwitch({
  user,
  locked,
  onToggle,
}: {
  user: AppUser
  locked: boolean
  onToggle: () => void
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={user.active}
      aria-label={`${user.displayName} 的帳號狀態`}
      onClick={onToggle}
      disabled={locked}
      title={locked ? '不能停用自己的帳號' : user.active ? '點一下停用帳號' : '點一下啟用帳號'}
      className="inline-flex items-center gap-2 text-xs text-slate-600 disabled:cursor-not-allowed disabled:opacity-50"
    >
      <span
        className={`relative h-5 w-9 rounded-full transition ${user.active ? 'bg-emerald-500' : 'bg-slate-300'}`}
      >
        <span
          className={`absolute top-0.5 size-4 rounded-full bg-white shadow transition-all ${user.active ? 'left-[18px]' : 'left-0.5'}`}
        />
      </span>
      {user.active ? '啟用中' : '已停用'}
    </button>
  )
}

/**
 * 每位使用者的「測試信收件信箱」。失焦時儲存；留空代表清除、改寄登入信箱。
 * key 綁著已儲存的值，存檔後（或存檔失敗被還原時）輸入框會跟著重設。
 */
function TestEmailInput({ user }: { user: AppUser }) {
  async function commit(raw: string) {
    const value = raw.trim()
    if (value === (user.testEmail ?? '')) return
    if (value && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value)) {
      alert('請輸入正確的 Email 格式。')
      return
    }
    await setDoc(
      doc(db, 'users', user.email),
      { testEmail: value ? value : deleteField() },
      { merge: true },
    )
  }

  return (
    <TextInput
      key={user.testEmail ?? ''}
      type="email"
      defaultValue={user.testEmail ?? ''}
      placeholder={`未設定（寄到 ${user.email}）`}
      onBlur={(e) => commit(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur()
      }}
      className="min-w-56"
    />
  )
}

export default function SettingsPage() {
  const { appUser, isAdmin } = useAuth()
  const [users, setUsers] = useState<AppUser[]>([])
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState({
    email: '',
    displayName: '',
    role: 'specialist' as Role,
  })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  // 管理員調整過的角色權限；沒有就是預設值。「可發送」徽章要照實際設定顯示
  const [overrides, setOverrides] = useState<Record<string, unknown> | undefined>()
  const [issues, setIssues] = useState<
    { email: string; list: ReturnType<typeof validateUserDoc> }[]
  >([])

  useEffect(() => {
    return onSnapshot(
      doc(db, 'settings', 'permissions'),
      (snap) => setOverrides(snap.data()?.roles),
      // 讀不到就沿用預設顯示，真正的判斷仍在 Cloud Functions
      () => setOverrides(undefined),
    )
  }, [])

  useEffect(() => {
    return onSnapshot(collection(db, 'users'), (snap) => {
      setUsers(snap.docs.map((d) => d.data() as AppUser))
      // 只列出不符合現行結構的資料，不做任何自動修正
      setIssues(
        snap.docs
          .map((d) => ({
            email: d.id,
            list: validateUserDoc(d.data() as Record<string, unknown>),
          }))
          .filter((r) => r.list.length > 0),
      )
    })
  }, [])

  if (!isAdmin) {
    return (
      <p className="p-16 text-center text-sm text-slate-400">
        只有管理員可以管理使用者。
      </p>
    )
  }

  async function save() {
    const email = draft.email.trim().toLowerCase()
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      setError('請輸入正確的 Email 格式。')
      return
    }
    setSaving(true)
    setError('')
    try {
      await setDoc(
        doc(db, 'users', email),
        {
          email,
          displayName: draft.displayName.trim() || email.split('@')[0],
          role: draft.role,
          active: true,
          createdAt: serverTimestamp(),
        },
        { merge: true },
      )
      setOpen(false)
      setDraft({ email: '', displayName: '', role: 'specialist' })
    } finally {
      setSaving(false)
    }
  }

  // 把自己降級或停用會當場鎖死自己，且只能到 Firestore Console 手動救回來
  function isSelf(u: AppUser) {
    return u.email === appUser?.email
  }

  async function changeRole(u: AppUser, role: Role) {
    if (isSelf(u) && role !== 'admin') {
      alert('不能把自己降級，否則會失去管理權限而無法復原。請改由其他管理員操作。')
      return
    }
    await setDoc(doc(db, 'users', u.email), { role }, { merge: true })
  }

  /** 名單頁只是顯示用，真正的判斷在 Cloud Functions。 */
  function canSendReal(role: string | undefined) {
    return hasPermission(
      role,
      'sendReal',
      overrides as Parameters<typeof hasPermission>[2],
    )
  }

  async function toggleActive(u: AppUser) {
    if (isSelf(u) && u.active) {
      alert('不能停用自己的帳號，停用後會立刻登出且無法自行復原。')
      return
    }
    if (u.active && !confirm(`確定要停用 ${u.displayName}（${u.email}）嗎？對方會無法登入。`)) {
      return
    }
    await setDoc(doc(db, 'users', u.email), { active: !u.active }, { merge: true })
  }

  async function remove(u: AppUser) {
    if (u.email === appUser?.email) {
      alert('不能刪除自己。')
      return
    }
    if (!confirm(`確定要移除 ${u.email} 的存取權限嗎？`)) return
    await deleteDoc(doc(db, 'users', u.email))
  }

  return (
    <>
      <PageHeader
        title="系統設定"
        description="寄信伺服器與使用者權限。只有管理員看得到這一頁。"
        actions={
          <Button variant="primary" onClick={() => setOpen(true)}>
            <Plus className="size-4" />
            新增使用者
          </Button>
        }
      />

      <div className="space-y-6 p-4 sm:p-6 lg:p-8">
        <RolePermissionsCard />
        <PressContactsCard />
        <InternalCopyCard />
        <StorageCleanupCard />
        <SmtpSettingsCard />

        {issues.length > 0 && (
          <div className="rounded-xl border border-amber-300 bg-amber-50 p-5">
            <h2 className="mb-1 flex items-center gap-2 text-sm font-semibold text-amber-900">
              <AlertTriangle className="size-4" />
              有 {issues.length} 筆使用者資料不符合現行結構
            </h2>
            <p className="mb-3 text-xs text-amber-800">
              以下資料僅列出、不會自動修正。請確認後手動調整 ——
              擅自猜測修正可能把原本就該停用的帳號誤開通。
            </p>
            <div className="space-y-2">
              {issues.map(({ email, list }) => (
                <div
                  key={email}
                  className="rounded-lg border border-amber-200 bg-white p-3"
                >
                  <div className="text-sm font-medium text-slate-800">
                    {email}
                  </div>
                  <ul className="mt-1 space-y-0.5">
                    {list.map((i) => (
                      <li key={i.field} className="text-xs text-slate-600">
                        <code className="text-amber-800">{i.field}</code> ={' '}
                        {i.actual} — {i.message}
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="rounded-xl border border-slate-200 bg-white">
          <div className="border-b border-slate-200 px-4 py-3">
            <h2 className="text-sm font-semibold text-slate-800">使用者</h2>
          </div>

          {/* round 31：手機（<md）改成卡片列表，md 以上維持原本的 table。 */}
          <div className="space-y-2 p-3 md:hidden">
            {users.map((u) => (
              <div
                key={u.email}
                className={`rounded-xl border border-slate-200 p-4 ${u.active ? '' : 'opacity-50'}`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-medium break-words text-slate-900">
                      {u.displayName}
                      {isSelf(u) && (
                        <span className="ml-2 text-xs font-normal text-slate-400">
                          （你自己）
                        </span>
                      )}
                    </div>
                    <div className="text-xs break-all text-slate-500">{u.email}</div>
                  </div>
                  <button
                    onClick={() => remove(u)}
                    className="shrink-0 rounded-lg p-2 text-slate-300 transition hover:bg-red-50 hover:text-red-600"
                    title="移除"
                    aria-label="移除"
                  >
                    <Trash2 className="size-4" />
                  </button>
                </div>
                <div className="mt-3 flex flex-wrap items-center gap-3">
                  <Select
                    value={normalizeRole(u.role) ?? 'specialist'}
                    onChange={(e) => changeRole(u, e.target.value as Role)}
                    disabled={isSelf(u)}
                    title={isSelf(u) ? '不能變更自己的角色' : undefined}
                    className="w-32 disabled:bg-slate-50 disabled:text-slate-400"
                  >
                    {ROLES.map((r) => (
                      <option key={r} value={r}>
                        {ROLE_LABELS[r]}
                      </option>
                    ))}
                  </Select>
                  {canSendReal(u.role) ? (
                    <Badge tone="green">可發送</Badge>
                  ) : (
                    <span className="text-xs text-slate-400">不可發送</span>
                  )}
                  <StatusSwitch
                    user={u}
                    locked={isSelf(u) && u.active}
                    onToggle={() => toggleActive(u)}
                  />
                </div>
                <div className="mt-3">
                  <div className="mb-1 text-xs text-slate-500">測試信收件信箱</div>
                  <TestEmailInput user={u} />
                </div>
              </div>
            ))}
          </div>

          <div className="hidden overflow-x-auto md:block">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-left text-xs text-slate-500">
              <tr>
                <th className="px-4 py-3 font-medium">名稱</th>
                <th className="px-4 py-3 font-medium">Email</th>
                <th className="px-4 py-3 font-medium">角色</th>
                <th className="px-4 py-3 font-medium">測試信收件信箱</th>
                <th className="px-4 py-3 font-medium">可發送</th>
                <th className="px-4 py-3 font-medium">狀態</th>
                <th className="px-4 py-3 text-right font-medium">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {users.map((u) => (
                <tr key={u.email} className={u.active ? '' : 'opacity-50'}>
                  <td className="px-4 py-3 font-medium text-slate-900">
                    {u.displayName}
                    {isSelf(u) && (
                      <span className="ml-2 text-xs font-normal text-slate-400">
                        （你自己）
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3 text-slate-600">{u.email}</td>
                  <td className="px-4 py-3">
                    <Select
                      value={normalizeRole(u.role) ?? 'specialist'}
                      onChange={(e) => changeRole(u, e.target.value as Role)}
                      disabled={isSelf(u)}
                      title={isSelf(u) ? '不能變更自己的角色' : undefined}
                      className="w-32 disabled:bg-slate-50 disabled:text-slate-400"
                    >
                      {ROLES.map((r) => (
                        <option key={r} value={r}>
                          {ROLE_LABELS[r]}
                        </option>
                      ))}
                    </Select>
                  </td>
                  <td className="px-4 py-3">
                    <TestEmailInput user={u} />
                  </td>
                  <td className="px-4 py-3">
                    {canSendReal(u.role) ? (
                      <Badge tone="green">可發送</Badge>
                    ) : (
                      <span className="text-slate-400">不可發送</span>
                    )}
                  </td>
                  <td className="px-4 py-3">
                    <StatusSwitch
                      user={u}
                      locked={isSelf(u) && u.active}
                      onToggle={() => toggleActive(u)}
                    />
                  </td>
                  <td className="px-4 py-3 text-right">
                    <button
                      onClick={() => remove(u)}
                      className="rounded-lg p-1.5 text-slate-300 transition hover:bg-red-50 hover:text-red-600"
                      title="移除"
                    >
                      <Trash2 className="size-4" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        </div>
      </div>

      <Modal
        open={open}
        title="新增使用者"
        onClose={() => setOpen(false)}
        footer={
          <>
            <Button onClick={() => setOpen(false)}>取消</Button>
            <Button
              variant="primary"
              onClick={save}
              disabled={saving || !draft.email.trim()}
            >
              {saving ? '新增中…' : '新增'}
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          {error && (
            <div className="rounded-lg bg-red-50 p-3 text-sm text-red-700">
              {error}
            </div>
          )}
          <Field
            label="Google 帳號 Email"
            hint="要跟對方登入時使用的 Google 帳號完全一致。"
          >
            <TextInput
              value={draft.email}
              onChange={(e) => setDraft({ ...draft, email: e.target.value })}
              placeholder="someone@gmail.com"
            />
          </Field>
          <Field label="顯示名稱">
            <TextInput
              value={draft.displayName}
              onChange={(e) =>
                setDraft({ ...draft, displayName: e.target.value })
              }
            />
          </Field>
          <Field label="角色" hint="管理員與主管可以按下正式發送；編輯只能發測試信。">
            <Select
              value={draft.role}
              onChange={(e) =>
                setDraft({ ...draft, role: e.target.value as Role })
              }
            >
              {ROLES.map((r) => (
                <option key={r} value={r}>
                  {ROLE_LABELS[r]}
                </option>
              ))}
            </Select>
          </Field>
        </div>
      </Modal>
    </>
  )
}
