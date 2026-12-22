import { useState } from 'preact/hooks';
import { api, ApiError } from '../api';
import { inputValue } from '../components/ui';

export function Login({ onLogin }: { onLogin: () => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPwd, setShowPwd] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: Event) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget as HTMLFormElement);
    const u = String(fd.get('username') ?? username).trim();
    const p = String(fd.get('password') ?? password);
    if (!u || !p) return;
    setBusy(true);
    setError(null);
    try {
      await api.post('/auth/login', { username: u, password: p });
      onLogin();
    } catch (err) {
      setError(err instanceof ApiError ? (err.body.error ?? err.message) : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="login panel">
      <h1>EssayMaster</h1>
      <p class="muted small">国际关系论文资料库 · 个人后台</p>
      <form onSubmit={submit} class="grid" style={{ gap: '10px' }}>
        <input
          name="username"
          placeholder="用户名"
          autocomplete="username"
          autocapitalize="none"
          spellcheck={false}
          value={username}
          onInput={(e) => setUsername(inputValue(e))}
        />
        <div class="row" style={{ gap: '6px' }}>
          <input
            name="password"
            style={{ flex: 1 }}
            placeholder="密码"
            type={(showPwd ? 'text' : 'password') as 'password'}
            autocomplete="current-password"
            autocapitalize="none"
            spellcheck={false}
            value={password}
            onInput={(e) => setPassword(inputValue(e))}
          />
          <button type="button" onClick={() => setShowPwd((v) => !v)} style={{ whiteSpace: 'nowrap' }}>
            {showPwd ? '隐藏' : '显示'}
          </button>
        </div>
        {error && <div class="error small">{error}</div>}
        <button class="primary" type="submit" disabled={busy}>
          {busy ? '登录中…' : '登录'}
        </button>
      </form>
    </div>
  );
}
