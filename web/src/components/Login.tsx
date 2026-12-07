import { useState } from 'react';
import type { FormEvent } from 'react';
import { post, setApiBase, setToken } from '../api';
import { IconChat, IconSpark } from './ui';

export function Login({ onLogin }: { onLogin: () => void }) {
  const [key, setKey] = useState('');
  const [server, setServer] = useState(localStorage.getItem('wa_api_base') ?? '');
  const [showServer, setShowServer] = useState(
    Boolean(localStorage.getItem('wa_api_base')) || location.hostname === 'localhost',
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!key.trim()) return;
    setBusy(true);
    setError('');
    try {
      setApiBase(server.trim());
      const res = await post<{ token: string }>('/auth/login', { key: key.trim() });
      setToken(res.token);
      onLogin();
    } catch (e: any) {
      setError(e.message ?? '登录失败');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login">
      <div className="login-hero">
        <div className="login-logo">
          <IconChat size={34} />
        </div>
        <h1>WA 客服台</h1>
        <p>多账号会话 · AI 翻译 · 自建部署</p>
        <div className="login-features">
          <span><IconSpark size={14} /> 自定义 AI 翻译</span>
          <span>会话实时同步</span>
          <span>数据只在你自己的服务器</span>
        </div>
      </div>
      <form className="login-card" onSubmit={submit}>
        <label className="field">
          <span className="field-label">访问密钥</span>
          <input
            className="input"
            type="password"
            autoFocus
            placeholder="服务端 ACCESS_KEY"
            value={key}
            onChange={(e) => setKey(e.target.value)}
          />
          <span className="field-hint">默认开发密钥：dev-key（在 server/.env 中修改）</span>
        </label>
        <button type="button" className="link-btn" onClick={() => setShowServer((v) => !v)}>
          {showServer ? '隐藏服务器地址' : '服务器地址（APK / 远程访问时填写）'}
        </button>
        {showServer && (
          <label className="field">
            <span className="field-label">服务器地址</span>
            <input
              className="input"
              inputMode="url"
              placeholder="http://192.168.1.10:8787"
              value={server}
              onChange={(e) => setServer(e.target.value)}
            />
            <span className="field-hint">留空 = 与当前页面同源；填服务器地址后保存在本机</span>
          </label>
        )}
        {error && <div className="form-error">{error}</div>}
        <button className="btn btn-primary btn-block" disabled={busy || !key.trim()}>
          {busy ? '验证中…' : '进入工作台'}
        </button>
      </form>
    </div>
  );
}
