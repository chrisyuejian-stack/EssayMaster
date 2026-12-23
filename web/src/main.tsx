import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { api, setUnauthorizedHandler } from './api';
import { navigate, useRoute } from './components/ui';
import { Activity } from './pages/Activity';
import { Dashboard } from './pages/Dashboard';
import { Journals } from './pages/Journals';
import { Login } from './pages/Login';
import { PaperDetail } from './pages/PaperDetail';
import { Papers } from './pages/Papers';
import { ProjectDetail } from './pages/ProjectDetail';
import { Projects } from './pages/Projects';
import { Search } from './pages/Search';
import { Settings } from './pages/Settings';
import { Sources } from './pages/Sources';
import { StyleRules } from './pages/StyleRules';
import { Taxonomy } from './pages/Taxonomy';
import { Upload } from './pages/Upload';
import './styles.css';

const NAV: [string, string][] = [
  ['/', '总览'],
  ['/upload', '上传论文'],
  ['/papers', '论文库'],
  ['/projects', '写作项目'],
  ['/style-rules', '行文规则'],
  ['/search', '全文检索'],
  ['/journals', '期刊'],
  ['/sources', '信源与引源'],
  ['/taxonomy', '词表'],
  ['/activity', '活动日志'],
  ['/settings', '设置与连接'],
];

function App() {
  const [authed, setAuthed] = useState<boolean | null>(null);
  const route = useRoute();

  useEffect(() => {
    setUnauthorizedHandler(() => setAuthed(false));
    api
      .get('/auth/me')
      .then(() => setAuthed(true))
      .catch(() => setAuthed(false));
  }, []);

  if (authed === null) return <div class="main muted">加载中…</div>;
  if (!authed) return <Login onLogin={() => setAuthed(true)} />;

  const { path, query } = route;
  let page;
  const paperMatch = path.match(/^\/papers\/([^/]+)$/);
  const projectMatch = path.match(/^\/projects\/([^/]+)$/);
  if (path === '/') page = <Dashboard />;
  else if (path === '/upload') page = <Upload />;
  else if (paperMatch) page = <PaperDetail id={paperMatch[1]!} query={query} />;
  else if (path === '/papers') page = <Papers query={query} />;
  else if (projectMatch) page = <ProjectDetail id={projectMatch[1]!} />;
  else if (path === '/projects') page = <Projects />;
  else if (path === '/style-rules') page = <StyleRules />;
  else if (path === '/search') page = <Search query={query} />;
  else if (path === '/journals') page = <Journals />;
  else if (path === '/sources') page = <Sources />;
  else if (path === '/taxonomy') page = <Taxonomy />;
  else if (path === '/activity') page = <Activity />;
  else if (path === '/settings') page = <Settings />;
  else page = <div>页面不存在</div>;

  const logout = async () => {
    await api.post('/auth/logout');
    setAuthed(false);
    navigate('/');
  };

  const navActive = (href: string) => (href === '/' ? path === '/' : path.startsWith(href));

  return (
    <div class="layout">
      <nav class="sidebar">
        <div class="brand">
          EssayMaster
          <small>国关论文库 · MCP</small>
        </div>
        {NAV.map(([href, label]) => (
          <a key={href} href={`#${href}`} class={navActive(href) ? 'active' : ''}>
            {label}
          </a>
        ))}
        <button class="logout" onClick={logout}>
          退出登录
        </button>
      </nav>
      <nav class="mobile-nav">
        <span class="brand">EssayMaster</span>
        {NAV.map(([href, label]) => (
          <a key={href} href={`#${href}`} class={navActive(href) ? 'active' : ''}>
            {label}
          </a>
        ))}
        <button class="logout" onClick={logout}>
          退出
        </button>
      </nav>
      <main class="main">{page}</main>
    </div>
  );
}

render(<App />, document.getElementById('app')!);
