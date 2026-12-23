import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { del, get, getApiBase, patch, post, put } from '../api';
import type { Account, AiConfig, ArchiveRow, BackupJob, BackupOptionKey, BackupOptionsState, ChatTemplate, Conversation, SettingsInfo } from '../types';
import { DEFAULT_DRAFT_LANGS, LANGS, langZh } from '../types';
import { APP_VERSION } from '../version';
import { copyToClipboard } from '../clipboard';
import {
  Avatar, Field, IconBook, IconBot, IconContact, IconCopy, IconEdit, IconGlobe, IconLogout, IconPlus, IconQr,
  IconRefresh, IconTerminal, IconTrash, IconZap, Sheet, Switch,
} from './ui';
interface Props {
  accounts: Account[];
  aiConfigs: AiConfig[];
  settings: SettingsInfo;
  templates: ChatTemplate[];
  role: 'admin' | 'staff';
  activeAccount: string;
  onAccountChange: (id: string) => void;
  /** Opens an archived/manual backup as a read-only workspace account. */
  onOpenBackup?: (id: string) => void;
  /** Minutes before an opened backup closes itself (0 = off). */
  backupAutoClose?: number;
  onBackupAutoCloseChange?: (minutes: number) => void;
  /** Server-side manual backup jobs tracked globally by App. */
  backupJobs?: BackupJob[];
  backupRefreshKey?: number;
  onBackupJobStarted?: (job: BackupJob) => void;
  onBackupJobsSync?: (jobs: BackupJob[]) => void;
  /** Staff self-binding: the app must pin its workspace to the new account. */
  onStaffBound?: (accountId: string) => void;
  onClose: () => void;
  onRefresh: () => Promise<void>;
  onLogout: () => void;
  onLogoutAll?: () => void | Promise<void>;
  onToast: (kind: 'ok' | 'err', text: string) => void;
  registerBack?: (handler: () => boolean) => () => void;
}

type AiForm = {
  name: string; url: string; apiKey: string; model: string;
  systemPrompt: string; temperature: number; isDefault: boolean;
};

const emptyAi: AiForm = { name: '', url: '', apiKey: '', model: '', systemPrompt: '', temperature: 0.2, isDefault: false };

function isOnlineStatus(status: string): boolean {
  const v = (status || '').trim().toLowerCase();
  return ['connected', 'ready', 'authenticated', 'online', 'open'].includes(v);
}

