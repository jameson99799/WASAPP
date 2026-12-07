import { useState } from 'react';
import { del, patch, post } from '../api';
import type { ChatTemplate } from '../types';
import { Field, IconCopy, IconEdit, IconPlus, IconTrash, Sheet } from './ui';

interface Props {
  templates: ChatTemplate[];
  onRefresh: () => Promise<void> | void;
  onToast: (kind: 'ok' | 'err', text: string) => void;
}

export function Templates({ templates, onRefresh, onToast }: Props) {
  const [editing, setEditing] = useState<ChatTemplate | 'new' | null>(null);
  const [form, setForm] = useState({ title: '', body: '', category: '通用' });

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
        <button className="icon-btn" onClick={openNew} title="新增话术">
          <IconPlus />
        </button>
      </header>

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
