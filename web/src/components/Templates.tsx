import { useRef, useState } from 'react';
import { del, patch, post } from '../api';
import type { ChatTemplate } from '../types';
import { Field, IconCopy, IconEdit, IconPlus, IconTrash, IconUpload, Sheet } from './ui';

interface Props {
  templates: ChatTemplate[];
  onRefresh: () => Promise<void> | void;
  onToast: (kind: 'ok' | 'err', text: string) => void;
}

export function Templates({ templates, onRefresh, onToast }: Props) {
  const [editing, setEditing] = useState<ChatTemplate | 'new' | null>(null);
  const [form, setForm] = useState({ title: '', body: '', category: '通用' });
  const importFileRef = useRef<HTMLInputElement>(null);
  const [importBusy, setImportBusy] = useState(false);

  /** 从浏览器扩展的备份 JSON（whatsapp_assistant_backup_*.json）导入话术。 */
  async function importBackup(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setImportBusy(true);
    try {
      const text = await file.text();
      const payload = JSON.parse(text);
      const res = await post<{ imported: number; skipped: number; total: number }>('/templates/import', payload);
      await onRefresh();
      onToast(res.imported > 0 ? 'ok' : 'err', `导入完成：新增 ${res.imported} 条，跳过重复 ${res.skipped} 条`);
    } catch (e: any) {
      onToast('err', e?.message ?? '导入失败（请确认选择的是扩展备份 JSON 文件）');
    } finally {
      setImportBusy(false);
    }
  }

  function openNew() {
    setForm({ title: '', body: '', category: '通用' });
    setEditing('new');
  }

  function openEdit(t: ChatTemplate) {
    setForm({ title: t.title, body: t.body, category: t.category });
    setEditing(t);
  }

  async function save() {
    if (!form.title.trim() || !form.body.trim()) return;
    try {
      if (editing === 'new') await post('/templates', form);
      else if (editing) await patch(`/templates/${editing.id}`, form);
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

  const categories = Array.from(new Set(templates.map((t) => t.category)));

  return (
    <div className="list-wrap tpl-page">
      <header className="list-head">
        <div className="list-title">
          <h1>话术</h1>
          <span className="brand-sub">常用回复模板</span>
        </div>
        <button className="icon-btn" onClick={() => importFileRef.current?.click()} title="从浏览器扩展备份 JSON 导入话术（只导入话术，忽略其他内容）">
          <IconUpload />
        </button>
        <button className="icon-btn" onClick={openNew} title="新增话术">
          <IconPlus />
        </button>
      </header>
      <input
        ref={importFileRef}
        type="file"
        accept=".json,application/json"
        hidden
        onChange={(e) => void importBackup(e)}
      />
      {importBusy && <p className="muted center" style={{ padding: 10 }}>正在导入…</p>}

      <div className="tpl-list tpl-scroll">
      {categories.map((cat) => (
        <div key={cat} className="tpl-section">
          <h4 className="tpl-cat">{cat}</h4>
          {templates.filter((t) => t.category === cat).map((t) => (
            <div key={t.id} className="tpl-card">
              <div className="tpl-card-head">
                <strong>{t.title}</strong>
                <div className="tpl-card-actions">
                  <button
                    className="icon-btn"
                    title="复制"
                    onClick={async () => {
                      await navigator.clipboard.writeText(t.body).catch(() => {});
                      onToast('ok', '已复制');
                    }}
                  >
                    <IconCopy size={16} />
                  </button>
                  <button className="icon-btn" title="编辑" onClick={() => openEdit(t)}>
                    <IconEdit size={16} />
                  </button>
                  <button className="icon-btn" title="删除" onClick={() => remove(t)}>
                    <IconTrash size={16} />
                  </button>
                </div>
              </div>
              <p>{t.body}</p>
            </div>
          ))}
        </div>
      ))}
      {templates.length === 0 && <p className="muted center">还没有话术，点右上角 + 新增</p>}
      </div>

      <Sheet open={editing !== null} title={editing === 'new' ? '新增话术' : '编辑话术'} onClose={() => setEditing(null)}>
        <div className="form">
          <Field label="标题">
            <input className="input" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
          </Field>
          <Field label="分类">
            <input className="input" value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })} />
          </Field>
          <Field label="内容">
            <textarea className="input textarea" rows={6} value={form.body} onChange={(e) => setForm({ ...form, body: e.target.value })} />
          </Field>
          <button className="btn btn-primary btn-block" onClick={save}>保存</button>
        </div>
      </Sheet>
    </div>
  );
}