/** True only when remote is a strictly newer dotted version than current. */
function versionNewer(remote: string, current: string): boolean {
  const a = String(remote ?? '').split('.').map((n) => Number(n) || 0);
  const b = String(current ?? '').split('.').map((n) => Number(n) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return false;
}

function statusLabel(status: string): string {
  const v = (status || '').trim().toLowerCase();
  if (v === 'connecting') return '连接中';
  if (v.includes('disconnect') || v.includes('logout') || v.includes('closed')) return '未连接';
  if (isOnlineStatus(v)) return '在线';
  if (v.includes('qr')) return '等待扫码';
  if (v.includes('starting') || v.includes('connect') || v.includes('initial')) return '连接中';
  if (v.includes('error') || v.includes('fail')) return '异常';
  return status || '未知';
}

type TemplateGroup = { name: string; count: number; items?: { id: string; title: string }[] };
type ScriptRow = { id: string; title: string; body: string; bodyZh?: string | null; category: string; owner?: string; ownerName?: string };

/**
 * Full-height script management surface: large list, per-item move, multi-select
 * batch move/delete. Rendered inline in settings and full-screen via portal.
 */
function ScriptListManager({ templates, role, onToast, onChanged }: {
  templates: ScriptRow[];
  role: 'admin' | 'staff';
  onToast: (kind: 'ok' | 'err', text: string) => void;
  onChanged: () => Promise<void> | void;
}) {
  const isStaff = role === 'staff';
  const groups: { name: string; count: number }[] = [];
  for (const t of templates) {
    const category = t.category || '通用';
    if (!groups.some((g) => g.name === category)) groups.push({ name: category, count: 0 });
  }
  const [selectMode, setSelectMode] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [batchTarget, setBatchTarget] = useState('');
  const [moveTarget, setMoveTarget] = useState<{ id: string; title: string } | null>(null);
  const [moveTo, setMoveTo] = useState('');
  const [busy, setBusy] = useState(false);

  const owned = (t: ScriptRow) => !isStaff || (t.owner || 'admin') !== 'admin';

  async function bulkMove() {
    const ids = [...picked];
    if (ids.length === 0 || !batchTarget) return;
    setBusy(true);
    try {
      const res = await post<{ moved: number }>('/templates/bulk-move', { ids, category: batchTarget });
      setPicked(new Set());
      setSelectMode(false);
      await onChanged();
      onToast('ok', `已移动 ${res.moved} 条话术到「${batchTarget}」`);
    } catch (e: any) {
      onToast('err', e.message ?? '批量移动失败');
    } finally {
      setBusy(false);
    }
  }

  async function bulkDelete() {
    const ids = [...picked];
    if (ids.length === 0) return;
    if (!window.confirm(`确定删除所选 ${ids.length} 条话术？此操作不可恢复。`)) return;
    setBusy(true);
    try {
      const res = await post<{ deleted: number }>('/templates/bulk-delete', { ids });
      setPicked(new Set());
      setSelectMode(false);
      await onChanged();
      onToast('ok', `已删除 ${res.deleted} 条话术`);
    } catch (e: any) {
      onToast('err', e.message ?? '批量删除失败');
    } finally {
      setBusy(false);
    }
  }

  async function moveOne() {
    if (!moveTarget || !moveTo) return;
    setBusy(true);
    try {
      await post('/templates/bulk-move', { ids: [moveTarget.id], category: moveTo });
      setMoveTarget(null);
      await onChanged();
      onToast('ok', `已移动「${moveTarget.title}」到「${moveTo}」`);
    } catch (e: any) {
      onToast('err', e.message ?? '移动失败');
    } finally {
      setBusy(false);
    }
  }

  const list = (
    <div className="script-manage-list">
      <div className="kv script-manage-tools">
        {!selectMode ? (
          <button className="btn-mini" disabled={templates.length === 0} onClick={() => { setPicked(new Set()); setSelectMode(true); }}>批量管理</button>
        ) : (          <>
            <button className="btn-mini" onClick={() => setPicked(new Set(templates.filter(owned).map((t) => t.id)))}>全选</button>
            <button className="btn-mini" onClick={() => setPicked(new Set())}>取消全选</button>
            <button className="btn-mini" onClick={() => { setSelectMode(false); setPicked(new Set()); }}>退出批量</button>
            <span className="muted small">已选 {picked.size} / {templates.filter(owned).length}</span>
          </>
        )}
      </div>
      {templates.length === 0 && <p className="muted">还没有话术</p>}
      {templates.map((t) => (
        <div key={t.id} className="script-manage-item">
          {selectMode ? (
            <input
              type="checkbox"
              className="script-check"
              disabled={!owned(t)}
              checked={picked.has(t.id)}
              onChange={(e) => {
                const next = new Set(picked);
                if (e.target.checked) next.add(t.id);
                else next.delete(t.id);
                setPicked(next);
              }}
            />
          ) : null}
          <div className="script-item-main">
            <div className="script-item-title">
              <span>{t.title}</span>
              <span className="badge-soft">{t.ownerName || '管理员'}</span>
            </div>
            <span className="muted small">{(t.bodyZh || t.body || '').slice(0, 40)}</span>
          </div>
          <div className="script-item-actions">
            {owned(t) && (
              <>
                <button className="btn-mini" onClick={() => { setMoveTarget({ id: t.id, title: t.title }); setMoveTo(groups.find((g) => g.name !== t.category)?.name ?? ''); }}>移动</button>
                <button
                  className="btn-mini danger"
                  onClick={async () => {
                    if (!window.confirm(`删除话术「${t.title}」？`)) return;
                    try {
                      await post('/templates/bulk-delete', { ids: [t.id] });
                      await onChanged();
                      onToast('ok', '已删除');
                    } catch (e: any) {
                      onToast('err', e.message ?? '删除失败');
                    }
                  }}
                >删除</button>
              </>
            )}
          </div>
        </div>
      ))}
      {selectMode && (
        <div className="script-batch-bar">
          <select className="input" value={batchTarget} onChange={(e) => setBatchTarget(e.target.value)}>
            <option value="">移动到分组…</option>
            {groups.filter((g) => g.name !== '').map((g) => (
              <option key={g.name} value={g.name}>{g.name}</option>
            ))}
          </select>
          <button className="btn btn-primary" disabled={busy || picked.size === 0 || !batchTarget} onClick={() => void bulkMove()}>移动所选</button>
          <button className="btn danger" disabled={busy || picked.size === 0} onClick={() => void bulkDelete()}>删除所选</button>
        </div>
      )}

      <Sheet open={moveTarget !== null} title={`移动「${moveTarget?.title ?? ''}」`} onClose={() => { if (!busy) setMoveTarget(null); }}>
        <div className="form">
          <Field label="移动到分组">
            <select className="input" value={moveTo} onChange={(e) => setMoveTo(e.target.value)}>
              {groups.map((g) => (
                <option key={g.name} value={g.name}>{g.name}{g.count > 0 ? `（${g.count}）` : ''}</option>
              ))}
            </select>
          </Field>
          <button className="btn btn-primary btn-block" disabled={busy || !moveTo} onClick={() => void moveOne()}>移动</button>
          <button className="btn btn-ghost btn-block" disabled={busy} onClick={() => setMoveTarget(null)}>取消</button>
        </div>
      </Sheet>
    </div>
  );

  if (isStaff) {
    return <div className="script-manage">{list}</div>;
  }
  return <div className="script-manage">{list}</div>;
}
/** Sub-nav for the settings scripts tab: list / groups / import-export. */
function TemplatesManagerTabs({ templates, role, onToast, onChanged, syncOn }: {
  templates: ScriptRow[];
  role: 'admin' | 'staff';
  onToast: (kind: 'ok' | 'err', text: string) => void;
  onChanged: () => Promise<void> | void;
  syncOn: boolean;
}) {
  const isStaff = role === 'staff';
  const [sub, setSub] = useState<'list' | 'groups' | 'io'>('list');
  const [fullOpen, setFullOpen] = useState(false);
  const subTabs: [typeof sub, string][] = [['list', '话术列表'], ['groups', '分组管理'], ['io', '导入 / 导出']];
  return (
    <>
      <div className="settings-tabs script-sub-tabs">
        {subTabs.map(([id, label]) => (
          <button key={id} className={sub === id ? 'on' : ''} onClick={() => setSub(id)}>{label}</button>
        ))}
      </div>
      {sub === 'list' && (
        <>
          {!fullOpen && (
            <div className="kv">
              <button className="btn-mini" onClick={() => setFullOpen(true)}>全屏编辑（更大区域）</button>
            </div>
          )}
          <div className="script-manage-inline">
            <ScriptListManager templates={templates} role={role} onToast={onToast} onChanged={onChanged} />
          </div>
        </>
      )}
      {sub === 'groups' && !isStaff && <TemplateGroupManager onToast={onToast} onChanged={onChanged} syncOn={syncOn} />}
      {sub === 'groups' && isStaff && <p className="muted">分组的创建与删除由管理员统一管理；你可以在话术列表里移动自己的话术。</p>}
      {sub === 'io' && <ScriptImportExport templates={templates} role={role} onToast={onToast} onChanged={onChanged} syncOn={syncOn} />}
      {fullOpen && createPortal(
        <div className="script-fullscreen">
          <div className="script-fullscreen-head">
            <h2>话术管理</h2>
            <button className="icon-btn" onClick={() => setFullOpen(false)} aria-label="关闭">✕</button>
          </div>
          <div className="script-fullscreen-body">
            <ScriptListManager templates={templates} role={role} onToast={onToast} onChanged={onChanged} />
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}

/** Import / export card extracted so settings and staff share one surface. */
function ScriptImportExport({ templates, role, onToast, onChanged, syncOn }: {
  templates: ScriptRow[];
  role: 'admin' | 'staff';
  onToast: (kind: 'ok' | 'err', text: string) => void;
  onChanged: () => Promise<void> | void;
  syncOn: boolean;
}) {
  const isStaff = role === 'staff';
  const importFileRef = useRef<HTMLInputElement>(null);
  const [importBusy, setImportBusy] = useState(false);
  const [exportScope, setExportScope] = useState('all');
  const [syncBusy, setSyncBusy] = useState(false);

  const owners: { owner: string; name: string }[] = [];
  for (const t of templates) {
    const owner = t.owner || 'admin';
    if (!owners.some((o) => o.owner === owner)) owners.push({ owner, name: t.ownerName || '管理员' });
  }

  /** 管理员开关：员工添加的话术是否自动同步到后台。 */
  async function toggleSync() {
    setSyncBusy(true);
    try {
      await put('/settings', { staffTemplatesSync: !syncOn });
      await onChanged();
      onToast('ok', !syncOn ? '已开启：员工添加的话术会自动同步到后台' : '已关闭：员工将看不到管理员的话术');
    } catch (e: any) {
      onToast('err', e.message ?? '操作失败');
    } finally {
      setSyncBusy(false);
    }
  }

  async function doExport() {
    try {
      const query = !isStaff && exportScope !== 'all' ? `?owner=${encodeURIComponent(exportScope)}` : '';
      const data = await get<{ items: { title: string }[] }>(`/templates/export${query}`);
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `wa-crm-话术-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(a.href);
      onToast('ok', `已导出 ${data.items.length} 条话术`);
    } catch (e: any) {
      onToast('err', e.message ?? '导出失败');
    }
  }

  async function doImport(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setImportBusy(true);
    try {
      const payload = JSON.parse(await file.text());
      const res = await post<{ imported: number; skipped: number; updated?: number }>('/templates/import', payload);
      await onChanged();
      onToast('ok', `导入完成：新增 ${res.imported} 条，跳过重复 ${res.skipped} 条`);
    } catch (e: any) {
      onToast('err', e?.message ?? '导入失败（请确认选择的是备份 JSON 文件）');
    } finally {
      setImportBusy(false);
    }
  }

  return (
    <div className="settings-card">
      {!isStaff && (
        <>
          <div className="card-head">
            <div className="card-title"><strong>员工话术同步</strong></div>
            <button className="btn-mini" disabled={syncBusy} onClick={() => void toggleSync()}>{syncOn ? '开' : '关'}</button>
          </div>
          <p className="field-hint">{syncOn ? '开启：员工添加的话术自动同步到后台，且员工可看到管理员的话术。' : '关闭：员工看不到管理员的话术，也无法添加话术。'}</p>
        </>
      )}
      {isStaff && <p className="field-hint">话术同步由管理员控制。</p>}
      <div className="card-head">
        <div className="card-title"><strong>导出</strong></div>
        <span className="badge-soft">{templates.length} 条可导出</span>
      </div>
      {!isStaff && (
        <div className="kv">
          <span>导出范围</span>
          <select className="input input-inline" value={exportScope} onChange={(e) => setExportScope(e.target.value)}>
            <option value="all">全部分组</option>
            {owners.map((o) => (
              <option key={o.owner} value={o.owner}>{o.name}</option>
            ))}
          </select>
          <button className="btn-mini" onClick={() => void doExport()}>导出 JSON</button>
        </div>
      )}
      {isStaff && (
        <div className="kv"><button className="btn-mini" onClick={() => void doExport()}>导出我的话术</button></div>
      )}
      <div className="card-head">
        <div className="card-title"><strong>导入</strong></div>
      </div>
      <p className="field-hint">
        {isStaff ? '导入的话术会进入你自己的分组。' : '导入到：在文件内指定归属，或使用上方「分组管理」调整。'}
      </p>
      <button className="btn-mini" disabled={importBusy} onClick={() => importFileRef.current?.click()}>
        {importBusy ? '导入中…' : '选择 JSON 文件导入'}
      </button>
      <input ref={importFileRef} type="file" accept=".json,application/json" hidden onChange={(e) => void doImport(e)} />
    </div>
  );
}

function TemplateGroupManager({ onToast, onChanged, syncOn }: { onToast: (kind: 'ok' | 'err', text: string) => void; onChanged: () => Promise<void> | void; syncOn: boolean }) {
  const [groups, setGroups] = useState<TemplateGroup[]>([]);
  const [newName, setNewName] = useState('');
  const [busy, setBusy] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<TemplateGroup | null>(null);
  const [moveTo, setMoveTo] = useState('');
  const [picked, setPicked] = useState<Set<string>>(new Set());

  const load = async () => {
    try {
      setGroups(await get<TemplateGroup[]>('/templates/groups'));
    } catch (e: any) {
      onToast('err', e.message ?? '读取分组失败');
    }
  };
  useEffect(() => { void load(); }, []);

  async function addGroup() {
    if (!newName.trim()) return;
    setBusy(true);
    try {
      await post('/templates/groups', { name: newName.trim() });
      setNewName('');
      await load();
      onToast('ok', '分组已创建');
    } catch (e: any) {
      onToast('err', e.message ?? '创建失败');
    } finally {
      setBusy(false);
    }
  }

  async function tryDelete(group: TemplateGroup) {
    setBusy(true);
    try {
      // Check inside first: a non-empty group opens the move-or-delete sheet.
      const detail = await get<TemplateGroup>(`/templates/groups/${encodeURIComponent(group.name)}`);
      if (detail.count > 0) {
        setPicked(new Set());
        setMoveTo(groups.find((g) => g.name !== group.name)?.name ?? '');
        setDeleteTarget({ ...group, items: detail.items });
        return;
      }
      await del(`/templates/groups/${encodeURIComponent(group.name)}`);
      await load();
      await onChanged();
      onToast('ok', `已删除空分组「${group.name}」`);
    } catch (e: any) {
      onToast('err', e.message ?? '删除失败');
    } finally {
      setBusy(false);
    }
  }

  async function purge(group: TemplateGroup) {
    setBusy(true);
    try {
      await post('/templates/groups/purge', { name: group.name });
      setDeleteTarget(null);
      await load();
      await onChanged();
      onToast('ok', `已删除分组「${group.name}」及其 ${group.count} 条话术`);
    } catch (e: any) {
      onToast('err', e.message ?? '删除失败');
    } finally {
      setBusy(false);
    }
  }

  async function moveSelected() {
    if (!deleteTarget) return;
    const ids = [...picked];
    if (ids.length === 0 || !moveTo) return;
    setBusy(true);
    try {
      const total = deleteTarget.items?.length ?? deleteTarget.count ?? 0;
      const movesAll = ids.length >= total;
      await post('/templates/groups/move', { from: deleteTarget.name, to: moveTo, ids });
      // Only delete the group when every script moved out; a partial move
      // leaves the remaining scripts in their group (DELETE would 400 anyway).
      if (movesAll) await del(`/templates/groups/${encodeURIComponent(deleteTarget.name)}`);
      setDeleteTarget(null);
      setPicked(new Set());
      await load();
      await onChanged();
      onToast('ok', movesAll ? `已移动 ${ids.length} 条话术并删除分组「${deleteTarget.name}」` : `已移动 ${ids.length} 条话术到「${moveTo}」`);
    } catch (e: any) {
      onToast('err', e.message ?? '移动失败');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="settings-card">
        <div className="card-head">
          <div className="card-title"><strong>标签分组管理</strong></div>
          <span className="badge-soft">{groups.length} 个分组</span>
        </div>
        <div className="feature-action-row">
          <input
            className="input"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="新分组名称，例如：日常 / 价格 / 合同"
            onKeyDown={(e) => { if (e.key === 'Enter') void addGroup(); }}
          />
          <button className="btn-mini" disabled={busy || !newName.trim()} onClick={() => void addGroup()}>新增分组</button>
        </div>
        <div className="tpl-list">
          {groups.length === 0 && <p className="muted">还没有分组</p>}
          {groups.map((g) => (
            <div key={g.name} className="backup-conv">
              <span className="backup-conv-name">{g.name}</span>
              <span className="badge-soft">{g.count} 条</span>
              <button className="icon-btn danger" title="删除分组" disabled={busy} onClick={() => void tryDelete(g)}>
                <IconTrash size={15} />
              </button>
            </div>
          ))}
        </div>
      </div>

      <Sheet open={deleteTarget !== null} title={`删除分组「${deleteTarget?.name ?? ''}」`} onClose={() => { if (!busy) setDeleteTarget(null); }}>
        <div className="form">
          <p>该分组下还有 <strong>{deleteTarget?.count}</strong> 条话术。你可以把要保留的话术移动到其他分组，或连同话术一起删除。</p>
          <Field label="移动到">
            <select className="input" value={moveTo} onChange={(e) => setMoveTo(e.target.value)}>
              {(groups.filter((g) => g.name !== deleteTarget?.name)).map((g) => (
                <option key={g.name} value={g.name}>{g.name}{g.count > 0 ? `（${g.count}）` : ''}</option>
              ))}
            </select>
          </Field>
          <div className="kv">
            <button className="btn-mini" onClick={() => setPicked(new Set((deleteTarget?.items ?? []).map((s) => s.id)))}>全选</button>
            <button className="btn-mini" onClick={() => setPicked(new Set())}>取消全选</button>
            <span className="muted small">已选 {picked.size} 条</span>
          </div>
          <div className="tpl-list">
            {(deleteTarget?.items ?? []).map((s) => (
              <label key={s.id} className="bulk-target">
                <input
                  type="checkbox"
                  checked={picked.has(s.id)}
                  onChange={(e) => {
                    const next = new Set(picked);
                    if (e.target.checked) next.add(s.id);
                    else next.delete(s.id);
                    setPicked(next);
                  }}
                />
                <span>{s.title}</span>
              </label>
            ))}
          </div>
          <button className="btn btn-primary btn-block" disabled={busy || picked.size === 0 || !moveTo} onClick={() => void moveSelected()}>
            移动所选 {picked.size} 条到「{moveTo}」并删除分组
          </button>
          <button className="btn danger btn-block" disabled={busy} onClick={() => deleteTarget && void purge(deleteTarget)}>
            不移动，删除分组和全部 {deleteTarget?.count} 条话术
          </button>
          <button className="btn btn-ghost btn-block" disabled={busy} onClick={() => setDeleteTarget(null)}>取消</button>
        </div>
      </Sheet>
    </>
  );
}

type StaffRow = { id: string; label: string; loginKey: string; accountId: string | null; accountName: string; createdAt: number };


const BACKUP_FAILURE_LABELS: Record<string, string> = {
  not_found: '消息或媒体已不存在',
  rate_limited: '网关限流',
  gateway_error: '网关或网络异常',
  timeout: '拉取超时',
  source_unavailable: '源账号未连接或已不可用',
  not_supported: '账号类型不支持媒体下载',
  unavailable: '消息缺少可下载的媒体',
  unknown: '其他原因',
};

function failureReasonLabel(reason: string): string {
  return BACKUP_FAILURE_LABELS[reason] ?? reason;
}

function backupFailureEntries(failures: Partial<Record<string, number>> | undefined): [string, number][] {
  return Object.entries(failures ?? {})
    .map(([reason, count]) => [reason, Number(count) || 0] as [string, number])
    .filter(([, count]) => count > 0);
}

const BACKUP_OPTION_DEFS: { key: BackupOptionKey; label: string; desc: string }[] = [
  { key: 'text', label: '聊天记录', desc: '文字消息、引用、位置、投票与联系人卡片' },
  { key: 'image', label: '图片', desc: '照片、贴纸和已生成的缩略图' },
  { key: 'video', label: '视频', desc: '视频原始文件' },
  { key: 'audio', label: '语音', desc: '语音消息和音频文件' },
  { key: 'file', label: '文件', desc: 'PDF、表格、压缩包等文档' },
];
const ALL_BACKUP_OPTIONS: BackupOptionsState = { text: true, image: true, video: true, audio: true, file: true };

function backupTimeParts(ts: number | null | undefined): { date: string; time: string } {
  if (!ts) return { date: '—', time: '—' };
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return {
    date: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`,
    time: `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`,
  };
}

function formatBackupBytes(bytes: number | undefined): string {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function backupOptionsOf(row: ArchiveRow): BackupOptionsState {
  return { ...ALL_BACKUP_OPTIONS, ...(row.options ?? {}) };
}

function BackupManager({
  accounts, activeAccount, onOpenBackup, onToast, onRefresh, autoCloseMinutes, onAutoCloseChange,
  backupJobs, refreshKey, onJobStarted, onJobsSync,
}: {
  accounts: Account[];
  activeAccount: string;
  onOpenBackup?: (id: string) => void;
  onToast: (kind: 'ok' | 'err', text: string) => void;
  onRefresh: () => Promise<void>;
  autoCloseMinutes: number;
  onAutoCloseChange: (minutes: number) => void;
  backupJobs: BackupJob[];
  refreshKey: number;
  onJobStarted?: (job: BackupJob) => void;
  onJobsSync?: (jobs: BackupJob[]) => void;
}) {
  const [rows, setRows] = useState<ArchiveRow[]>([]);
  const [exportBusy, setExportBusy] = useState(false);
  const [busyId, setBusyId] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [sourceId, setSourceId] = useState('');
  const [options, setOptions] = useState<BackupOptionsState>({ ...ALL_BACKUP_OPTIONS });
  const [creating, setCreating] = useState(false);
  const onJobsSyncRef = useRef(onJobsSync);
  onJobsSyncRef.current = onJobsSync;

  const load = async () => {
    try {
      setRows(await get<ArchiveRow[]>('/archive'));
    } catch (e: any) {
      onToast('err', e.message ?? '读取备份失败');
    }
  };
  useEffect(() => {
    void load();
    let cancelled = false;
    // Pick up jobs that started before this tab was opened (or in another tab).
    void get<{ jobs?: BackupJob[] }>('/backup-jobs')
      .then((res) => {
        if (!cancelled) onJobsSyncRef.current?.(res?.jobs ?? []);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
    // Reload both lists whenever App reports a background job finished.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey]);

  const runningJobs = backupJobs.filter((job) => job.status === 'running');
  const finishedJobs = backupJobs.filter((job) => job.status !== 'running').slice(0, 3);

  function openCreate() {
    const preferred = accounts.find((a) => a.id === activeAccount) ?? accounts.find((a) => a.provider === 'openwa') ?? accounts[0];
    setSourceId(preferred?.id ?? '');
    setOptions({ ...ALL_BACKUP_OPTIONS });
    setCreateOpen(true);
  }

  async function createBackup() {
    if (!sourceId || creating) return;
    if (!BACKUP_OPTION_DEFS.some((opt) => options[opt.key])) {
      onToast('err', '请至少选择一项要备份的内容');
      return;
    }
    setCreating(true);
    try {
      const res = await post<{ ok?: boolean; job?: BackupJob; reused?: boolean }>(
        `/accounts/${encodeURIComponent(sourceId)}/backup`,
        { options },
      );
      const job = res?.job;
      setCreateOpen(false);
      if (!job?.id) {
        onToast('err', '服务器未返回备份任务，请重试');
        await load();
        return;
      }
      // The server copies in a background job: close the sheet at once so the
      // operator can leave this page while the backup keeps running.
      onJobStarted?.(job);
      if (res.reused) onToast('ok', '该账号已有备份任务在后台运行，可在下方查看进度');
      else if (job.status === 'running') onToast('ok', '备份已在后台开始，可离开此页面，完成后会提示');
      else await load();
    } catch (e: any) {
      onToast('err', e.message ?? '创建备份失败');
    } finally {
      setCreating(false);
    }
  }

  function retryJob(job: BackupJob) {
    const source = accounts.find((a) => a.id === job.accountId);
    if (!source) onToast('err', '原账号已不存在，请重新选择要备份的账号');
    setSourceId(source?.id ?? accounts[0]?.id ?? '');
    setOptions({ ...ALL_BACKUP_OPTIONS, ...(job.options ?? {}) });
    setCreateOpen(true);
  }

  async function restore(row: ArchiveRow) {
    const nextName = accounts.some((a) => a.name === (row.sourceName || row.name.replace(/备份$/, '')))
      ? `${row.sourceName || row.name.replace(/备份$/, '')}（恢复）`
      : (row.sourceName || row.name.replace(/备份$/, ''));
    if (!window.confirm(`把备份「${row.name}」恢复为工作区账号「${nextName}」？\n\n恢复不会覆盖或合并到任何现有账号：它只是把这份备份快照本身变回普通账号，保留其中的全部会话和消息；名字与现有账号重名时会自动加「（恢复）」。恢复后以未连接状态出现，重新点「连接」扫码登录即可继续使用；这条备份会从备份列表移出。`)) return;
    setBusyId(row.id);
    try {
      const res = await post<{ ok: boolean; account?: { name?: string } }>(`/accounts/${row.id}/restore`);
      onToast('ok', `已恢复账号「${res?.account?.name ?? nextName}」，请到工作区点「连接」重新扫码登录`);
      await load();
      await onRefresh();
    } catch (e: any) {
      onToast('err', e.message ?? '恢复失败');
    } finally {
      setBusyId('');
    }
  }

  async function purge(row: ArchiveRow) {
    const missingHint = Number(row.counts?.missingMedia) > 0 ? `（其中 ${row.counts?.missingMedia} 个媒体当时无法取得）` : '';
    if (!window.confirm(`删除备份「${row.name}」？\n\n将永久删除该备份的 ${row.conversations} 个会话、${row.messages} 条消息、已保存的图片/视频/语音/文件${missingHint}，无法恢复；原账号不受影响。`)) return;
    setBusyId(row.id);
    try {
      await del(`/archive/${row.id}`);
      onToast('ok', '备份已删除');
      await load();
      await onRefresh();
    } catch (e: any) {
      onToast('err', e.message ?? '删除备份失败');
    } finally {
      setBusyId('');
    }
  }

  async function downloadBackup() {
    setExportBusy(true);
    try {
      const data = await get<any>('/export');
      const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `wa-crm-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      onToast('ok', '完整 JSON 备份已开始下载');
    } catch (e: any) {
      onToast('err', e.message ?? '导出失败');
    } finally {
      setExportBusy(false);
    }
  }

  const enabledCount = BACKUP_OPTION_DEFS.filter((opt) => options[opt.key]).length;

  return (
    <>
      <div className="section-head">
        <h4>账号备份</h4>
        <button className="btn-mini btn-primary" disabled={accounts.length === 0} onClick={openCreate}>
          <IconPlus size={14} /> 手动备份
        </button>
      </div>
      <div className="settings-card backup-intro-card">
        <p className="field-hint">
          手动备份会把所选账号的聊天记录和媒体复制一份保存在服务器本地；创建前会先从网关自动补拉尚未缓存的媒体，
          并提前生成图片缩略图，备份在服务器后台执行，可以离开页面。
          备份会以「账号名备份」出现在工作区账号栏的最右侧，点开即可只读查看全部对话、图片、视频、语音和文件；
          长按备份按钮 3 秒（手机长按 3 秒）可确认关闭并从账号栏隐藏，需要时在本页点「打开备份」重新打开；
          也可以恢复为账号或随时删除。删除账号时也会自动留下一份归档备份。
        </p>
        {accounts.length === 0 && <p className="field-hint">还没有可备份的 WhatsApp 账号，请先在「账号」页添加并扫码登录。</p>}
      </div>

      {runningJobs.length > 0 && (
        <div className="settings-card backup-job-card" aria-live="polite">
          <div className="card-head">
            <div className="card-title">
              <strong>后台备份中</strong>
              <span className="badge-soft">{runningJobs.length} 个任务</span>
            </div>
          </div>
          {runningJobs.map((job) => {
            const percent = Math.max(0, Math.min(100, Math.round(Number(job.progress?.percent) || 0)));
            const pulled = Number(job.progress?.pulled) || 0;
            const failedCount = Number(job.progress?.failed) || 0;
            const generatedNow = Number(job.progress?.previewsGenerated) || 0;
            const reusedNow = Number(job.progress?.previewsReused) || 0;
            return (
              <div key={job.id} className="backup-job">
                <div className="backup-job-head">
                  <strong className="backup-job-name">{job.sourceName || job.accountId} 的备份</strong>
                  <span className="badge-soft">{percent}%</span>
                </div>
                <div
                  className="backup-job-bar"
                  role="progressbar"
                  aria-label="备份进度"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={percent}
                >
                  <span style={{ width: `${percent}%` }} />
                </div>
                <p className="field-hint">{job.progress?.label || '正在后台备份…'}</p>
                <div className="backup-job-stats">
                  <span className="badge-soft">已补拉 {pulled}</span>
                  <span className="badge-soft">未能取得 {failedCount}</span>
                  {(generatedNow > 0 || reusedNow > 0) && (
                    <span className="badge-soft">
                      缩略图 新生成 {generatedNow}{reusedNow > 0 ? ` / 复用 ${reusedNow}` : ''}
                    </span>
                  )}
                </div>
              </div>
            );
          })}
          <p className="field-hint">备份在服务器后台继续执行，离开这个页面或切换页签也不会中断；完成后底部会提示并把备份加入列表。</p>
        </div>
      )}

      {finishedJobs.length > 0 && (
        <div className="settings-card backup-job-card backup-job-recent">
          <div className="card-head">
            <div className="card-title"><strong>最近备份任务</strong></div>
          </div>
          {finishedJobs.map((job) => {
            const jobCounts = job.counts ?? job.backup?.counts ?? null;
            const pulled = Number(jobCounts?.backfilledMedia ?? job.progress?.pulled) || 0;
            const missing = Number(jobCounts?.missingMedia ?? job.progress?.failed) || 0;
            const generated = Number(jobCounts?.previewsGenerated ?? job.previews?.generated) || 0;
            const reasons = backupFailureEntries(job.failures);
            const jobName = job.backup?.name || `${job.sourceName || '账号'}备份`;
            return (
              <div key={job.id} className={`backup-job-result ${job.status === 'failed' ? 'err' : 'ok'}`}>
                <div className="backup-job-head">
                  <strong className="backup-job-name">{job.sourceName || job.accountId} 的备份</strong>
                  <span className={`badge-soft ${job.status === 'failed' ? 'err' : 'ok'}`}>
                    {job.status === 'done' ? '已完成' : '失败'}
                  </span>
                </div>
                {job.status === 'done' ? (
                  <p className="field-hint">
                    已创建「{jobName}」：{Number(jobCounts?.messages ?? job.backup?.messages) || 0} 条消息，
                    {Number(jobCounts?.mediaFiles) || 0} 个媒体文件
                    {pulled > 0 ? `，已补拉 ${pulled} 个未缓存媒体` : ''}
                    {missing > 0 ? `，${missing} 个媒体无法获取` : ''}
                    {generated > 0 ? `，预生成 ${generated} 个缩略图` : ''}。
                  </p>
                ) : (
                  <p className="field-hint">备份失败：{job.error || '未知错误'}</p>
                )}
                {job.status === 'done' && reasons.length > 0 && (
                  <p className="field-hint">
                    媒体无法获取的原因：{reasons.map(([reason, count]) => `${failureReasonLabel(reason)} ${count} 个`).join('、')}。
                  </p>
                )}
                {job.status === 'failed' && (
                  <div className="backup-job-actions">
                    <button className="btn-mini" onClick={() => retryJob(job)}>重试备份</button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div className="settings-card">
        <div className="kv">
          <span>打开备份后自动关闭</span>
          <input
            type="number"
            min={0}
            max={120}
            className="input input-inline"
            aria-label="备份自动关闭分钟数"
            value={autoCloseMinutes}
            onChange={(e) => onAutoCloseChange(Number(e.target.value) || 0)}
          />
          <span className="muted">分钟</span>
        </div>
        <p className="field-hint">
          打开备份账号后，超过这个分钟数会自动关闭备份并从工作区账号栏隐藏，切回普通账号（即使一直停留在备份页面也会关闭），
          避免备份数据一直显示在前台。备份本身不会被删除，需要时可在本页点「打开备份」重新打开。填 0 表示不自动关闭；
          也可以在工作区长按备份按钮 3 秒（手机长按）手动关闭。
        </p>
      </div>

      {rows.length === 0 && runningJobs.length === 0 && (
        <div className="settings-card">
          <p className="field-hint">还没有备份。点右上角「手动备份」选择账号和要备份的内容即可创建第一份本地备份。</p>
        </div>
      )}

      <div className="backup-list">
        {rows.map((row) => {
          const when = backupTimeParts(row.backupAt ?? row.archivedAt);
          const opts = backupOptionsOf(row);
          const counts = row.counts ?? {};
          const isManual = row.kind !== 'auto';
          const rowBusy = busyId === row.id;
          const failureReasons = backupFailureEntries(row.failures);
          return (
            <div key={row.id} className="settings-card backup-card">
              <div className="card-head">
                <div className="card-title backup-title">
                  <strong>{row.name}</strong>
                  <span className={`badge-soft ${isManual ? 'ok' : ''}`}>{isManual ? '手动备份' : '删除账号时自动备份'}</span>
                </div>
                <div className="card-actions backup-actions">
                  <button className="btn-mini btn-primary" disabled={!onOpenBackup} onClick={() => onOpenBackup?.(row.id)}>
                    打开备份
                  </button>
                  <button className="btn-mini" disabled={rowBusy} onClick={() => void restore(row)}>
                    恢复为账号
                  </button>
                  <button className="btn-mini danger" disabled={rowBusy} onClick={() => void purge(row)}>
                    删除备份
                  </button>
                </div>
              </div>
              <div className="backup-meta">
                <span>来源账号：<strong>{row.sourceName || row.name}</strong></span>
                <span>备份日期：<strong>{when.date}</strong></span>
                <span>备份时间：<strong>{when.time}</strong></span>
              </div>
              <div className="backup-counts">
                <span className="badge-soft">{row.conversations} 个会话</span>
                <span className="badge-soft">{row.messages} 条消息</span>
                {isManual && (
                  <span className="badge-soft">
                    {Number(counts.mediaFiles) || 0} 个媒体文件 · {formatBackupBytes(counts.mediaBytes)}
                  </span>
                )}
              </div>
              <div className="backup-options" aria-label="本次备份内容">
                {BACKUP_OPTION_DEFS.map((opt) => (
                  <span key={opt.key} className={`backup-opt ${opts[opt.key] ? 'on' : 'off'}`}>
                    {opts[opt.key] ? '✓ ' : '— '}{opt.label}
                  </span>
                ))}
              </div>
              {Number(counts.missingMedia) > 0 && (
                <p className="field-hint backup-warning">
                  有 {counts.missingMedia} 个媒体在创建这份备份时无法取得，未包含在这份备份中。
                  备份前已自动向网关尝试补拉未缓存的媒体{Number(counts.backfilledMedia) > 0 ? `（本次补拉到 ${counts.backfilledMedia} 个）` : ''}；
                  仍未能获取的常见原因是源账号已断开、OpenWA 未开启 CHAT_MEDIA_ARCHIVE_ENABLED=true、
                  媒体已超过网关的恢复期限，或媒体已被删除。原账号的消息仍然存在，
                  可在原账号里重新打开这些消息、等媒体下载后再做一次备份。
                  {failureReasons.length > 0 && (
                    <>
                      {' '}本次失败原因分布：{failureReasons.map(([reason, count]) => `${failureReasonLabel(reason)} ${count} 个`).join('、')}。
                    </>
                  )}
                </p>
              )}
            </div>
          );
        })}
      </div>

      <div className="settings-card">
        <div className="card-head">
          <div className="card-title"><strong>导出完整数据（JSON）</strong></div>
          <div className="card-actions">
            <button className="btn-mini" disabled={exportBusy} onClick={() => void downloadBackup()}>
              {exportBusy ? '导出中…' : '下载 JSON'}
            </button>
          </div>
        </div>
        <p className="field-hint">
          导出账号、联系人、会话、消息、话术、AI 配置与设置（文件里含访问密钥，请勿外传）。此文件不含图片/视频等媒体字节，仅作为高级整库存档。
        </p>
      </div>

      <Sheet open={createOpen} title="新建手动备份" onClose={() => { if (!creating) setCreateOpen(false); }}>
        <div className="form backup-create-form">
          <Field label="要备份的账号">
            <select className="input" value={sourceId} onChange={(e) => setSourceId(e.target.value)} aria-label="要备份的账号">
              {accounts.length === 0 && <option value="">没有可用账号</option>}
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>{a.name}</option>
              ))}
            </select>
          </Field>
          <div className="backup-options-head">
            <div>
              <strong>本次要备份的内容</strong>
              <p className="field-hint">默认全部开启；关闭的内容不会写入本次备份。</p>
            </div>
            <button
              type="button"
              className="btn-mini"
              onClick={() => setOptions(enabledCount === BACKUP_OPTION_DEFS.length ? { text: false, image: false, video: false, audio: false, file: false } : { ...ALL_BACKUP_OPTIONS })}
            >
              {enabledCount === BACKUP_OPTION_DEFS.length ? '全部关闭' : '全部开启'}
            </button>
          </div>
          <div className="backup-option-list">
            {BACKUP_OPTION_DEFS.map((opt) => (
              <div key={opt.key} className="backup-option-row">
                <span className="backup-option-text">
                  <strong>{opt.label}</strong>
                  <small>{opt.desc}</small>
                </span>
                <Switch
                  checked={options[opt.key]}
                  onChange={(next) => setOptions((prev) => ({ ...prev, [opt.key]: next }))}
                  ariaLabel={`备份${opt.label}`}
                />
              </div>
            ))}
          </div>
          <p className="field-hint">
            备份保存在服务器本地，不会上传到第三方。创建后在「设置 → 备份」点「打开备份」，或直接点工作区账号栏最右侧的「账号名备份」进入只读查看。
          </p>
          <button
            type="button"
            className="btn btn-primary btn-block"
            disabled={creating || !sourceId || enabledCount === 0}
            onClick={() => void createBackup()}
          >
            {creating ? '正在备份…' : `开始备份（已选 ${enabledCount} 项）`}
          </button>
        </div>
      </Sheet>
    </>
  );
}

interface StaffForm { id: string; label: string; loginKey: string; accountId: string }

function StaffManager({ accounts, onToast }: { accounts: Account[]; onToast: (kind: 'ok' | 'err', text: string) => void }) {
  const [rows, setRows] = useState<StaffRow[]>([]);
  const [form, setForm] = useState<StaffForm | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = async () => {
    try {
      setRows(await get<StaffRow[]>('/staff'));
    } catch (e: any) {
      onToast('err', e.message ?? '读取员工列表失败');
    }
  };
  useEffect(() => { void load(); }, []);

  function openNew() {
    setError('');
    setForm({ id: '', label: '', loginKey: '', accountId: accounts[0]?.id ?? '' });
  }
  function openEdit(row: StaffRow) {
    setError('');
    setForm({ id: row.id, label: row.label, loginKey: row.loginKey, accountId: row.accountId ?? '' });
  }

  async function save() {
    if (!form) return;
    setBusy(true);
    setError('');
    try {
      if (form.id) {
        await patch(`/staff/${form.id}`, { label: form.label, loginKey: form.loginKey, accountId: form.accountId });
        onToast('ok', '员工已更新；改动后请把新密钥告知员工');
      } else {
        await post('/staff', { label: form.label, loginKey: form.loginKey, accountId: form.accountId });
        onToast('ok', `员工已创建，把登录密钥「${form.loginKey}」发给员工即可`);
      }
      setForm(null);
      await load();
    } catch (e: any) {
      setError(e.message ?? '保存失败');
    } finally {
      setBusy(false);
    }
  }

  async function remove(row: StaffRow) {
    if (!window.confirm(`删除员工「${row.label}」？其登录密钥会立即失效，绑定的 WhatsApp 账号与会话保留。`)) return;
    try {
      await del(`/staff/${row.id}`);
      onToast('ok', '员工已删除');
      await load();
    } catch (e: any) {
      onToast('err', e.message ?? '删除失败');
    }
  }

  return (
    <>
      <div className="section-head">
        <h4>员工账号</h4>
        <button className="icon-btn" onClick={openNew} title="新增员工"><IconPlus /></button>
      </div>
      <p className="field-hint">
        员工用登录密钥在同一个登录页进入，只能看到自己绑定的 WhatsApp 账号的会话、联系人、动态和群发；
        AI 翻译/语音接口、账号管理、服务器与访问密钥设置只对管理员可见。员工可以在自己的账号上扫码绑定 WhatsApp。
      </p>
      {rows.length === 0 && <p className="muted">还没有员工账号</p>}
      {rows.map((row) => (
        <div key={row.id} className="settings-card">
          <div className="card-head">
            <div className="card-title">
              <strong>{row.label}</strong>
              <span className="badge-soft">密钥 {row.loginKey}</span>
            </div>
            <div className="card-actions">
              <button className="icon-btn" title="编辑" onClick={() => openEdit(row)}><IconEdit size={16} /></button>
              <button className="icon-btn" title="删除员工" onClick={() => void remove(row)}><IconTrash size={16} /></button>
            </div>
          </div>
          <div className="kv"><span>绑定账号</span><code>{row.accountName}</code></div>
          <div className="kv"><span>登录密钥</span><code>{row.loginKey}</code></div>
        </div>
      ))}
      {form && (
        <Sheet open title={form.id ? '编辑员工' : '新增员工'} onClose={() => { if (!busy) setForm(null); }}>
          <div className="form">
            <Field label="员工名称（显示用）">
              <input className="input" value={form.label} onChange={(e) => setForm({ ...form, label: e.target.value })} placeholder="例如：小王" />
            </Field>
            <Field label="登录密钥" hint="4–64 位字母、数字、下划线或短横线，例如 A789456；不区分大小写。">
              <input className="input" value={form.loginKey} onChange={(e) => setForm({ ...form, loginKey: e.target.value })} placeholder="A789456" />
            </Field>
            <Field label="绑定的 WhatsApp 账号" hint="可以先不绑定：员工登录后在自己的「我的账号」里创建并绑定 WhatsApp。">
              <select className="input" value={form.accountId} onChange={(e) => setForm({ ...form, accountId: e.target.value })}>
                <option value="">暂不绑定（员工自己绑定）</option>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>{a.name}（{a.provider}）</option>
                ))}
              </select>
            </Field>
            {error && <p className="form-error">{error}</p>}
            <button className="btn btn-primary btn-block" disabled={busy} onClick={() => void save()}>{busy ? '保存中…' : '保存'}</button>
            <button className="btn btn-ghost btn-block" disabled={busy} onClick={() => setForm(null)}>取消</button>
          </div>
        </Sheet>
      )}
    </>
  );
}

export function Settings({ accounts, aiConfigs, settings: serverSettings, templates, role, activeAccount, onAccountChange, onOpenBackup, backupAutoClose = 1, onBackupAutoCloseChange, backupJobs = [], backupRefreshKey = 0, onBackupJobStarted, onBackupJobsSync, onStaffBound, onClose, onRefresh, onLogout, onLogoutAll, onToast, registerBack }: Props) {
  const isStaff = role === 'staff';
  const [tab, setTab] = useState<'ai' | 'accounts' | 'templates' | 'sync' | 'prefs' | 'staff' | 'backup'>(isStaff ? 'accounts' : 'ai');
  // Optimistic preference overrides: a switch flips on the tap frame, then the
  // PUT runs in the background. A slow GET /settings must never make the UI
  // look frozen for a second after every click.
  const [prefOverrides, setPrefOverrides] = useState<Partial<SettingsInfo>>({});
  const settings = useMemo<SettingsInfo>(() => ({ ...serverSettings, ...prefOverrides }), [serverSettings, prefOverrides]);
  useEffect(() => {
    setPrefOverrides((prev) => {
      const keys = Object.keys(prev) as (keyof SettingsInfo)[];
      const next: Partial<SettingsInfo> = { ...prev };
      let changed = false;
      for (const key of keys) {
        if (Object.is(serverSettings[key], prev[key])) {
          delete next[key];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [serverSettings]);

  // AI configs
  const [aiEditing, setAiEditing] = useState<AiConfig | 'new' | null>(null);
  const [aiForm, setAiForm] = useState<AiForm>(emptyAi);
  const [modelsView, setModelsView] = useState<{ cfg: AiConfig; models: string[] } | null>(null);
  const [modelQuery, setModelQuery] = useState('');
  const [loadingModels, setLoadingModels] = useState(false);
  const [formModelQuery, setFormModelQuery] = useState('');
  const [versionInfo, setVersionInfo] = useState<{ version: string; versionCode?: number; apkUrl: string; apkHosted?: boolean; apkSize?: number; apkSha256?: string } | null>(null);
  const [versionBusy, setVersionBusy] = useState(false);
  const [syncItems, setSyncItems] = useState<Conversation[]>([]);
  const [syncBusy, setSyncBusy] = useState<string | null>(null);
  const [globalSync, setGlobalSync] = useState<any>(null);
  const [asrForm, setAsrForm] = useState({ configId: '', model: 'whisper-1' });
  const [asrModels, setAsrModels] = useState<string[]>([]);
  const [asrModelsLoading, setAsrModelsLoading] = useState(false);
  const [asrModelsOpen, setAsrModelsOpen] = useState(false);
  const [asrModelQuery, setAsrModelQuery] = useState('');
  const [asrModelsError, setAsrModelsError] = useState('');
  const [asrSaving, setAsrSaving] = useState(false);
  const asrRequestRef = useRef(0);
  const asrConfigRef = useRef(asrForm.configId);
  asrConfigRef.current = asrForm.configId;
  const [draftLangs, setDraftLangs] = useState<string[]>(settings.draftLangs ?? DEFAULT_DRAFT_LANGS);
  const [addLang, setAddLang] = useState('');
  const [notifyPermission, setNotifyPermission] = useState<string>('');
  const [accessKeyForm, setAccessKeyForm] = useState('');
  const [serverAddressForm, setServerAddressForm] = useState(settings.serverAddress ?? '');
  const [revealedSecrets, setRevealedSecrets] = useState<{ accessKey: string; gatewayApiKey: string } | null>(null);
  const serverAddress = settings.serverAddress || settings.publicBaseUrl || getApiBase() || window.location.origin;

  async function revealSecrets(): Promise<{ accessKey: string; gatewayApiKey: string } | null> {
    if (revealedSecrets) return revealedSecrets;
    try {
      const data = await get<{ accessKey: string; gatewayApiKey: string }>('/settings/secrets');
      setRevealedSecrets({ accessKey: data.accessKey ?? '', gatewayApiKey: data.gatewayApiKey ?? '' });
      return { accessKey: data.accessKey ?? '', gatewayApiKey: data.gatewayApiKey ?? '' };
    } catch (e: any) {
      onToast('err', e.message ?? '读取密钥失败');
      return null;
    }
  }

  useEffect(() => {
    setGatewayBaseUrlForm(settings.gatewayBaseUrl ?? '');
  }, [settings.gatewayBaseUrl]);

  async function saveGatewayDefaults() {
    setGatewaySaving(true);
    try {
      const payload: Record<string, string> = { gatewayBaseUrl: gatewayBaseUrlForm.trim() };
      // The key is never sent back by /settings; only send it when the operator
      // typed/read a new one, otherwise saving the URL would clear the key.
      if (gatewayApiKeyDirty || gatewayApiKeyForm.trim()) payload.gatewayApiKey = gatewayApiKeyForm.trim();
      await put('/settings', payload);
      setGatewayApiKeyDirty(false);
      setGatewayApiKeyForm('');
      setRevealedSecrets((prev) => (prev ? { ...prev, gatewayApiKey: '' } : prev));
      await onRefresh();
      onToast('ok', '网关默认配置已保存，之后新增的 WhatsApp 账号都会自动使用它');
    } catch (e: any) {
      onToast('err', e.message ?? '保存失败');
    } finally {
      setGatewaySaving(false);
    }
  }

  async function bindMyWhatsapp() {
    if (!staffBindName.trim()) return onToast('err', '请填写备注名称');
    setStaffBindBusy(true);
    try {
      const row = await post<{ id: string }>('/accounts', { name: staffBindName.trim(), provider: 'openwa' });
      localStorage.setItem('wa_staff_account', row.id);
      localStorage.setItem('wa_active_account', row.id);
      onStaffBound?.(row.id);
      setStaffBindName('');
      await onRefresh();
      onToast('ok', '已绑定，点「连接」扫码登录你的 WhatsApp');
    } catch (e: any) {
      onToast('err', e.message ?? '绑定失败');
    } finally {
      setStaffBindBusy(false);
    }
  }

  // accounts
  const [accEditing, setAccEditing] = useState(false);
  const [remarkEditing, setRemarkEditing] = useState<Account | null>(null);
  const [remark, setRemark] = useState('');
  const [remarkBusy, setRemarkBusy] = useState(false);
  const [remarkError, setRemarkError] = useState('');
  const [accForm, setAccForm] = useState({ name: '', provider: 'openwa', baseUrl: '', apiKey: '', phoneNumberId: '', accessToken: '', apiVersion: 'v21.0' });
  // 网关默认配置（管理员）：以后新增的 OpenWA 账号自动继承，无需重复填写。
  const [gatewayBaseUrlForm, setGatewayBaseUrlForm] = useState(settings.gatewayBaseUrl ?? '');
  const [gatewayApiKeyForm, setGatewayApiKeyForm] = useState('');
  const [gatewayApiKeyDirty, setGatewayApiKeyDirty] = useState(false);
  const [gatewaySaving, setGatewaySaving] = useState(false);
  // 员工自助绑定：未绑定员工在这里创建并绑定自己的 WhatsApp 账号。
  const [staffBindName, setStaffBindName] = useState('');
  const [staffBindBusy, setStaffBindBusy] = useState(false);
  const [qr, setQr] = useState<{ account: Account; qrCode?: string; status: string } | null>(null);
  /** Diagnostics sheet: database status vs the live gateway + gateway maintenance. */
  const [diag, setDiag] = useState<{
    accountId: string;
    name: string;
    lines: [string, string][];
    gatewaySessions: any[];
    gatewaySessionsError: string;
    webhooks: any[];
    webhooksError: string;
    mediaConversion: { available: boolean } | null;
    mediaConversionError: string;
    gatewayHealth: any | null;
    gatewayHealthError: string;
    gatewayStats: any | null;
    gatewayStatsError: string;
    sessionConfig: any | null;
    sessionConfigError: string;
  } | null>(null);
  const [diagConfig, setDiagConfig] = useState<{ autoRejectCalls: boolean; linkPreview: boolean; maxReconnectAttempts: string }>(
    { autoRejectCalls: false, linkPreview: true, maxReconnectAttempts: '5' },
  );
  const [diagBusy, setDiagBusy] = useState(false);
  const [diagAction, setDiagAction] = useState('');
  const [diagFailures, setDiagFailures] = useState<{ loaded: boolean; loading: boolean; error: string; rows: any[]; redrive: any }>(
    { loaded: false, loading: false, error: '', rows: [], redrive: null },
  );

  async function diagnose(acc: Account) {
    if (diagBusy) return;
    setDiagBusy(true);
    try {
      const d = await get<any>(`/accounts/${acc.id}/diagnostics`);
      const gw = d.gateway;
      const hooks: any[] = Array.isArray(d.webhooks) ? d.webhooks : [];
      const sessions: any[] = Array.isArray(d.gatewaySessions) ? d.gatewaySessions : [];
      const lines: [string, string][] = [
        ['数据库状态', `${statusLabel(d.account.status)}（${d.account.status}）`],
        ['网关实时状态', gw ? (gw.reachable ? String(gw.liveStatus ?? '（会话存在，无状态字段）') : `不可达：${gw.error || gw.httpStatus}`) : '尚未创建会话'],
        ['网关手机号', gw?.phone ? String(gw.phone) : '未绑定（或网关未返回）'],
        ['引擎已加载', gw?.engineLoaded === null || gw?.engineLoaded === undefined ? '—' : (gw.engineLoaded ? '是' : '否')],
        ['最近活跃', gw?.lastActive ? new Date(gw.lastActive).toLocaleString() : '—'],
        ['网关错误', gw?.lastError ? String(gw.lastError) : '无'],
        ['WhatsApp 限制', gw?.restriction ? `${gw.restriction.kind ?? ''} ${gw.restriction.code ?? ''}`.trim() : '无'],
        ['会话 ID', d.account.sessionId || '未创建'],
        ['网关地址', d.account.baseUrl || '未填写'],
        ['API Key', d.account.apiKeyPresent ? '已配置' : '缺失'],
        ['绑定的员工', d.staff?.length ? d.staff.map((s: any) => s.label).join('、') : '无（管理员账号）'],
        ['Webhook', hooks.length ? `${hooks.length} 个` : (d.webhooksError || '未注册')],
        ['消息事件', hooks.some((h) => h.messages) ? '已订阅' : '未订阅'],
        ['状态事件', hooks.some((h) => h.status) ? '已订阅' : '未订阅'],
        ['状态观测时间', d.statusObservedAt ? new Date(d.statusObservedAt).toLocaleString() : '—'],
        ['网关会话', sessions.length
          ? `${sessions.length} 个（${sessions.filter((x) => !x.current).length} 个非当前）`
          : (d.gatewaySessionsError || '—')],
        ['网关转码', d.mediaConversion
          ? (d.mediaConversion.available ? '可用' : '未开启或 ffmpeg 不可用')
          : (d.mediaConversionError || '未知')],
        ['网关健康', d.gatewayHealth
          ? `运行 ${Math.floor(Number(d.gatewayHealth.uptime ?? 0) / 3600)} 小时${d.gatewayHealth.memory ? ` · 内存 ${Math.round(Number(d.gatewayHealth.memory.heapUsed ?? 0) / 1048576)}MB` : ''}`
          : (d.gatewayHealthError || '未知')],
        ['网关统计', d.gatewayStats
          ? `${d.gatewayStats.sessions ?? d.gatewayStats.total ?? '?'} 个会话 · ${d.gatewayStats.messages ?? d.gatewayStats.totalMessages ?? '?'} 条消息`
          : (d.gatewayStatsError || '未知')],
      ];
      setDiag({
        accountId: acc.id,
        name: d.account.name,
        lines,
        gatewaySessions: sessions,
        gatewaySessionsError: d.gatewaySessionsError ?? '',
        webhooks: hooks,
        webhooksError: d.webhooksError ?? '',
        mediaConversion: d.mediaConversion ?? null,
        mediaConversionError: d.mediaConversionError ?? '',
        gatewayHealth: d.gatewayHealth ?? null,
        gatewayHealthError: d.gatewayHealthError ?? '',
        gatewayStats: d.gatewayStats ?? null,
        gatewayStatsError: d.gatewayStatsError ?? '',
        sessionConfig: d.sessionConfig ?? null,
        sessionConfigError: d.sessionConfigError ?? '',
      });
      if (d.sessionConfig) {
        setDiagConfig({
          autoRejectCalls: Boolean(d.sessionConfig.autoRejectCalls),
          linkPreview: d.sessionConfig.linkPreview !== false,
          maxReconnectAttempts: String(d.sessionConfig.maxReconnectAttempts ?? ''),
        });
      }
      setDiagFailures({ loaded: false, loading: false, error: '', rows: [], redrive: null });
    } catch (e: any) {
      onToast('err', e.message ?? '诊断失败');
    } finally {
      setDiagBusy(false);
    }
  }
  /** Re-reads diagnostics for the account the sheet is showing. */
  async function refreshDiag() {
    const acc = diag ? accounts.find((a) => a.id === diag.accountId) : null;
    if (acc) await diagnose(acc);
  }

  /** Saves the three session knobs exposed by the gateway config endpoint. */
  async function diagSaveConfig() {
    if (!diag || diagAction) return;
    setDiagAction('config');
    try {
      const attempts = diagConfig.maxReconnectAttempts.trim();
      if (attempts && (!/^\d+$/.test(attempts) || Number(attempts) > 100)) throw new Error('重连次数必须是 0–100 的整数');
      await patch(`/accounts/${diag.accountId}/session-config`, {
        autoRejectCalls: diagConfig.autoRejectCalls,
        linkPreview: diagConfig.linkPreview,
        ...(attempts ? { maxReconnectAttempts: Number(attempts) } : {}),
      });
      onToast('ok', '网关会话配置已保存');
      await refreshDiag();
    } catch (e: any) {
      onToast('err', e.message ?? '保存失败');
    } finally {
      setDiagAction('');
    }
  }

  async function diagRemoveSession(session: any) {
    if (!diag || diagAction) return;
    if (!window.confirm(`删除网关会话「${session.name || session.id}」？\n\n只会删除网关上这个旧会话及其数据；当前账号正在使用的会话不能删除。`)) return;
    setDiagAction(`session:${session.id}`);
    try {
      await del(`/accounts/${diag.accountId}/gateway-sessions/${encodeURIComponent(session.id)}`);
      onToast('ok', '已删除网关会话');
      await refreshDiag();
    } catch (e: any) {
      onToast('err', e.message ?? '删除失败');
    } finally {
      setDiagAction('');
    }
  }

  async function diagStopSession() {
    if (!diag || diagAction) return;
    if (!window.confirm('暂停这条会话？\n\n会断开 WhatsApp 连接，但保留配对：之后点「连接」即可恢复，不需要重新扫码。')) return;
    setDiagAction('stop');
    try {
      await post(`/accounts/${diag.accountId}/stop`);
      onToast('ok', '会话已暂停，配对保留；点「连接」可恢复');
      await onRefresh();
      await refreshDiag();
    } catch (e: any) {
      onToast('err', e.message ?? '暂停失败');
    } finally {
      setDiagAction('');
    }
  }

  async function diagTestWebhook(hook: any) {
    if (!diag || diagAction) return;
    setDiagAction(`test:${hook.id}`);
    try {
      const r = await post<{ success: boolean; statusCode?: number }>(
        `/accounts/${diag.accountId}/webhooks/${encodeURIComponent(hook.id)}/test`,
      );
      onToast(
        r.success ? 'ok' : 'err',
        r.success ? `测试事件已送达（HTTP ${r.statusCode ?? 200}）` : `测试失败（HTTP ${r.statusCode ?? '无响应'}）`,
      );
    } catch (e: any) {
      onToast('err', e.message ?? '测试失败');
    } finally {
      setDiagAction('');
    }
  }

  async function diagDeleteWebhook(hook: any) {
    if (!diag || diagAction) return;
    if (
      !window.confirm(
        `删除 Webhook「${hook.url}」？\n\n如果这是本客服台注册的地址，删除后将收不到新消息，除非重新点「连接」重新注册。`,
      )
    ) return;
    setDiagAction(`hook:${hook.id}`);
    try {
      await del(`/accounts/${diag.accountId}/webhooks/${encodeURIComponent(hook.id)}`);
      onToast('ok', '已删除 Webhook');
      await refreshDiag();
    } catch (e: any) {
      onToast('err', e.message ?? '删除失败');
    } finally {
      setDiagAction('');
    }
  }

  async function diagLoadFailures() {
    if (!diag) return;
    setDiagFailures((prev) => ({ ...prev, loading: true, error: '' }));
    try {
      const rows = await get<any[]>(`/accounts/${diag.accountId}/webhook-failures`);
      setDiagFailures({ loaded: true, loading: false, error: '', rows: Array.isArray(rows) ? rows : [], redrive: null });
    } catch (e: any) {
      setDiagFailures({ loaded: true, loading: false, error: e.message ?? '读取失败', rows: [], redrive: null });
    }
  }

  async function diagRedrive() {
    if (!diag || diagAction) return;
    setDiagAction('redrive');
    try {
      const r = await post<any>(`/accounts/${diag.accountId}/webhook-failures/redrive`);
      const rows = await get<any[]>(`/accounts/${diag.accountId}/webhook-failures`).catch(() => null);
      setDiagFailures((prev) => ({ ...prev, redrive: r, rows: rows ?? prev.rows }));
      onToast('ok', `重投：成功 ${r?.delivered ?? 0}，失败 ${r?.failed ?? 0}，剩余 ${r?.remaining ?? 0}`);
    } catch (e: any) {
      onToast('err', e.message ?? '重投失败');
    } finally {
      setDiagAction('');
    }
  }

  const [pairPhone, setPairPhone] = useState('');
  const [pairCode, setPairCode] = useState<string | null>(null);
  const [pairBusy, setPairBusy] = useState(false);
  const [formModels, setFormModels] = useState<string[]>([]);
  const [formModelsLoading, setFormModelsLoading] = useState(false);
  const [webhookUrls, setWebhookUrls] = useState<Record<string, string>>({});

  // 同步页只操作当前选中的 OpenWA 账号；另一个账号正在同步时只提示，不混用进度。
  const openwaAccounts = accounts.filter((a) => a.provider === 'openwa');
  const syncAccountId = openwaAccounts.find((a) => a.id === activeAccount)?.id ?? '';
  const syncAccountName = openwaAccounts.find((a) => a.id === syncAccountId)?.name ?? '';
  const syncJobHere = Boolean(globalSync?.running && globalSync?.accountId === syncAccountId);
  const syncJobElsewhere = Boolean(
    globalSync?.running && globalSync?.accountId && globalSync.accountId !== syncAccountId,
  );
  const syncElsewhereName = openwaAccounts.find((a) => a.id === globalSync?.accountId)?.name ?? '其他账号';

  useEffect(() => registerBack?.(() => {
    if (remarkEditing) {
      if (!remarkBusy) setRemarkEditing(null);
      return true;
    }
    if (asrModelsOpen) { setAsrModelsOpen(false); return true; }
    return false;
  }), [registerBack, remarkEditing, remarkBusy, asrModelsOpen]);

  useEffect(() => {
    for (const a of accounts) {
      if (a.provider === 'openwa' && !webhookUrls[a.id]) {
        get<{ url: string }>(`/accounts/${a.id}/webhook-url`)
          .then((r) => setWebhookUrls((prev) => ({ ...prev, [a.id]: r.url })))
          .catch(() => {});
      }
    }
  }, [accounts]);

  async function fetchVersion(): Promise<{ version: string; versionCode?: number; apkUrl: string; apkHosted?: boolean; apkSize?: number; apkSha256?: string } | null> {
    try {
      const info = await get<{ version: string; versionCode?: number; apkUrl: string; apkHosted?: boolean; apkSize?: number; apkSha256?: string }>('/version');
      setVersionInfo(info);
      return info;
    } catch {
      return null;
    }
  }

  async function loadVersion() {
    await fetchVersion();
  }

  useEffect(() => {
    void loadVersion();
  }, []);

  /** Downloads + opens the installer only after a newer semantic version was confirmed. */
  async function downloadVersion(info: { version: string; apkUrl: string }) {
    const url = info.apkUrl;
    if (!url) {
      onToast('err', '服务器上还没有可用的手机安装包，请先确认已上传 APK');
      return;
    }
    const base = getApiBase() || window.location.origin;
    const absolute = /^https?:\/\//i.test(url) ? url : `${base.replace(/\/+$/, '')}${url.startsWith('/') ? '' : '/'}${url}`;
    try {
      const { Capacitor } = await import('@capacitor/core');
      if (Capacitor.isNativePlatform()) {
        const plugin = (Capacitor as any).Plugins?.AppUpdate;
        if (plugin?.downloadAndInstall) {
          try {
            await plugin.downloadAndInstall({ url: absolute });
            onToast('ok', '已开始下载新版本，完成后会自动弹出安装');
            return;
          } catch (e: any) {
            const msg = String(e?.message ?? e ?? '');
            if (/NEED_INSTALL|未知应用|安装未知/i.test(msg)) {
              onToast('err', '请在系统设置中允许「安装未知应用」，返回后再点一次更新');
              return;
            }
            onToast('err', msg || '启动下载失败');
            return;
          }
        }
      }
      // Desktop/mobile browser: open the APK URL (served by this server when hosted).
      window.open(absolute, '_blank', 'noopener,noreferrer');
    } catch {
      window.open(absolute, '_blank', 'noopener,noreferrer');
    }
  }

  /**
   * Update button: check the server version first. Already latest (or newer
   * than the server) → only a toast, never a re-download. A strictly newer
   * server version starts the download immediately.
   */
  async function checkAndUpdate() {
    if (versionBusy) return;
    setVersionBusy(true);
    try {
      const info = (await fetchVersion()) ?? versionInfo;
      if (!info) {
        onToast('err', '检查更新失败，请检查网络后重试');
        return;
      }
      if (!versionNewer(info.version, APP_VERSION)) {
        if (versionNewer(APP_VERSION, info.version)) {
          onToast('ok', `当前 App v${APP_VERSION} 已比服务器版本 v${info.version} 新，无需更新`);
        } else {
          onToast('ok', `已是最新版本 v${APP_VERSION}，无需重新下载`);
        }
        return;
      }
      onToast('ok', `检测到新版本 v${info.version}，开始下载更新…`);
      await downloadVersion(info);
    } finally {
      setVersionBusy(false);
    }
  }

  useEffect(() => {
    setAsrForm({ configId: settings.asrConfigId ?? '', model: settings.asrModel || 'whisper-1' });
  }, [settings.asrConfigId, settings.asrModel]);

  useEffect(() => {
    if (typeof Notification !== 'undefined') setNotifyPermission(Notification.permission);
  }, []);

  useEffect(() => {
    setDraftLangs(settings.draftLangs ?? DEFAULT_DRAFT_LANGS);
  }, [settings.draftLangs]);

  useEffect(() => {
    // Never prefill a secret (settings no longer carries it); the form stays
    // blank until the operator explicitly reveals or types a new key.
    setAccessKeyForm('');
  }, [settings.hasAccessKey, settings.accessKeyHint]);

  useEffect(() => {
    setServerAddressForm(settings.serverAddress ?? '');
  }, [settings.serverAddress]);

  useEffect(() => {
    setAsrModels([]);
    setAsrModelsError('');
    setAsrModelsOpen(false);
    if (!asrForm.configId) {
      asrRequestRef.current++;
      setAsrModelsLoading(false);
    } else {
      void loadAsrModels(asrForm.configId);
    }
    return () => { asrRequestRef.current++; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asrForm.configId]);

  useEffect(() => {
    if (tab !== 'sync') return;
    let cancelled = false;
    const load = async () => {
      try {
        const [list, status] = await Promise.all([
          syncAccountId
            ? get<Conversation[]>(`/conversations?accountId=${encodeURIComponent(syncAccountId)}`)
            : Promise.resolve([] as Conversation[]),
          get<any>('/sync-all/status'),
        ]);
        if (!cancelled) {
          setSyncItems(list);
          setGlobalSync(status);
        }
      } catch {
        /* ignore */
      }
    };
    void load();
    const timer = window.setInterval(load, 2000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [tab, syncAccountId]);

  useEffect(() => {
    if (!qr) return;
    let stopped = false;
    let timer: number | undefined;
    const tick = async () => {
      try {
        const r = await get<{ status: string; qrCode?: string }>(`/accounts/${qr.account.id}/qr`);
        if (stopped) return;
        setQr((prev) => (prev ? { ...prev, status: r.status, qrCode: r.qrCode ?? prev.qrCode } : prev));
        if (isOnlineStatus(r.status)) {
          stopped = true;
          onToast('ok', '账号已连接');
          await onRefresh();
          setQr(null);
          return;
        }
      } catch {
        /* QR not ready yet */
      }
      // Chain the next poll only after this one settles: a slow gateway
      // (fresh session still starting) must not stack overlapping requests.
      if (!stopped) timer = window.setTimeout(tick, 2500);
    };
    timer = window.setTimeout(tick, 2500);
    return () => {
      stopped = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [qr?.account.id]);

  async function forceKill(acc: Account) {
    const name = String(acc.name ?? "");
    if (!window.confirm("强制结束「" + name + "」的网关引擎并重新启动？用于引擎卡死、二维码不出、状态不动的情况；不会解绑手机，也不需要重新扫码。")) return;
    try {
      await post("/accounts/" + acc.id + "/force-kill");
      onToast("ok", "已强制重启引擎，状态会在十几秒内更新");
      await onRefresh();
    } catch (e: any) {
      onToast("err", e.message ?? "强制重启失败");
    }
  }

  function openNewAi() {
    setAiForm(emptyAi);
    setFormModels([]);
    setFormModelQuery('');
    setAiEditing('new');
  }

  function openEditAi(cfg: AiConfig) {
    setAiForm({
      name: cfg.name, url: cfg.url, apiKey: '', model: cfg.model,
      systemPrompt: cfg.systemPrompt, temperature: cfg.temperature, isDefault: cfg.isDefault,
    });
    setFormModels([]);
    setFormModelQuery('');
    setAiEditing(cfg);
  }

  function errHint(message: string): string {
    return /model|模型/i.test(message) ? `${message}（点「拉取模型」选择可用模型）` : message;
  }

  async function fetchFormModels() {
    if (!aiForm.url) return onToast('err', '请先填写接口地址');
    setFormModelsLoading(true);
    try {
      const r = await post<{ models: string[] }>('/ai/models', {
        url: aiForm.url,
        apiKey: aiForm.apiKey || undefined,
        configId: aiEditing && aiEditing !== 'new' ? aiEditing.id : undefined,
      });
      setFormModels(r.models.slice(0, 200));
      if (r.models.length === 0) onToast('err', '接口未返回模型列表，请手动填写模型名');
    } catch (e: any) {
      onToast('err', e.message);
    } finally {
      setFormModelsLoading(false);
    }
  }

  async function saveAi() {
    if (!aiForm.name.trim()) return onToast('err', '请填写配置名称');
    try {
      if (aiEditing === 'new') await post('/ai-configs', aiForm);
      else if (aiEditing) await patch(`/ai-configs/${aiEditing.id}`, aiForm);
      setAiEditing(null);
      await onRefresh();
      onToast('ok', '已保存');
    } catch (e: any) {
      onToast('err', errHint(e.message));
    }
  }

  async function testAi(cfg: AiConfig) {
    onToast('ok', '正在测试连接…');
    try {
      const r = await post<{ ok: boolean; status?: number; latencyMs: number; sample?: string; error?: string }>(`/ai-configs/${cfg.id}/test`);
      if (r.ok) onToast('ok', `连接正常 · ${r.latencyMs}ms${r.sample ? ` · ${r.sample}` : ''}`);
      else onToast('err', errHint(`失败 ${r.status ?? ''}：${r.error ?? ''}`));
    } catch (e: any) {
      onToast('err', errHint(e.message));
    }
  }

  async function loadModels(cfg: AiConfig) {
    setLoadingModels(true);
    setModelQuery('');
    try {
      const r = await get<{ models: string[] }>(`/ai-configs/${cfg.id}/models`);
      setModelsView({ cfg, models: r.models.slice(0, 200) });
    } catch (e: any) {
      onToast('err', e.message);
    } finally {
      setLoadingModels(false);
    }
  }

  async function useModel(cfg: AiConfig, model: string) {
    try {
      await patch(`/ai-configs/${cfg.id}`, { model });
      setModelsView(null);
      await onRefresh();
      onToast('ok', `已选择 ${model}`);
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function makeDefault(cfg: AiConfig) {
    try {
      await patch(`/ai-configs/${cfg.id}`, { isDefault: true });
      await onRefresh();
      onToast('ok', `「${cfg.name}」设为默认`);
    } catch (e: any) {
      onToast('err', e.message ?? '设置默认失败');
    }
  }

  async function removeAi(cfg: AiConfig) {
    if (!window.confirm(`删除 AI 配置「${cfg.name}」？`)) return;
    try {
      await del(`/ai-configs/${cfg.id}`);
      await onRefresh();
      onToast('ok', 'AI 配置已删除');
    } catch (e: any) {
      onToast('err', e.message ?? '删除失败');
    }
  }

  /** 从同机的 OpenWA 网关读取管理密钥（data/.api-key），填入网关默认配置。 */
  async function readGatewayKey() {
    try {
      const r = await get<{ key: string }>('/openwa-api-key');
      setGatewayApiKeyForm(r.key);
      setGatewayApiKeyDirty(true);
      onToast('ok', '已读取网关密钥（该密钥由网关首次启动生成，长期有效），记得点保存');
    } catch (e: any) {
      onToast('err', e.message ?? '读取失败');
    }
  }

  async function saveAccount() {
    if (!accForm.name.trim()) return onToast('err', '请填写账号名称');
    // OpenWA accounts no longer ask for Base URL / API Key: the admin sets the
    // gateway defaults once and every account inherits them.
    const config: Record<string, any> =
      accForm.provider === 'openwa'
        ? {}
        : accForm.provider === 'cloud'
          ? {
              phoneNumberId: accForm.phoneNumberId,
              ...(accForm.accessToken ? { accessToken: accForm.accessToken } : {}),
              apiVersion: accForm.apiVersion,
            }
          : {};
    try {
      await post('/accounts', { name: accForm.name, provider: accForm.provider, config });
      setAccEditing(false);
      await onRefresh();
      onToast('ok', '账号已添加，点「连接」扫码绑定 WhatsApp');
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function connect(acc: Account) {
    // Immediate feedback: the sheet opens with a placeholder right away, so a
    // slow gateway never looks like a dead button. Errors close it with a toast.
    setPairCode(null);
    setQr({ account: acc, qrCode: undefined, status: 'connecting' });
    try {
      const r = await post<{ status: string; qrCode?: string }>(`/accounts/${acc.id}/connect`);
      // A just-started gateway can report qr_ready before the image exists.
      // Keep the scan sheet open and let the 2.5s poll fill in the code; only
      // close when the session is genuinely online.
      if (r.qrCode || (acc.provider === 'openwa' && !isOnlineStatus(r.status))) {
        setQr({ account: acc, qrCode: r.qrCode, status: r.status });
      } else {
        setQr(null);
        onToast('ok', `状态：${r.status}`);
        await onRefresh();
      }
    } catch (e: any) {
      setQr(null);
      onToast('err', e.message);
    }
  }

  async function refreshStatus(acc: Account) {
    try {
      const r = await post<{ status: string }>(`/accounts/${acc.id}/status`);
      await onRefresh();
      onToast('ok', `状态：${statusLabel(r.status)}`);
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function saveAsr() {
    if (asrSaving) return;
    if (asrForm.configId && !asrForm.model) return onToast('err', '请先选择语音模型');
    setAsrSaving(true);
    try {
      await put('/settings', { asrConfigId: asrForm.configId, asrModel: asrForm.model });
      await onRefresh();
      onToast('ok', '语音转文字设置已保存');
    } catch (e: any) {
      onToast('err', e.message);
    } finally {
      setAsrSaving(false);
    }
  }

  async function loadAsrModels(configId: string) {
    const request = ++asrRequestRef.current;
    setAsrModelsLoading(true);
    setAsrModelsError('');
    try {
      const r = await get<{ models: string[] }>(`/ai-configs/${configId}/models`);
      if (request !== asrRequestRef.current || configId !== asrConfigRef.current) return;
      setAsrModels(Array.from(new Set(r.models)));
      if (r.models.length === 0) setAsrModelsError('接口没有返回模型，请刷新或更换接口。');
    } catch (e: any) {
      if (request === asrRequestRef.current && configId === asrConfigRef.current) setAsrModelsError(e.message);
    } finally {
      if (request === asrRequestRef.current && configId === asrConfigRef.current) setAsrModelsLoading(false);
    }
  }

  async function saveRemark() {
    if (!remarkEditing || remarkBusy) return;
    const name = remark.trim();
    if (!name || name.length > 100) { setRemarkError('请输入 1–100 个字符的账号备注'); return; }
    setRemarkBusy(true);
    setRemarkError('');
    try {
      await patch(`/accounts/${remarkEditing.id}`, { name });
      await onRefresh();
      setRemarkEditing(null);
      onToast('ok', '账号备注已保存');
    } catch (e: any) {
      setRemarkError(e.message || '保存失败，请重试');
    } finally {
      setRemarkBusy(false);
    }
  }

  function moveDraftLang(index: number, delta: number) {
    setDraftLangs((prev) => {
      const next = [...prev];
      const target = index + delta;
      if (target < 0 || target >= next.length) return prev;
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  }

  function removeDraftLang(code: string) {
    setDraftLangs((prev) => prev.filter((c) => c !== code));
  }

  function addDraftLang() {
    if (!addLang || draftLangs.includes(addLang)) return;
    setDraftLangs((prev) => [...prev, addLang]);
    setAddLang('');
  }

  async function saveDraftLangs() {
    try {
      await put('/settings', { draftLangs });
      await onRefresh();
      onToast('ok', '草稿语言已保存');
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function saveAccessKey() {
    const key = accessKeyForm.trim();
    if (key.length < 6) {
      onToast('err', '访问密钥至少 6 位');
      return;
    }
    try {
      await put('/settings', { accessKey: key });
      setAccessKeyForm('');
      setRevealedSecrets((prev) => (prev ? { ...prev, accessKey: key } : prev));
      await onRefresh();
      onToast('ok', '访问密钥已保存，新登录立即使用新密钥');
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function saveServerAddress() {
    const address = serverAddressForm.trim().replace(/\/+$/, '');
    if (!/^https?:\/\/[^\s]+$/i.test(address)) {
      onToast('err', '服务器地址必须以 http:// 或 https:// 开头');
      return;
    }
    try {
      await put('/settings', { serverAddress: address });
      await onRefresh();
      onToast('ok', '服务器地址已保存，手机端默认登录地址会使用它');
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function startFullSync(conv: Conversation) {
    setSyncBusy(conv.id);
    try {
      await post(`/conversations/${conv.id}/sync-full`);
      onToast('ok', `已开始同步：${conv.contact.name}`);
    } catch (e: any) {
      onToast('err', e.message);
    } finally {
      setSyncBusy(null);
    }
  }

  async function startGlobalSync() {
    if (!syncAccountId) {
      onToast('err', '请先选择要同步的 WhatsApp 账号');
      return;
    }
    try {
      await post('/sync-all', { accountId: syncAccountId });
      setGlobalSync({ running: true, accountId: syncAccountId, accountName: syncAccountName, total: 0, completed: 0, messages: 0 });
      onToast('ok', `开始同步「${syncAccountName}」的未完成会话…`);
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function resetAndResync() {
    if (!syncAccountId) {
      onToast('err', '请先选择要同步的 WhatsApp 账号');
      return;
    }
    if (!window.confirm(`把「${syncAccountName}」的所有会话恢复为未同步，然后重新拉取这个账号的全部对话和消息？这不会删除现有消息，但耗时较长。`)) return;
    try {
      await post('/sync-all/reset', { accountId: syncAccountId });
      setGlobalSync({ running: true, accountId: syncAccountId, accountName: syncAccountName, total: 0, completed: 0, messages: 0 });
      onToast('ok', `已重置「${syncAccountName}」，正在重新同步…`);
      await onRefresh();
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function dedupeNow() {
    if (!syncAccountId) {
      onToast('err', '请先选择要同步的 WhatsApp 账号');
      return;
    }
    try {
      const r = await post<{ merged: number }>('/dedupe', { accountId: syncAccountId });
      await onRefresh();
      onToast('ok', r.merged > 0 ? `已在「${syncAccountName}」合并 ${r.merged} 个重复会话` : `「${syncAccountName}」没有发现重复会话`);
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function copyText(text: string) {
    const copied = await copyToClipboard(text);
    onToast(copied ? 'ok' : 'err', copied ? '已复制' : '复制失败，请长按选择文字复制');
  }

  async function enableNotifications() {
    try {
      const { Capacitor } = await import('@capacitor/core');
      if (Capacitor.isNativePlatform()) {
        const { LocalNotifications } = await import('@capacitor/local-notifications');
        const result = await LocalNotifications.requestPermissions();
        if (result.display !== 'granted') {
          onToast('err', '系统没有授予通知权限，请到手机设置 → 应用 → 通知里开启');
          return;
        }
        await LocalNotifications.createChannel({
          id: 'wa-messages-v2',
          name: '新消息',
          description: '收到 WhatsApp 新消息时提醒',
          importance: 4,
          visibility: 1,
          vibration: true,
          lights: true,
          lightColor: '#5b5bd6',
          sound: 'default',
        }).catch(() => {});
        await LocalNotifications.schedule({
          notifications: [
            {
              id: 1,
              title: 'WA 客服台',
              body: '本地通知已开启，收到新消息会提醒你。',
              channelId: 'wa-messages-v2',
              smallIcon: 'ic_stat_wa',
              iconColor: '#5b5bd6',
              sound: 'default',
              group: 'wa-messages',
            },
          ],
        });
        setNotifyPermission('granted');
        onToast('ok', '本地通知已开启');
        return;
      }

      if (typeof Notification === 'undefined') {
        onToast('err', '当前环境不支持系统通知，请用 HTTPS 打开或用 APK');
        return;
      }
      if (!window.isSecureContext) {
        onToast(
          'err',
          '浏览器通知需要 HTTPS（或 localhost）。当前是 HTTP，只能使用页面内提醒；请在 Nginx 配置证书后再开启。',
        );
        return;
      }
      const permission = await Notification.requestPermission();
      setNotifyPermission(permission);
      if (permission === 'granted') {
        new Notification('WA 客服台', { body: '通知已开启，收到新消息时会提醒你。', icon: '/icon.svg' });
        onToast('ok', '系统通知已开启');
      } else if (permission === 'denied') {
        onToast('err', '通知被浏览器拒绝，请在地址栏左侧的站点设置里允许通知');
      } else {
        onToast('err', '还没有获得通知权限，请再点一次');
      }
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function syncHistory(acc: Account) {
    if (!window.confirm(`在后台同步「${acc.name}」的聊天列表、历史消息和已完成会话的增量消息？\n\n同步会遵守 OpenWA 限流，数据多时需要一些时间；进度可在「设置 → 同步」查看。`)) return;
    try {
      const job = await post<any>('/sync-all', { accountId: acc.id });
      setGlobalSync(job ?? { running: true, accountId: acc.id, accountName: acc.name, total: 0, completed: 0, failed: 0, messages: 0 });
      onToast('ok', `已开始后台同步「${acc.name}」，可在「设置 → 同步」查看进度`);
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function requestPairCode() {
    if (!qr) return;
    setPairBusy(true);
    try {
      const r = await post<{ pairingCode: string; status: string }>(`/accounts/${qr.account.id}/pairing-code`, {
        phoneNumber: pairPhone,
      });
      setPairCode(r.pairingCode);
      setQr({ ...qr, status: r.status });
    } catch (e: any) {
      onToast('err', e.message);
    } finally {
      setPairBusy(false);
    }
  }

  async function removeAccount(acc: Account) {
    if (!window.confirm(`删除账号「${acc.name}」及其会话数据？`)) return;
    try {
      await del(`/accounts/${acc.id}`);
      await onRefresh();
      onToast('ok', '账号已删除');
    } catch (e: any) {
      onToast('err', e.message ?? '删除失败');
    }
  }

  /** Unlink the device but keep the account row and its chat history. */
  async function unlinkAccount(acc: Account) {
    if (
      !window.confirm(
        `退出登录「${acc.name}」？\n\n会在这条手机的 WhatsApp「已关联的设备」里移除本客服台，本机聊天记录会保留。\n想重新使用请重新扫码登录。`,
      )
    ) {
      return;
    }
    try {
      await post(`/accounts/${acc.id}/logout`);
      await onRefresh();
      onToast('ok', '已退出登录，聊天记录已保留');
    } catch (e: any) {
      onToast('err', e.message ?? '退出失败');
    }
  }

  const prefsSaveChain = useRef<Promise<void>>(Promise.resolve());
  async function updatePrefs(patchBody: Partial<SettingsInfo>) {
    setPrefOverrides((prev) => ({ ...prev, ...patchBody }));
    const entries = Object.entries(patchBody) as [keyof SettingsInfo, any][];
    const task = prefsSaveChain.current.then(async () => {
      try {
        await put('/settings', patchBody);
        await onRefresh();
      } catch (e: any) {
        setPrefOverrides((prev) => {
          const next: Partial<SettingsInfo> = { ...prev };
          for (const [key, value] of entries) {
            if (Object.is(next[key], value)) delete next[key];
          }
          return next;
        });
        onToast('err', e.message);
      }
    });
    prefsSaveChain.current = task.catch(() => {});
    await task.catch(() => {});
  }

  const providerLabel = useMemo(
    () => ({ mock: '演示', openwa: 'OpenWA', cloud: '官方 API' } as Record<string, string>),
    [],
  );

  return (
    <div className="settings-page">
      <header className="settings-head">
        <button className="icon-btn" onClick={onClose} aria-label="返回">←</button>
        <h2>设置</h2>
        <span className="settings-spacer" />
        <button className="icon-btn" title="退出登录" onClick={onLogout}>
          <IconLogout />
        </button>
      </header>

      <nav className="settings-tabs">
        {!isStaff && (
          <button className={tab === 'ai' ? 'on' : ''} onClick={() => setTab('ai')}>
            <IconBot size={16} /> AI 翻译
          </button>
        )}
        <button className={tab === 'accounts' ? 'on' : ''} onClick={() => setTab('accounts')}>
          <IconGlobe size={16} /> {isStaff ? '我的账号' : '账号'}
        </button>
        <button className={tab === 'templates' ? 'on' : ''} onClick={() => setTab('templates')}>
          <IconBook size={16} /> 话术管理
        </button>
        <button className={tab === 'sync' ? 'on' : ''} onClick={() => setTab('sync')}>
          <IconRefresh size={16} /> 同步
        </button>
        <button className={tab === 'prefs' ? 'on' : ''} onClick={() => setTab('prefs')}>
          <IconRefresh size={16} /> 偏好
        </button>
        {!isStaff && (
          <button className={tab === 'staff' ? 'on' : ''} onClick={() => setTab('staff')}>
            <IconContact size={16} /> 员工
          </button>
        )}
        {!isStaff && (
          <button className={tab === 'backup' ? 'on' : ''} onClick={() => setTab('backup')}>
            <IconBook size={16} /> 备份
          </button>
        )}
      </nav>

      <div className="settings-body">
        {tab === 'ai' && (
          <>
            <div className="section-head">
              <h4>翻译接口（OpenAI 兼容）</h4>
              <button className="icon-btn" onClick={openNewAi} title="新增接口"><IconPlus /></button>
            </div>
            {aiConfigs.length === 0 && <p className="muted">还没有配置。添加你自己的 AI 接口后即可翻译。</p>}
            {aiConfigs.map((cfg) => (
              <div key={cfg.id} className="settings-card">
                <div className="card-head">
                  <div className="card-title">
                    <strong>{cfg.name}</strong>
                    {cfg.isDefault && <span className="badge-soft">默认</span>}
                  </div>
                  <div className="card-actions">
                    <button className="btn-mini" onClick={() => testAi(cfg)}>测试</button>
                    <button className="btn-mini" disabled={loadingModels} onClick={() => loadModels(cfg)}>模型</button>
                    {!cfg.isDefault && <button className="btn-mini" onClick={() => makeDefault(cfg)}>设为默认</button>}
                    <button className="icon-btn" onClick={() => openEditAi(cfg)}><IconEdit size={16} /></button>
                    <button className="icon-btn" onClick={() => removeAi(cfg)}><IconTrash size={16} /></button>
                  </div>
                </div>
                <div className="kv"><span>接口</span><code>{cfg.url || '未填写'}</code></div>
                <div className="kv"><span>模型</span><code>{cfg.model || '未填写'}</code></div>
                <div className="kv"><span>密钥</span><code>{cfg.hasKey ? cfg.keyHint : '未填写'}</code></div>
              </div>
            ))}

            <div className="section-head" style={{ marginTop: 14 }}>
              <h4>语音转文字（Whisper）</h4>
            </div>
            <div className="settings-card asr-settings">
              <div className="kv">
                <span>使用接口</span>
                <select
                  className="input input-inline"
                  value={asrForm.configId}
                  aria-label="语音识别接口"
                  onChange={(e) => { asrRequestRef.current++; setAsrForm({ configId: e.target.value, model: '' }); }}
                >
                  <option value="">不启用</option>
                  {aiConfigs.map((c) => (
                    <option key={c.id} value={c.id}>{c.name}</option>
                  ))}
                </select>
              </div>
              <div className="kv">
                <span>模型</span>
                <button
                  className="input asr-model-choice"
                  aria-label="选择语音模型"
                  disabled={!asrForm.configId}
                  onClick={() => { setAsrModelQuery(''); setAsrModelsOpen(true); }}
                >
                  {asrForm.model || '点击选择模型'} <span aria-hidden="true">▾</span>
                </button>
              </div>
              <p className="field-hint">
                选择接口后，点击模型打开列表，可搜索并选择。请选择该接口支持的语音识别模型，再保存语音设置。
              </p>
              {asrModelsError && <p className="form-error" role="alert">{asrModelsError}</p>}
              <button className="btn btn-ghost btn-block" disabled={asrSaving} onClick={saveAsr}>{asrSaving ? '保存中…' : '保存语音设置'}</button>
            </div>
          </>
        )}

        {tab === 'accounts' && (
          <>
            <div className="section-head">
              <h4>{isStaff ? '我的 WhatsApp 账号' : 'WhatsApp 账号'}</h4>
              {!isStaff && (
                <button className="icon-btn" onClick={() => setAccEditing(true)} title="新增账号"><IconPlus /></button>
              )}
            </div>
            {isStaff && accounts.length === 0 && (
              <div className="settings-card">
                <div className="card-head">
                  <div className="card-title"><strong>绑定我的 WhatsApp</strong></div>
                </div>
                <p className="field-hint">只需要填写备注名称；网关连接配置已由管理员设置好，添加后点「连接」扫码登录。</p>
                <input
                  className="input"
                  value={staffBindName}
                  onChange={(e) => setStaffBindName(e.target.value)}
                  placeholder="例如：小王的售后号"
                />
                <button className="btn btn-primary btn-block" disabled={staffBindBusy} onClick={() => void bindMyWhatsapp()}>
                  {staffBindBusy ? '创建中…' : '创建并绑定我的 WhatsApp'}
                </button>
              </div>
            )}
            {isStaff && accounts.length > 0 && (
              <div className="notice">
                这是你的 WhatsApp 账号。可以在这里扫码绑定/重新登录你的 WhatsApp；会话、联系人、动态与群发都只属于这个账号。
              </div>
            )}
            {isStaff && accounts.length === 0 && <p className="muted">还没有绑定 WhatsApp 账号</p>}
            {!isStaff && (
              <div className="settings-card">
                <div className="card-head">
                  <div className="card-title"><strong>网关默认配置</strong></div>
                  <span className="badge-soft">新增账号自动使用</span>
                </div>
                <div className="kv">
                  <span>OpenWA Base URL</span>
                  <input
                    className="input input-inline"
                    value={gatewayBaseUrlForm}
                    onChange={(e) => setGatewayBaseUrlForm(e.target.value)}
                    placeholder="http://127.0.0.1:2785/api"
                  />
                </div>
                <div className="kv">
                  <span>OpenWA API Key</span>
                  <input
                    className="input input-inline"
                    type="password"
                    value={gatewayApiKeyForm}
                    onChange={(e) => { setGatewayApiKeyForm(e.target.value); setGatewayApiKeyDirty(true); }}
                    placeholder={settings.hasGatewayApiKey ? `已保存 ${settings.gatewayApiKeyHint || ''}（留空保持不变）` : 'owa_k1_...'}
                  />
                  <button className="icon-btn" onClick={() => void readGatewayKey()} title="读取网关密钥">
                    <IconCopy size={15} />
                  </button>
                </div>
                <button className="btn-mini" disabled={gatewaySaving} onClick={() => void saveGatewayDefaults()}>
                  {gatewaySaving ? '保存中…' : '保存网关默认配置'}
                </button>
                <p className="field-hint">
                  这里设置一次，以后添加 WhatsApp（管理员或员工）都自动使用这两个值，只需要填备注名称；员工也会读取这份配置。
                </p>
              </div>
            )}
            {!isStaff && (
              <div className="notice">
                OpenWA 基于非官方协议，违反 WhatsApp 服务条款，存在封号风险；建议先用小号测试。正式商用请切换官方 Cloud API。
              </div>
            )}
            {accounts.map((acc) => (
              <div key={acc.id} className="settings-card">
                <div className="card-head">
                  <div className="card-title">
                    <span className={`dot ${isOnlineStatus(acc.status) ? 'dot-on' : 'dot-off'}`} />
                    <strong>{acc.name}</strong>
                    <span className="badge-soft">{providerLabel[acc.provider] ?? acc.provider}</span>
                  </div>
                  <div className="card-actions">
                    <button className="icon-btn" title="修改备注名称" aria-label={`编辑账号备注 ${acc.id}`} onClick={() => { setRemarkEditing(acc); setRemark(acc.name); setRemarkError(''); }}><IconEdit size={16} /></button>
                    {acc.provider === 'openwa' && (
                      <button className="btn-mini" onClick={() => syncHistory(acc)}>
                        同步历史
                      </button>
                    )}
                    <button className="btn-mini" onClick={() => connect(acc)}>
                      <IconQr size={14} /> 连接
                    </button>
                    {acc.provider === 'openwa' && isOnlineStatus(acc.status) && (
                      <button
                        className="btn-mini danger"
                        title="解绑设备，保留本机聊天记录"
                        onClick={() => void unlinkAccount(acc)}
                      >
                        <IconLogout size={14} /> 退出登录
                      </button>
                    )}
                    {isStaff && (
                      <button
                        className="btn-mini danger"
                        title="解除绑定：账号与聊天记录保留在管理员处，之后可以重新创建绑定"
                        onClick={async () => {
                          if (!window.confirm('解除绑定？账号与全部聊天记录会保留在管理员的工作区，你可以随时重新创建绑定。')) return;
                          try {
                            await del('/my-binding');
                            onStaffBound?.('');
                            await onRefresh();
                            onToast('ok', '已解除绑定；账号与聊天记录仍保留在管理员处');
                          } catch (e: any) {
                            onToast('err', e.message ?? '操作失败');
                          }
                        }}
                      >
                        解除绑定
                      </button>
                    )}
                    <button className="icon-btn" title="刷新状态" onClick={() => refreshStatus(acc)}>
                      <IconRefresh size={16} />
                    </button>
                    <button className="icon-btn" title="诊断连接（数据库状态 vs 网关实时状态）" disabled={diagBusy} onClick={() => void diagnose(acc)}>
                      <IconTerminal size={16} />
                    </button>
                    {acc.provider === 'openwa' && (
                      <button className="icon-btn" title="强制重启引擎（卡死时使用）" onClick={() => void forceKill(acc)}>
                        <IconZap size={16} />
                      </button>
                    )}
                    {!isStaff && <button className="icon-btn" onClick={() => removeAccount(acc)}><IconTrash size={16} /></button>}
                  </div>
                </div>
                {!isStaff && acc.provider === 'openwa' && (
                  <>
                    <div className="kv"><span>Base URL</span><code>{acc.config.baseUrl || '未填写'}</code></div>
                    <div className="kv"><span>会话</span><code>{acc.config.sessionId || '未创建'}</code></div>
                    <div className="kv">
                      <span>Webhook</span>
                      <code>{webhookUrls[acc.id] || '…'}</code>
                      {webhookUrls[acc.id] && (
                        <button
                          className="icon-btn"
                          onClick={async () => {
                            await copyText(webhookUrls[acc.id]);
                          }}
                        >
                          <IconCopy size={15} />
                        </button>
                      )}
                    </div>
                  </>
                )}
                {!isStaff && acc.provider === 'cloud' && (
                  <div className="kv"><span>Phone Number ID</span><code>{acc.config.phoneNumberId || '未填写'}</code></div>
                )}
                <div className="kv"><span>状态</span><code>{statusLabel(acc.status)}</code></div>
              </div>
            ))}
          </>
        )}

        {tab === 'sync' && (
          <>
            <div className="settings-card">
              <div className="card-head">
                <div className="card-title">
                  <strong>{syncAccountId ? `「${syncAccountName}」会话同步` : '会话同步'}</strong>
                  <span className="badge-soft">
                    {syncJobHere
                      ? `${globalSync.completed ?? 0}/${globalSync.total ?? '…'}`
                      : syncJobElsewhere
                        ? `${syncElsewhereName} 同步中`
                        : '空闲'}
                  </span>
                </div>
              </div>
              <div className="kv">
                <span>同步账号</span>
                {openwaAccounts.length > 0 ? (
                  <select
                    className="input input-inline"
                    aria-label="同步账号"
                    value={syncAccountId}
                    onChange={(e) => onAccountChange(e.target.value)}
                  >
                    <option value="" disabled>选择账号</option>
                    {openwaAccounts.map((a) => (
                      <option key={a.id} value={a.id}>{a.name}</option>
                    ))}
                  </select>
                ) : (
                  <span className="muted">还没有 OpenWA 账号</span>
                )}
              </div>
              {!syncAccountId && (
                <p className="field-hint">当前账号不是 WhatsApp 账号，请选择要同步的 OpenWA 账号。</p>
              )}
              {syncJobElsewhere && (
                <p className="form-error">「{syncElsewhereName}」正在同步，完成后再开始本账号。</p>
              )}
              <div className="sync-progress-row">
                <div className="sync-bar">
                  <i
                    style={{
                      width: `${syncJobHere && globalSync?.total ? Math.min(100, Math.round(((globalSync.completed ?? 0) / globalSync.total) * 100)) : syncJobHere ? 5 : 100}%`,
                    }}
                  />
                </div>
                <span className="sync-progress-pct">
                  {syncJobHere
                    ? `${Math.min(100, Math.round(((globalSync.completed ?? 0) / (globalSync.total || 1)) * 100))}%`
                    : '100%'}
                </span>
              </div>
              {syncJobHere && (
                <p className="field-hint">正在同步：{globalSync.currentName ?? '准备中…'}</p>
              )}
              {!globalSync?.running && Number(globalSync?.failed) > 0 && (
                <p className="form-error">
                  上次同步有 {globalSync.failed} 个会话失败{globalSync.lastError ? `：${String(globalSync.lastError).slice(0, 120)}` : ''}
                </p>
              )}
              <div className="sync-actions">
                <button className="btn-mini" disabled={Boolean(globalSync?.running) || !syncAccountId} onClick={startGlobalSync}>
                  同步全部会话
                </button>
                <button className="btn-mini" disabled={Boolean(globalSync?.running) || !syncAccountId} onClick={resetAndResync}>
                  重置并重同步
                </button>
                <button className="btn-mini" disabled={Boolean(globalSync?.running) || !syncAccountId} onClick={dedupeNow}>
                  合并重复会话
                </button>
              </div>
              <div className="kv">
                <span>获取对话数量</span>
                <input
                  type="number"
                  min={1}
                  max={1000}
                  className="input input-inline"
                  value={settings.chatSyncLimit || 500}
                  onChange={(e) => updatePrefs({ chatSyncLimit: Number(e.target.value) || 500 })}
                />
              </div>
              <p className="field-hint">同步、重置和合并只作用于上面选中的账号。WhatsApp 有几百个对话时把数量调到 1000，然后点「重置并重同步」。未完成的会话会分页拉取全部历史；已完成的会话只拉取最新一页增量消息并刷新头像资料，不再重复遍历全部历史。失败数量会在这里显示。</p>
            </div>

            <div className="section-head">
              <h4>{syncAccountName ? `「${syncAccountName}」单个会话进度` : '单个会话进度'}</h4>
              <span className="badge-soft">{syncItems.length}</span>
            </div>
            <p className="field-hint">
              每个会话点「同步全部」会分页拉取全部历史消息，遇到 OpenWA 限流会自动放慢；完成后显示「已完成」。
            </p>
            {syncItems.length === 0 && <p className="muted">还没有会话</p>}
            {syncItems.map((c) => {
              const pct =
                c.syncTotal > 0
                  ? Math.min(100, Math.round((c.syncFetched / c.syncTotal) * 100))
                  : c.syncStatus === 'complete'
                    ? 100
                    : 6;
              const text =
                c.syncStatus === 'running'
                  ? `同步中 ${c.syncFetched}/${c.syncTotal || '…'}`
                  : c.syncStatus === 'complete'
                    ? `已完成 ${c.syncFetched} 条`
                    : c.syncStatus === 'error'
                      ? '同步失败'
                      : '未同步';
              return (
                <div className="sync-item" key={c.id}>
                  <div className="sync-item-head">
                    <Avatar name={c.contact.name} size={34} src={c.contact.avatar} />
                    <span className="sync-item-main">
                      <span className="sync-item-name">{c.contact.name}</span>
                      <span className={`badge-soft ${c.syncStatus === 'complete' ? 'ok' : ''}`}>{text}</span>
                    </span>
                    <button
                      className="btn-mini"
                      disabled={c.syncStatus === 'running' || syncBusy === c.id}
                      onClick={() => startFullSync(c)}
                    >
                      同步全部
                    </button>
                  </div>
                  <div className="sync-bar">
                    <i style={{ width: `${pct}%` }} />
                  </div>
                </div>
              );
            })}
          </>
        )}

        {tab === 'prefs' && (
          <>
            <div className="settings-card">
              <div className="kv"><span>默认译文语言</span>
                <select
                  className="input input-inline"
                  value={settings.defaultLang}
                  onChange={(e) => updatePrefs({ defaultLang: e.target.value })}
                >
                  {LANGS.map((l) => <option key={l.code} value={l.code}>{l.zh}</option>)}
                </select>
              </div>
              <div className="kv"><span>收到消息自动翻译</span>
                <Switch
                  checked={settings.autoTranslateInbound}
                  onChange={(next) => void updatePrefs({ autoTranslateInbound: next })}
                  ariaLabel="收到消息自动翻译"
                />
              </div>
              <div className="kv"><span>翻译快捷键</span>
                <select
                  className="input input-inline"
                  value={settings.translateHotkey || 'F4'}
                  onChange={(e) => updatePrefs({ translateHotkey: e.target.value })}
                >
                  {['F1','F2','F3','F4','F5','F6','F7','F8','F9','F10','F11','F12'].map((k) => (
                    <option key={k} value={k}>{k}</option>
                  ))}
                </select>
              </div>
              <div className="kv"><span>译文编辑快捷键</span>
                <select
                  className="input input-inline"
                  aria-label="译文编辑快捷键"
                  value={settings.editPreviewHotkey || 'F2'}
                  onChange={(e) => updatePrefs({ editPreviewHotkey: e.target.value })}
                >
                  {['F1','F2','F3','F4','F5','F6','F7','F8','F9','F10','F11','F12'].map((k) => (
                    <option key={k} value={k}>{k}</option>
                  ))}
                </select>
              </div>
              <div className="kv"><span>重译时间窗口（秒）</span>
                <input
                  type="number"
                  min={1}
                  max={60}
                  className="input input-inline"
                  value={settings.hotkeyRepeatSeconds || 5}
                  onChange={(e) => updatePrefs({ hotkeyRepeatSeconds: Number(e.target.value) || 5 })}
                />
              </div>
              <p className="field-hint">
                在输入框按快捷键立即翻译；{settings.hotkeyRepeatSeconds || 5} 秒内再按一次则忽略缓存、按原文重新翻译。译文预览出现后按「译文编辑快捷键」（默认 {settings.editPreviewHotkey || 'F2'}）可把译文填入输入框修改。Enter 发送译文（没有译文时发送原文），Shift+Enter 换行。
              </p>
              <div className="kv"><span>国家时间颜色</span>
                <input
                  type="color"
                  className="color-input"
                  value={settings.timeColor || '#667781'}
                  onChange={(e) => updatePrefs({ timeColor: e.target.value })}
                />
              </div>
              <div className="kv">
                <span>系统通知</span>
                <button className="btn-mini" onClick={enableNotifications}>
                  {notifyPermission === 'granted' ? '已开启 · 发送测试' : notifyPermission === 'denied' ? '已被拒绝' : '开启通知'}
                </button>
              </div>
              <p className="field-hint">
                电脑浏览器/PWA 用系统通知；APK 用本地通知（首次会请求权限）。
                浏览器通知要求 HTTPS（或 localhost），HTTP 地址无法弹出系统通知。
                当前权限：{notifyPermission || '未知'}。
              </p>
            </div>

            {!isStaff && (
              <div className="settings-card">
                <div className="card-head">
                  <div className="card-title"><strong>手机端连接</strong></div>
                  <span className="badge-soft">APK / 远程</span>
                </div>
                <div className="kv">
                  <span>服务器地址</span>
                  <input
                    className="input input-inline"
                    value={serverAddressForm}
                    onChange={(e) => setServerAddressForm(e.target.value)}
                    placeholder="http://192.168.1.10:8787"
                  />
                  <button className="btn-mini" onClick={saveServerAddress}>保存</button>
                  <button
                    className="icon-btn"
                    title="复制服务器地址"
                    onClick={() => copyText(serverAddressForm || serverAddress)}
                  >
                    <IconCopy size={15} />
                  </button>
                </div>
                <div className="kv">
                  <span>当前访问密钥</span>
                  <code className="wrap-code">{revealedSecrets?.accessKey || settings.accessKeyHint || (settings.hasAccessKey === false ? '未设置' : '已隐藏')}</code>
                  <button
                    className="btn-mini"
                    title="显式查看并复制访问密钥（会记录审计）"
                    onClick={async () => {
                      const s = await revealSecrets();
                      if (s?.accessKey) {
                        await copyText(s.accessKey);
                        onToast('ok', '访问密钥已复制');
                      }
                    }}
                  >
                    显示并复制
                  </button>
                </div>
                <div className="kv">
                  <span>修改访问密钥</span>
                  <input
                    className="input input-inline"
                    value={accessKeyForm}
                    onChange={(e) => setAccessKeyForm(e.target.value)}
                    placeholder="输入新密钥（至少 6 位）"
                  />
                  <button className="btn-mini" onClick={saveAccessKey}>保存</button>
                </div>
                <button
                  className="btn btn-ghost btn-block"
                  onClick={async () => {
                    const s = await revealSecrets();
                    const key = s?.accessKey ?? '';
                    if (!key) return;
                    void copyText(`服务器地址：${serverAddress}\n访问密钥：${key}`);
                  }}
                >
                  复制手机登录信息
                </button>
                {onLogoutAll && (
                  <button
                    className="btn btn-ghost btn-block"
                    onClick={() => {
                      if (window.confirm('退出所有管理员设备的登录？当前页面也会退出，需要重新输入访问密钥。')) void onLogoutAll();
                    }}
                  >
                    退出所有管理员设备
                  </button>
                )}
                <p className="field-hint">
                  手机 APK 首次打开时填这两个值。保存新密钥后，下一次登录立即使用新密钥；当前已登录的页面不会被强制退出。
                </p>
              </div>
            )}

            <div className="settings-card">
              <div className="card-head">
                <div className="card-title"><strong>媒体自动显示</strong></div>
              </div>
              <div className="kv"><span>自动显示图片</span>
                <Switch
                  checked={settings.autoLoadImages}
                  onChange={(next) => void updatePrefs({ autoLoadImages: next })}
                  ariaLabel="自动显示图片"
                />
              </div>
              <div className="kv"><span>自动显示视频</span>
                <Switch
                  checked={settings.autoLoadVideos}
                  onChange={(next) => void updatePrefs({ autoLoadVideos: next })}
                  ariaLabel="自动显示视频"
                />
              </div>
              <div className="kv"><span>自动加载语音</span>
                <Switch
                  checked={settings.autoLoadAudio}
                  onChange={(next) => void updatePrefs({ autoLoadAudio: next })}
                  ariaLabel="自动加载语音"
                />
              </div>
              <p className="field-hint">
                打开后聊天里直接显示图片/视频/语音播放器，和 WhatsApp 一样，不用每次点击。
                历史消息能否显示取决于 OpenWA 是否保存了媒体：在 ~/WASAPP/OpenWA/.env 加
                CHAT_MEDIA_ARCHIVE_ENABLED=true 并重启，之后收到的媒体会持久保存。
              </p>
            </div>

            <div className="settings-card">
              <div className="card-head">
                <div className="card-title"><strong>草稿翻译语言</strong></div>
                <button className="btn-mini" onClick={saveDraftLangs}>保存</button>
              </div>
              <p className="field-hint">这里调整输入框语言下拉的显示顺序与内容；显示为中文，翻译时使用标准语言代码。</p>
              <div className="draft-lang-list">
                {draftLangs.map((code, index) => (
                  <div key={code} className="draft-lang-row">
                    <span className="draft-lang-index">{index + 1}</span>
                    <strong>{langZh(code)}</strong>
                    <span className="muted">{code === 'contact' ? '跟随联系人语言' : code}</span>
                    <button className="icon-btn" title="上移" onClick={() => moveDraftLang(index, -1)}>↑</button>
                    <button className="icon-btn" title="下移" onClick={() => moveDraftLang(index, 1)}>↓</button>
                    <button className="icon-btn danger" title="移除" onClick={() => removeDraftLang(code)}>
                      <IconTrash size={15} />
                    </button>
                  </div>
                ))}
              </div>
              <div className="kv" style={{ marginTop: 10 }}>
                <select className="input input-inline" value={addLang} onChange={(e) => setAddLang(e.target.value)}>
                  <option value="">选择要添加的语言…</option>
                  {LANGS.filter((l) => !draftLangs.includes(l.code)).map((l) => (
                    <option key={l.code} value={l.code}>{l.zh}（{l.label}）</option>
                  ))}
                </select>
                <button className="btn-mini" disabled={!addLang} onClick={addDraftLang}>添加</button>
              </div>
              <div className="kv">
                <span>恢复常用默认</span>
                <button className="btn-mini" onClick={() => setDraftLangs([...DEFAULT_DRAFT_LANGS])}>恢复默认顺序</button>
              </div>
            </div>

            {!isStaff && (
              <div className="settings-card">
                <div className="kv"><span>服务端地址</span><code>{settings.publicBaseUrl || '未设置 PUBLIC_BASE_URL'}</code></div>
                <div className="kv"><span>数据位置</span><code>server/data/wa-crm.db</code></div>
              </div>
            )}

            <div className="settings-card">
              <div className="card-head">
                <div className="card-title"><strong>手机版</strong></div>
                <span className="badge-soft">v{APP_VERSION}</span>
              </div>
              <div className="kv">
                <span>服务器版本</span>
                <code>
                  {versionInfo ? `v${versionInfo.version}${versionInfo.versionCode ? ` (${versionInfo.versionCode})` : ''}` : '…'}
                </code>
              </div>
              {versionInfo && versionNewer(versionInfo.version, APP_VERSION) && (
                <div className="notice">
                  发现新版本 v{versionInfo.version}{versionInfo.apkSize ? `（${(versionInfo.apkSize / 1024 / 1024).toFixed(1)} MB）` : ''}。点击下方按钮会先确认版本，然后直接开始下载安装；{versionInfo.apkHosted ? '安装包保存在本服务器，不再依赖 GitHub。' : '安装包来自服务器配置的下载地址。'}覆盖升级无需卸载，聊天数据都在服务器，不会丢失。
                </div>
              )}
              {versionInfo && versionInfo.version === APP_VERSION && (
                <p className="field-hint">已是最新版本 v{APP_VERSION}，无需重新下载。</p>
              )}
              {versionInfo && versionInfo.version !== APP_VERSION && !versionNewer(versionInfo.version, APP_VERSION) && (
                <p className="field-hint">当前 App 版本比服务器新（可能是测试包），无需更新。</p>
              )}
              <button
                className="btn btn-primary btn-block"
                disabled={versionBusy}
                onClick={() => void checkAndUpdate()}
              >
                {versionBusy
                  ? '正在检查版本…'
                  : versionInfo && versionNewer(versionInfo.version, APP_VERSION)
                    ? `立即更新到 v${versionInfo.version}`
                    : '检查更新'}
              </button>
              <p className="field-hint">
                点击「检查更新」会先向服务器确认版本：已是最新版本时不会重新下载；检测到更高版本时才自动开始下载。最新版用户不需要再点下载。
              </p>
              <div className="version-url-row">
                <input className="input" readOnly value={versionInfo?.apkUrl ?? ''} aria-label="APK 下载地址" />
                <button
                  type="button"
                  className="icon-btn"
                  title="复制下载链接"
                  aria-label="复制下载链接"
                  onClick={() => copyText(versionInfo?.apkUrl ?? '')}
                  disabled={!versionInfo?.apkUrl}
                >
                  <IconCopy size={16} />
                </button>
              </div>
              <p className="field-hint">
                安装来源：{versionInfo?.apkHosted ? '本服务器（/api/mobile/app.apk）' : '外部地址（服务器上未找到 APK 时回退）'}。
                {versionInfo?.apkSha256 ? ` SHA-256：${versionInfo.apkSha256}` : ''}
                <br />
                首次在线更新时 Android 可能要求允许本应用「安装未知应用」，按提示开启后回来再点一次即可。安装时会提示「更新」，确认即可覆盖安装；PWA 用户重新打开页面即是最新版本。
              </p>
            </div>
            <p className="muted center">WA 客服台 v{APP_VERSION} · 自建部署</p>
          </>
        )}

        {tab === 'staff' && <StaffManager accounts={accounts} onToast={onToast} />}

        {tab === 'templates' && (
          <TemplatesManagerTabs
            templates={templates}
            role={role}
            onToast={onToast}
            onChanged={onRefresh}
            syncOn={settings.staffTemplatesSync ?? true}
          />
        )}

        {tab === 'backup' && (
          <BackupManager
            accounts={accounts}
            activeAccount={activeAccount}
            onOpenBackup={onOpenBackup}
            onToast={onToast}
            onRefresh={onRefresh}
            autoCloseMinutes={backupAutoClose}
            onAutoCloseChange={(minutes) => onBackupAutoCloseChange?.(minutes)}
            backupJobs={backupJobs}
            refreshKey={backupRefreshKey}
            onJobStarted={onBackupJobStarted}
            onJobsSync={onBackupJobsSync}
          />
        )}
      </div>

      {/* AI 配置表单 */}
      <Sheet open={aiEditing !== null} title={aiEditing === 'new' ? '新增 AI 接口' : '编辑 AI 接口'} onClose={() => setAiEditing(null)}>
        <div className="form">
          <Field label="名称">
            <input className="input" value={aiForm.name} onChange={(e) => setAiForm({ ...aiForm, name: e.target.value })} placeholder="例如：我的中转站 / DeepSeek" />
          </Field>
          <Field label="接口地址" hint="可填 https://api.xxx.com/v1 或完整 /chat/completions">
            <input className="input" value={aiForm.url} onChange={(e) => setAiForm({ ...aiForm, url: e.target.value })} placeholder="https://api.xxx.com/v1" />
          </Field>
          <Field label="API Key" hint={aiEditing !== 'new' ? '留空表示不修改' : undefined}>
            <input className="input" type="password" value={aiForm.apiKey} onChange={(e) => setAiForm({ ...aiForm, apiKey: e.target.value })} placeholder="sk-..." />
          </Field>
          <Field label="模型" hint="填接口返回的模型 ID；不确定就点「拉取模型」">
            <div className="model-pick-row">
              <input className="input" value={aiForm.model} onChange={(e) => setAiForm({ ...aiForm, model: e.target.value })} placeholder="例如 gpt-4o-mini / deepseek-chat" />
              <button type="button" className="btn-mini" disabled={formModelsLoading} onClick={fetchFormModels}>
                {formModelsLoading ? '拉取中…' : '拉取模型'}
              </button>
            </div>
            {formModels.length > 0 && (
              <>
                <input
                  className="input"
                  placeholder="搜索模型…"
                  value={formModelQuery}
                  onChange={(e) => setFormModelQuery(e.target.value)}
                />
                <div className="model-grid form-model-grid">
                  {formModels
                    .filter((m) => !formModelQuery || m.toLowerCase().includes(formModelQuery.toLowerCase()))
                    .map((m) => (
                      <button
                        type="button"
                        key={m}
                        className={`model-chip ${aiForm.model === m ? 'on' : ''}`}
                        onClick={() => setAiForm({ ...aiForm, model: m })}
                      >
                        {m}
                      </button>
                    ))}
                </div>
              </>
            )}
          </Field>
          <Field label="系统提示词（可选）" hint="留空使用内置翻译提示词；${to} 会替换成目标语言">
            <textarea className="input textarea" rows={4} value={aiForm.systemPrompt} onChange={(e) => setAiForm({ ...aiForm, systemPrompt: e.target.value })} />
          </Field>
          <Field label="温度">
            <input className="input" type="number" step="0.1" min="0" max="2" value={aiForm.temperature} onChange={(e) => setAiForm({ ...aiForm, temperature: Number(e.target.value) })} />
          </Field>
          <div className="switch-row">
            <span>设为默认翻译引擎</span>
            <Switch
              checked={aiForm.isDefault}
              onChange={(next) => setAiForm({ ...aiForm, isDefault: next })}
              ariaLabel="设为默认翻译引擎"
            />
          </div>
          <button className="btn btn-primary btn-block" onClick={saveAi}>保存</button>
        </div>
      </Sheet>

      {/* 模型列表 */}
      <Sheet open={asrModelsOpen} title="选择语音模型" onClose={() => setAsrModelsOpen(false)} tall>
        <div className="form">
          <div className="card-head">
            <p className="muted">{aiConfigs.find((cfg) => cfg.id === asrForm.configId)?.name}</p>
            <button className="btn-mini" disabled={asrModelsLoading} onClick={() => void loadAsrModels(asrForm.configId)}>{asrModelsLoading ? '拉取中…' : '刷新模型'}</button>
          </div>
          <input className="input" placeholder="搜索模型…" aria-label="搜索语音模型" value={asrModelQuery} onChange={(e) => setAsrModelQuery(e.target.value)} />
          {asrModelsError && <p className="form-error" role="alert">{asrModelsError}</p>}
          <div className="model-grid model-grid-scroll">
            {asrModels.filter((model) => model.toLowerCase().includes(asrModelQuery.trim().toLowerCase())).map((model) => (
              <button key={model} type="button" className={`model-chip ${asrForm.model === model ? 'on' : ''}`} onClick={() => { setAsrForm((prev) => ({ ...prev, model })); setAsrModelsOpen(false); }}>{model}</button>
            ))}
          </div>
          {!asrModelsLoading && !asrModelsError && !asrModels.some((model) => model.toLowerCase().includes(asrModelQuery.trim().toLowerCase())) && <p className="muted">没有匹配的模型</p>}
        </div>
      </Sheet>

      <Sheet open={remarkEditing !== null} title="编辑账号备注" onClose={() => { if (!remarkBusy) setRemarkEditing(null); }}>
        <form className="form" onSubmit={(e) => { e.preventDefault(); void saveRemark(); }}>
          <Field label="账号备注" hint="此名称用于客服台中识别账号。">
            <input className="input" value={remark} maxLength={100} autoFocus onChange={(e) => setRemark(e.target.value)} />
          </Field>
          {remarkError && <p className="form-error" role="alert">{remarkError}</p>}
          <button type="submit" className="btn btn-primary" disabled={remarkBusy || !remark.trim()}>{remarkBusy ? '保存中…' : '保存备注'}</button>
          <button type="button" className="btn btn-ghost" disabled={remarkBusy} onClick={() => setRemarkEditing(null)}>取消</button>
        </form>
      </Sheet>

      <Sheet open={modelsView !== null} title="选择模型" onClose={() => setModelsView(null)} tall>
        {modelsView && (
          <>
            <input
              className="input"
              placeholder="搜索模型…"
              value={modelQuery}
              onChange={(e) => setModelQuery(e.target.value)}
            />
            <div className="model-grid model-grid-scroll">
              {modelsView.models.length === 0 && <p className="muted">接口没有返回模型列表，请手动填写模型名</p>}
              {modelsView.models
                .filter((m) => !modelQuery || m.toLowerCase().includes(modelQuery.toLowerCase()))
                .map((m) => (
                  <button key={m} className={`model-chip ${modelsView.cfg.model === m ? 'on' : ''}`} onClick={() => useModel(modelsView.cfg, m)}>
                    {m}
                  </button>
                ))}
            </div>
          </>
        )}
      </Sheet>

      {/* 新增账号 */}
      <Sheet open={accEditing} title="新增账号" onClose={() => setAccEditing(false)}>
        <div className="form">
          <Field label="账号名称">
            <input className="input" value={accForm.name} onChange={(e) => setAccForm({ ...accForm, name: e.target.value })} placeholder="例如：主号 / 售后号" />
          </Field>
          <Field label="类型">
            <select className="input" value={accForm.provider} onChange={(e) => setAccForm({ ...accForm, provider: e.target.value })}>
              <option value="openwa">OpenWA 网关（扫码）</option>
              <option value="cloud">官方 Cloud API</option>
              <option value="mock">演示（Mock）</option>
            </select>
          </Field>
          {accForm.provider === 'openwa' && (
            <p className="field-hint">
              将使用管理员在「网关默认配置」里设置的 OpenWA Base URL 和 API Key，无需重复填写；添加后点「连接」扫码绑定 WhatsApp。
            </p>
          )}
          {accForm.provider === 'cloud' && (
            <>
              <Field label="Phone Number ID">
                <input className="input" value={accForm.phoneNumberId} onChange={(e) => setAccForm({ ...accForm, phoneNumberId: e.target.value })} />
              </Field>
              <Field label="Access Token">
                <input className="input" type="password" value={accForm.accessToken} onChange={(e) => setAccForm({ ...accForm, accessToken: e.target.value })} />
              </Field>
              <Field label="API 版本">
                <input className="input" value={accForm.apiVersion} onChange={(e) => setAccForm({ ...accForm, apiVersion: e.target.value })} />
              </Field>
            </>
          )}
          <button className="btn btn-primary btn-block" onClick={saveAccount}>添加</button>
        </div>
      </Sheet>

      {/* 扫码 */}
      <Sheet open={diag !== null} title={`连接诊断 · ${diag?.name ?? ''}`} onClose={() => setDiag(null)}>
        {diag && (
          <>
            <div className="diag-box">
              {diag.lines.map(([label, value]) => (
                <p className="kv" key={label}><span>{label}</span><code>{value}</code></p>
              ))}
              <p className="field-hint">
                数据库状态是 CRM 记录的值；网关实时状态是 OpenWA 现在真实回报的值。两者不一致时点「刷新状态」；
                如果网关状态正常但收不到消息，通常是 Webhook 未注册（重新点一次「连接」即可重新注册，不会重启已连接的会话）。
              </p>
            </div>

            <div className="diag-section">
              <div className="diag-title">网关会话</div>
              {diag.gatewaySessions.length === 0 && (
                <p className="field-hint">{diag.gatewaySessionsError || '没有读取到会话'}</p>
              )}
              {diag.gatewaySessions.map((item) => (
                <div className="diag-row" key={item.id}>
                  <div className="diag-row-main">
                    <strong>{item.name || item.id}</strong>
                    <span className="badge-soft">{item.current ? '当前' : statusLabel(item.status)}</span>
                    {item.phone && <code>{item.phone}</code>}
                  </div>
                  {!item.current && !isStaff && (
                    <button
                      className="btn-mini danger"
                      disabled={Boolean(diagAction)}
                      onClick={() => void diagRemoveSession(item)}
                    >
                      {diagAction === `session:${item.id}` ? '删除中…' : '删除'}
                    </button>
                  )}
                </div>
              ))}
              <div className="diag-actions">
                <button className="btn-mini" disabled={Boolean(diagAction)} onClick={() => void diagStopSession()}>
                  {diagAction === 'stop' ? '暂停中…' : '暂停会话（保持配对）'}
                </button>
                <button className="btn-mini" disabled={diagBusy} onClick={() => void refreshDiag()}>
                  刷新
                </button>
              </div>
              <p className="field-hint">
                「删除」只用于网关上残留的旧会话（归档账号只会退出登录，不会删除会话）；当前账号的会话不能在这里删除。
                「暂停」会断开连接但保留配对，之后点「连接」即可恢复，无需重新扫码。
              </p>
            </div>

            <div className="diag-section">
              <div className="diag-title">Webhook</div>
              {diag.webhooks.length === 0 && (
                <p className="field-hint">{diag.webhooksError || '未注册 Webhook（重新点「连接」会自动注册）'}</p>
              )}
              {diag.webhooks.map((hook) => (
                <div className="diag-row" key={hook.id || hook.url}>
                  <div className="diag-row-main">
                    <code className="diag-url">{hook.url}</code>
                    <span className="badge-soft">{hook.eventCount} 个事件</span>
                  </div>
                  <div className="diag-actions">
                    <button
                      className="btn-mini"
                      disabled={Boolean(diagAction) || !hook.id}
                      onClick={() => void diagTestWebhook(hook)}
                    >
                      {diagAction === `test:${hook.id}` ? '测试中…' : '测试'}
                    </button>
                    {!isStaff && (
                      <button
                        className="btn-mini danger"
                        disabled={Boolean(diagAction) || !hook.id}
                        onClick={() => void diagDeleteWebhook(hook)}
                      >
                        删除
                      </button>
                    )}
                  </div>
                </div>
              ))}
              <p className="field-hint">
                「测试」让网关向该地址发一个合成事件并回报 HTTP 状态。删除本客服台注册的 Webhook 会导致收不到新消息，除非重新点「连接」。
              </p>
            </div>

            {!isStaff && (
              <div className="diag-section">
                <div className="diag-title">Webhook 投递失败（死信）</div>
                {!diagFailures.loaded ? (
                  <button className="btn-mini" disabled={diagFailures.loading} onClick={() => void diagLoadFailures()}>
                    {diagFailures.loading ? '读取中…' : '加载失败记录'}
                  </button>
                ) : (
                  <>
                    {diagFailures.error && <p className="field-hint danger">{diagFailures.error}</p>}
                    {diagFailures.rows.length === 0 ? (
                      <p className="field-hint">没有投递失败记录</p>
                    ) : (
                      <div className="diag-failures">
                        {diagFailures.rows.map((row) => (
                          <div className="diag-row" key={row.id || `${row.event}-${row.createdAt}`}>
                            <div className="diag-row-main">
                              <strong>{row.event || '事件'}</strong>
                              <span className="badge-soft">
                                尝试 {row.attempts} 次{row.lastStatusCode ? ` · HTTP ${row.lastStatusCode}` : ''}
                              </span>
                              {row.replayable && <span className="badge-soft ok">可重投</span>}
                              <span className="muted small">{row.createdAt ? new Date(row.createdAt).toLocaleString() : ''}</span>
                            </div>
                            {row.lastError && <p className="field-hint danger">{row.lastError}</p>}
                          </div>
                        ))}
                      </div>
                    )}
                    <div className="diag-actions">
                      <button className="btn-mini" disabled={diagFailures.loading} onClick={() => void diagLoadFailures()}>
                        刷新
                      </button>
                      <button className="btn-mini" disabled={diagAction === 'redrive'} onClick={() => void diagRedrive()}>
                        {diagAction === 'redrive' ? '重投中…' : '重新投递'}
                      </button>
                    </div>
                    {diagFailures.redrive && (
                      <p className="field-hint">
                        上次重投：成功 {diagFailures.redrive.delivered ?? 0}，失败 {diagFailures.redrive.failed ?? 0}，剩余{' '}
                        {diagFailures.redrive.remaining ?? 0}
                      </p>
                    )}
                  </>
                )}
                <p className="field-hint">
                  死信是网关重试耗尽（或首次未发出）的 Webhook 投递；只有网关开启了 WEBHOOK_FAILURE_PAYLOAD_RETENTION_HOURS（默认 0）并保留事件内容时才可重投。
                </p>
              </div>
            )}

            {(diag.sessionConfig || diag.sessionConfigError) && (
              <div className="diag-section">
                <div className="diag-title">网关会话配置</div>
                {diag.sessionConfig ? (
                  <>
                    <div className="switch-row">
                      <span>自动拒接来电</span>
                      <Switch
                        checked={diagConfig.autoRejectCalls}
                        onChange={(next) => setDiagConfig({ ...diagConfig, autoRejectCalls: next })}
                        ariaLabel="自动拒接来电"
                      />
                    </div>
                    <div className="switch-row">
                      <span>生成链接预览</span>
                      <Switch
                        checked={diagConfig.linkPreview}
                        onChange={(next) => setDiagConfig({ ...diagConfig, linkPreview: next })}
                        ariaLabel="生成链接预览"
                      />
                    </div>
                    <Field label="最大重连次数" hint="0–100；留空表示保持网关当前值。">
                      <input
                        className="input"
                        inputMode="numeric"
                        value={diagConfig.maxReconnectAttempts}
                        onChange={(e) => setDiagConfig({ ...diagConfig, maxReconnectAttempts: e.target.value })}
                      />
                    </Field>
                    <div className="diag-actions">
                      <button className="btn-mini" disabled={diagAction === 'config'} onClick={() => void diagSaveConfig()}>
                        {diagAction === 'config' ? '保存中…' : '保存会话配置'}
                      </button>
                    </div>
                  </>
                ) : (
                  <p className="field-hint">{diag.sessionConfigError}</p>
                )}
              </div>
            )}

            {(diag.mediaConversion || diag.mediaConversionError) && (
              <div className="diag-section">
                <div className="diag-title">网关转码</div>
                <p className="field-hint">
                  {diag.mediaConversion
                    ? diag.mediaConversion.available
                      ? '可用：网关的 ffmpeg 转码已开启。'
                      : '不可用：MEDIA_CONVERSION_ENABLED 未开启或网关找不到 ffmpeg。'
                    : diag.mediaConversionError}
                  {' '}语音发送已由本机规范化，不依赖它。
                </p>
              </div>
            )}
          </>
        )}
      </Sheet>

      <Sheet open={qr !== null} title="扫码连接 WhatsApp" onClose={() => setQr(null)}>
        {qr && (
          <div className="qr-box">
            {qr.qrCode ? (
              <img src={qr.qrCode} alt="WhatsApp QR" />
            ) : (
              <div className="qr-placeholder"><IconQr size={64} /><span>正在生成二维码…</span></div>
            )}
            <p className="muted">手机 WhatsApp → 设置 → 关联设备 → 关联新设备</p>
            <p className="kv"><span>状态</span><code>{statusLabel(qr.status)}（{qr.status}）</code></p>
            <div className="pair-box">
              <div className="pair-head">同一台手机？用手机号配对</div>
              <div className="pair-row">
                <input
                  className="input"
                  inputMode="tel"
                  placeholder="8613800000000（国家码+号码）"
                  value={pairPhone}
                  onChange={(e) => setPairPhone(e.target.value)}
                />
                <button className="btn btn-ghost" disabled={pairBusy || !pairPhone.trim()} onClick={requestPairCode}>
                  {pairBusy ? '获取中…' : '获取配对码'}
                </button>
              </div>
              {pairCode && (
                <div className="pair-code">
                  <strong>{pairCode}</strong>
                  <p>WhatsApp → 设置 → 关联设备 → 用手机号关联 → 输入此码</p>
                </div>
              )}
              <p className="field-hint">二维码需要另一台设备来扫；App 和 WhatsApp 在同一台手机时，用配对码更方便。</p>
            </div>
            <button
              className="btn btn-ghost btn-block"
              onClick={async () => {
                try {
                  const r = await post<{ status: string; qrCode?: string }>(`/accounts/${qr.account.id}/connect`);
                  setQr({ ...qr, qrCode: r.qrCode ?? qr.qrCode, status: r.status });
                } catch (e: any) {
                  onToast('err', e.message);
                }
              }}
            >
              刷新二维码
            </button>
          </div>
        )}
      </Sheet>
    </div>
  );
}
