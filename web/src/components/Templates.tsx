import { useRef, useState } from 'react';
import { copyToClipboard } from '../clipboard';
import { del, get, patch, post, put } from '../api';
import type { ChatTemplate } from '../types';
import { categoryLabel, filterTemplates, groupTemplates, showZhLine, templateCategories, templateHeading } from '../templateSearch';
import { Field, IconCopy, IconDownload, IconEdit, IconPlus, IconSearch, IconTrash, IconUpload, Sheet } from './ui';

/** Group manager shared by the settings scripts tab (admin only). */
export function TemplateGroupManager({ onToast, onChanged, syncOn }: { onToast: (kind: 'ok' | 'err', text: string) => void; onChanged: () => Promise<void> | void; syncOn: boolean }) {
  return null;
}

interface Props {
  templates: ChatTemplate[];
  onRefresh: () => Promise<void> | void;
  onToast: (kind: 'ok' | 'err', text: string) => void;
  role: 'admin' | 'staff';
  staffTemplatesSync: boolean;
}

export function Templates({ templates, onRefresh, onToast, role, staffTemplatesSync }: Props) {
  const isStaff = role === 'staff';
  const [editing, setEditing] = useState<ChatTemplate | 'new' | null>(null);
  const [form, setForm] = useState({ title: '', body: '', bodyZh: '', category: '通用' });
  const importFileRef = useRef<HTMLInputElement>(null);
  const [importBusy, setImportBusy] = useState(false);
  const [query, setQuery] = useState('');
  const [activeCat, setActiveCat] = useState('all');
  const [clearBusy, setClearBusy] = useState(false);
  // Admin: which group new imports land in, and which group is being viewed.
  const [importTarget, setImportTarget] = useState('admin');
  const [ownerFilter, setOwnerFilter] = useState('all');
  const [syncBusy, setSyncBusy] = useState(false);

  const owners: { owner: string; name: string }[] = [];
  for (const t of templates) {
    const owner = t.owner || 'admin';
    if (!owners.some((o) => o.owner === owner)) owners.push({ owner, name: t.ownerName || '管理员' });
  }
  const ownerVisible = templates.filter((t) => ownerFilter === 'all' || (t.owner || 'admin') === ownerFilter);
  const ownerCount = (owner: string) => templates.filter((t) => (t.owner || 'admin') === owner).length;

  /** 管理员开关：员工添加的话术是否自动同步到后台。 */
  async function toggleSync() {
    setSyncBusy(true);
    try {
      await put('/settings', { staffTemplatesSync: !staffTemplatesSync });
      await onRefresh();
      onToast('ok', !staffTemplatesSync ? '已开启：员工添加的话术会自动同步到后台' : '已关闭：员工将无法添加话术');
    } catch (e: any) {
      onToast('err', e.message ?? '操作失败');
    } finally {
      setSyncBusy(false);
    }
  }

  /** 按当前分组导出话术（与导入格式兼容，分组字段随文件保存）。 */
  async function exportTemplates() {
    try {
      const query = !isStaff && ownerFilter !== 'all' ? `?owner=${encodeURIComponent(ownerFilter)}` : '';
      const data = await get<{ items: { title: string }[] }>(`/templates/export${query}`);
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      const scope = ownerFilter === 'all' ? 'all' : (owners.find((o) => o.owner === ownerFilter)?.name || ownerFilter).replace(/\s+/g, '_');
      a.download = `wa-crm-话术-${scope}-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(a.href);
      onToast('ok', `已导出 ${data.items.length} 条话术`);
    } catch (e: any) {
      onToast('err', e.message ?? '导出失败');
    }
  }

  /** 从浏览器扩展的备份 JSON（whatsapp_assistant_backup_*.json）导入话术与标签分组。 */
  async function importBackup(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setImportBusy(true);
    try {
      const text = await file.text();
      const payload = JSON.parse(text);
      // Admin chooses the target group; staff imports always land in their own.
      if (!isStaff) payload.owner = importTarget;
      const res = await post<{ imported: number; skipped: number; updated?: number; total: number }>('/templates/import', payload);
      await onRefresh();
      setQuery('');
      setActiveCat('all');
      const extra = res.updated ? `，补充中文 ${res.updated} 条` : '';
      onToast(res.imported > 0 || res.updated ? 'ok' : 'err', `导入完成：新增 ${res.imported} 条，跳过重复 ${res.skipped} 条${extra}`);
    } catch (e: any) {
      onToast('err', e?.message ?? '导入失败（请确认选择的是扩展备份 JSON 文件）');
    } finally {
      setImportBusy(false);
    }
  }

  /** 清空全部话术，便于重新导入插件备份（二次确认，不可撤销）。 */
  async function clearAll() {
    if (templates.length === 0) return;
    if (!window.confirm(`确定清空全部 ${templates.length} 条话术吗？\n清空后可以重新导入 WhatsApp 插件备份。此操作不可撤销。`)) return;
    setClearBusy(true);
    try {
      await del('/templates');
      await onRefresh();
      setQuery('');
      setActiveCat('all');
      onToast('ok', '已清空全部话术，可重新导入备份');
    } catch (e: any) {
      onToast('err', e.message ?? '清空失败');
    } finally {
      setClearBusy(false);
    }
  }

  function openNew() {
    setForm({ title: '', body: '', bodyZh: '', category: activeCat === 'all' ? '通用' : activeCat });
    setEditing('new');
  }
  function openEdit(t: ChatTemplate) {
    setForm({
      title: t.title,
      body: t.body,
      bodyZh: t.bodyZh ?? (t.title !== t.body ? t.title : ''),
      category: t.category,
    });
    setEditing(t);
  }

  async function save() {
    if (!form.title.trim() || (!form.body.trim() && !form.bodyZh.trim())) return;
    try {
      if (editing === 'new') await post('/templates', { ...form, body: form.body || form.bodyZh });
      else if (editing) await patch(`/templates/${editing.id}`, { ...form, body: form.body || form.bodyZh });
      setEditing(null);
      await onRefresh();
      onToast('ok', '话术已保存');
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  async function remove(t: ChatTemplate) {
    if (!window.confirm(`删除话术「${t.title}」？`)) return;
    try {
      await del(`/templates/${t.id}`);
      await onRefresh();
    } catch (e: any) {
      onToast('err', e.message);
    }
  }

  const cats = templateCategories(ownerVisible);
  const filtered = filterTemplates(ownerVisible, query, activeCat);
  const groups = groupTemplates(filtered);
  const searching = query.trim().length > 0;

  return (
    <div className="list-wrap tpl-page">
      <header className="list-head">
        <div className="list-title">
          <h1>话术</h1>
          <span className="brand-sub">{ownerVisible.length} 条 · {cats.length} 个分组</span>
        </div>
        {isStaff ? (
          <button className="icon-btn" onClick={openNew} title="新增话术（会同步给管理员）" disabled={!staffTemplatesSync}>
            <IconPlus />
          </button>
        ) : (
          <div className="card-actions">
            <button
              className="icon-btn"
              onClick={() => importFileRef.current?.click()}
              disabled={importBusy}
              title="导入话术（JSON）；导入到下方选择的分组"
            >
              <IconUpload />
            </button>
            <button className="icon-btn" onClick={() => void exportTemplates()} title="导出当前分组的话术（JSON）" disabled={templates.length === 0}>
              <IconDownload />
            </button>
            <button
              className="icon-btn"
              onClick={() => void clearAll()}
              disabled={clearBusy || templates.length === 0}
              title="清空全部话术（可重新导入备份）"
            >
              <IconTrash />
            </button>
            <button className="icon-btn" onClick={openNew} title="新增话术">
              <IconPlus />
            </button>
          </div>
        )}
      </header>
      {isStaff && !staffTemplatesSync && (
        <div className="notice">管理员未开启话术同步，暂时只能查看和使用话术；如需添加请联系管理员。</div>
      )}
      <input
        ref={importFileRef}
        type="file"
        accept=".json,application/json"
        hidden
        onChange={(e) => void importBackup(e)}
      />
      {!isStaff && templates.length > 0 && (
        <div className="kv contact-tools">
          <span>导入到</span>
          <select className="input input-inline" value={importTarget} onChange={(e) => setImportTarget(e.target.value)} aria-label="导入目标分组">
            <option value="admin">管理员的话术</option>
            {owners.filter((o) => o.owner !== 'admin').map((o) => (
              <option key={o.owner} value={o.owner}>{o.name}</option>
            ))}
          </select>
          <button className="btn-mini" disabled={syncBusy} onClick={() => void toggleSync()}>
            员工话术同步：{staffTemplatesSync ? '开' : '关'}
          </button>
        </div>
      )}
      {!isStaff && owners.length > 1 && (
        <div className="chips tpl-chips">
          <button className={`chip${ownerFilter === 'all' ? ' on' : ''}`} onClick={() => setOwnerFilter('all')}>
            全部分组 <span className="chip-count">{templates.length}</span>
          </button>
          {owners.map((o) => (
            <button key={o.owner} className={`chip${ownerFilter === o.owner ? ' on' : ''}`} onClick={() => setOwnerFilter(o.owner)}>
              {o.name} <span className="chip-count">{ownerCount(o.owner)}</span>
            </button>
          ))}
        </div>
      )}

      {templates.length > 0 && (
        <>
          <div className="search">
            <IconSearch size={16} />
            <input
              value={query}
              onChange={(e) => { setQuery(e.target.value); setActiveCat('all'); }}
              placeholder="搜索全部话术（中文 / English，支持模糊匹配）"
            />
            {query && (
              <button className="icon-btn tiny" onClick={() => setQuery('')} title="清除搜索">
                ✕
              </button>
            )}
          </div>
          {/* 插件式标签分组页：全部 + 每个导入的标签分组（带条数） */}
          <div className="chips tpl-chips">
            <button
              className={`chip${activeCat === 'all' ? ' on' : ''}`}
              onClick={() => { setActiveCat('all'); setQuery(''); }}
            >
              全部 <span className="chip-count">{templates.length}</span>
            </button>
            {cats.map((c) => (
              <button
                key={c.name}
                className={`chip${activeCat === c.name && !searching ? ' on' : ''}`}
                onClick={() => { setActiveCat(c.name); setQuery(''); }}
              >
                {categoryLabel(c.name)} <span className="chip-count">{c.count}</span>
              </button>
            ))}
          </div>
        </>
      )}

      {importBusy && <p className="muted center" style={{ padding: 10 }}>正在导入…</p>}
      {searching && (
        <p className="muted tpl-hint">找到 {filtered.length} 条与「{query.trim()}」匹配的话术（跨全部分组）</p>
      )}

      <div className="tpl-list tpl-scroll">
        {groups.map((group) => (
          <div key={group.name} className="tpl-section">
            <h4 className="tpl-cat">{categoryLabel(group.name)} <span className="chip-count">{group.items.length}</span></h4>
            {group.items.map((t, index) => (
              <div key={t.id} className="tpl-card">
                <div className="tpl-card-head">
                  <strong>{index + 1}. {templateHeading(t)}</strong>
                  <div className="tpl-card-actions">
                    {!isStaff && owners.length > 1 && (
                      <span className="badge-soft" title="该话术属于此分组">{t.ownerName || '管理员'}</span>
                    )}
                    <button
                      className="icon-btn"
                      title="复制英文（发送用）"
                      onClick={async () => {
                        const copied = await copyToClipboard(t.body);
                        onToast(copied ? 'ok' : 'err', copied ? '已复制英文内容' : '复制失败，请长按选择文字复制');
                      }}
                    >
                      <IconCopy size={16} />
                    </button>
                    {(isStaff ? (t.owner || 'admin') !== 'admin' : true) && (
                      <>
                        <button className="icon-btn" title="编辑" onClick={() => openEdit(t)}>
                          <IconEdit size={16} />
                        </button>
                        <button className="icon-btn" title="删除" onClick={() => remove(t)}>
                          <IconTrash size={16} />
                        </button>
                      </>
                    )}
                  </div>
                </div>
                {/* 与 WhatsApp 插件一致：英文原文为主（发送用），中文翻译为辅（灰色小字）。
                    中文对照与标题相同时只显示一遍，避免出现两遍中文。 */}
                <p className="tpl-en">{t.body}</p>
                {showZhLine(t) ? <p className="tpl-zh">{t.bodyZh}</p> : null}
              </div>
            ))}
          </div>
        ))}
        {templates.length === 0 && (
          <p className="muted center">还没有话术，点右上角 + 新增，或点 ⬆ 导入扩展备份</p>
        )}
        {templates.length > 0 && filtered.length === 0 && (
          <p className="muted center">没有匹配的话术，换个关键词试试</p>
        )}
      </div>

      <Sheet open={editing !== null} title={editing === 'new' ? '新增话术' : '编辑话术'} onClose={() => setEditing(null)}>
        <div className="form">
          <Field label="标题">
            <input className="input" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
          </Field>
          <Field label="分类（标签分组）" hint="从现有分组选择，或选「新建分组…」创建一个。">
            <select
              className="input"
              value={form.category}
              onChange={(e) => {
                if (e.target.value === '__new__') {
                  const name = window.prompt('新分组名称（最多 24 字）');
                  if (name && name.trim()) setForm({ ...form, category: name.trim().slice(0, 24) });
                  return;
                }
                setForm({ ...form, category: e.target.value });
              }}
            >
              {(form.category && !cats.some((c) => c.name === form.category) ? [{ name: form.category, count: 0 }, ...cats] : cats).map((c) => (
                <option key={c.name} value={c.name}>{c.name}{c.count > 0 ? `（${c.count}）` : ''}</option>
              ))}
              <option value="__new__">＋ 新建分组…</option>
            </select>
          </Field>
          <Field label="English（发送用）">
            <textarea className="input textarea" rows={5} value={form.body} onChange={(e) => setForm({ ...form, body: e.target.value })} placeholder="English original…" />
          </Field>
          <Field label="中文对照（仅显示，不发送）">
            <textarea className="input textarea" rows={4} value={form.bodyZh} onChange={(e) => setForm({ ...form, bodyZh: e.target.value })} placeholder="中文翻译…" />
          </Field>
          <button className="btn btn-primary btn-block" onClick={save}>保存</button>
        </div>
      </Sheet>
    </div>
  );
}
