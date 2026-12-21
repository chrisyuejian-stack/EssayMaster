import { useState } from 'preact/hooks';
import { api, ApiError } from '../api';
import { inputValue } from '../components/ui';

export function Login({ onLogin }: { onLogin: () => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.post('/auth/login', { username, password });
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
        <input placeholder="用户名" autocomplete="username" value={username} onInput={(e) => setUsername(inputValue(e))} />
        <input
          placeholder="密码"
          type="password"
          autocomplete="current-password"
          value={password}
          onInput={(e) => setPassword(inputValue(e))}
        />
        {error && <div class="error small">{error}</div>}
        <button class="primary" type="submit" disabled={busy || !username || !password}>
          {busy ? '登录中…' : '登录'}
        </button>
      </form>
    </div>
  );
}
