import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { post, setApiBase, setToken } from '../api';
import { adoptMediaTicket } from '../mediaTicket';
import { IconChat, IconSpark } from './ui';

// 服务器地址由用户在登录页填写（或构建时用 VITE_DEFAULT_API_BASE 预置），
// 不内置任何真实 IP —— 源码是公开的。
const FALLBACK_SERVER = String((import.meta as any).env?.VITE_DEFAULT_API_BASE ?? '').replace(/\/+$/, '');
const nativeLike =
  typeof location !== 'undefined' &&
  (location.hostname === 'localhost' || location.protocol === 'file:' || location.hostname === '127.0.0.1');

export function Login({ onLogin }: { onLogin: () => void }) {
  const [key, setKey] = useState('');
  const [server, setServer] = useState(
    localStorage.getItem('wa_api_base') ?? (nativeLike ? FALLBACK_SERVER : ''),
  );
  const [showServer, setShowServer] = useState(
    Boolean(localStorage.getItem('wa_api_base')) || nativeLike,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const stored = localStorage.getItem('wa_api_base');
    if (stored) return;
    const base = nativeLike ? FALLBACK_SERVER : '';
    if (!base) return;
    let cancelled = false;
    fetch(`${base}/api/public-config`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!cancelled && data?.serverAddress) setServer(String(data.serverAddress).replace(/\/+$/, ''));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  async function useDefaultServer() {
    localStorage.removeItem('wa_api_base');
    setApiBase('');
    try {
      const res = await fetch(`${FALLBACK_SERVER}/api/public-config`);
      const data = res.ok ? await res.json() : null;
      setServer(String(data?.serverAddress || FALLBACK_SERVER).replace(/\/+$/, ''));
    } catch {
      setServer(FALLBACK_SERVER);
    }
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!key.trim()) return;
    const target = server.trim().replace(/\/+$/, '');
    // Refuse cleartext credentials to public hosts: LAN/loopback HTTP stays
    // supported for self-hosted tests, but a public login must be HTTPS.
    if (/^http:\/\//i.test(target)) {
      try {
        const host = new URL(target).hostname.toLowerCase();
        const local =
          host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]' ||
          /^10\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host) || host.endsWith('.local');
        if (!local) {
          setError('公网服务器地址必须使用 HTTPS（http:// 仅允许本机或局域网地址），否则访问密钥和聊天内容会明文传输');
          return;
        }
      } catch {
        setError('服务器地址格式不正确');
        return;
      }
    }
    setBusy(true);
    setError('');
    try {
      setApiBase(server.trim());
      const res = await post<{ token: string; mediaTicket?: { ticket: string; expiresAt: number }; role?: string; accountId?: string; label?: string }>('/auth/login', { key: key.trim() });
      setToken(res.token);
      if (res.mediaTicket?.ticket) adoptMediaTicket(res.mediaTicket.ticket, Number(res.mediaTicket.expiresAt));
      // The server tells us whether this key was an admin access key or a
      // staff login bound to one WhatsApp account; the UI follows it.
      localStorage.setItem('wa_role', res.role === 'staff' ? 'staff' : 'admin');
      if (res.role === 'staff' && res.accountId) {
        localStorage.setItem('wa_staff_account', res.accountId);
        localStorage.setItem('wa_active_account', res.accountId);
      } else {
        localStorage.removeItem('wa_staff_account');
      }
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
          <span className="field-hint">可在电脑端 设置 → 偏好 → 手机端连接 查看或修改访问密钥</span>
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
            {FALLBACK_SERVER && (
              <button type="button" className="link-btn" onClick={useDefaultServer}>
                使用后台默认地址
              </button>
            )}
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
