// 端到端冒烟测试（仅用于本地 wrangler dev，会写入测试数据）。
// 用法：BASE=http://127.0.0.1:8787 USER=dev PASS=devpass1234 node scripts/smoke-test.mjs
const BASE = process.env.BASE ?? 'http://127.0.0.1:8787';
const USER = process.env.SMOKE_USER ?? 'dev';
const PASS = process.env.SMOKE_PASS ?? 'devpass1234';

let cookie = '';
let failed = 0;
const check = (cond, label, extra) => {
  if (cond) console.log(`  ✓ ${label}`);
  else {
    failed++;
    console.log(`  ✗ ${label}`, extra === undefined ? '' : JSON.stringify(extra).slice(0, 800));
  }
};

async function api(method, path, body, headers = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { cookie, ...(body && !(body instanceof Uint8Array) ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body instanceof Uint8Array ? body : body ? JSON.stringify(body) : undefined,
  });
  const sc = res.headers.get('set-cookie');
  if (sc) cookie = sc.split(';')[0];
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

let rpcId = 0;
async function mcp(token, method, params) {
  const res = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
  const json = await res.json();
  return { status: res.status, json };
}
const toolJson = (r) => {
  const c = r.json.result?.content ?? [];
  const last = c[c.length - 1]?.text ?? '';
  try {
    return JSON.parse(last);
  } catch {
    return last;
  }
};
const call = (token, name, args) => mcp(token, 'tools/call', { name, arguments: args });

console.log('— 健康检查与登录');
check((await api('GET', '/healthz')).json.ok, 'healthz');
check((await api('GET', '/api/overview')).status === 401, '未登录访问被拒');
check((await api('POST', '/api/auth/login', { username: USER, password: 'wrong' })).status === 401, '错误密码被拒');
check((await api('POST', '/api/auth/login', { username: USER, password: PASS })).status === 200, '登录成功');
check((await api('GET', '/api/auth/me')).json.ok, '/auth/me');

console.log('— 期刊与词表');
const journals = (await api('GET', '/api/journals')).json;
check(Array.isArray(journals) && journals.length >= 45, `预置期刊 ${journals.length}`);
const terms = (await api('GET', '/api/taxonomy')).json;
check(terms.length >= 40, `预置词条 ${terms.length}`);

console.log('— 上传论文');
const sha = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('');
const created = await api('POST', '/api/papers', {
  sha256: sha,
  title: '冒烟测试：结构压力与单元层次认知',
  authors: [{ name: '张三', affiliation: '某大学' }],
  journal_id: 'jn_zh_001',
  pub_year: 2024,
  file_size: 1234,
  page_count: 3,
  printed_page_offset: 44,
  keywords: ['新古典现实主义'],
});
check(created.status === 200, '创建论文', created.json);
const pid = created.json.id;
check((await api('POST', '/api/papers', { sha256: sha, title: 'x', file_size: 1, page_count: 1 })).status === 409, '重复文件被拒');
const pdfBytes = new TextEncoder().encode('%PDF-1.4 smoke');
check((await api('PUT', `/api/papers/${pid}/file`, pdfBytes, { 'content-type': 'application/pdf' })).status === 200, '上传 PDF 到 R2');
const pages = await api('PUT', `/api/papers/${pid}/pages`, {
  pages: [
    { pdf_page: 1, body_text: '内容提要 本文试图解释为什么结构压力相似的国家却作出截然不同的战略选择。', footnote_text: '本文系国家社科基金项目的阶段性成果。' },
    { pdf_page: 2, body_text: '一、问题的提出 既有解释虽触及单元层次认知变量，却未能廓清其传导机制。' },
    { pdf_page: 3, body_text: '三、结论 这一因果链条的闭合依赖于国内动员能力。', quality: 'garbled' },
  ],
});
check(pages.status === 200, '写入分页文本');
const detail = (await api('GET', `/api/papers/${pid}`)).json;
check(detail.paper.status === 'text_ready', `状态 text_ready（${detail.paper.status}）`);
const pg = (await api('GET', `/api/papers/${pid}/pages?from=1&to=3`)).json;
check(pg[0]?.printed_page === '45', `印刷页码换算（${pg[0]?.printed_page}）`);
const pdf = await fetch(`${BASE}/api/papers/${pid}/pdf`, { headers: { cookie } });
check(pdf.status === 200 && (await pdf.text()).startsWith('%PDF'), '下载 PDF');

console.log('— 检索');
const s1 = (await api('GET', `/api/search?q=${encodeURIComponent('传导机制')}`)).json;
check(s1.mode === 'fts' && s1.hits.length >= 1, `FTS 检索（${s1.mode}, ${s1.hits.length}）`, s1);
const s2 = (await api('GET', `/api/search?q=${encodeURIComponent('结构')}`)).json;
check(s2.mode === 'like' && s2.hits.length >= 1, `短词 LIKE 检索（${s2.mode}, ${s2.hits.length}）`, s2);

console.log('— 令牌与 MCP');
const tok = (await api('POST', '/api/tokens', { name: 'smoke' })).json;
check(tok.token?.startsWith('em_'), '创建令牌');
const unauth = await fetch(`${BASE}/mcp`, { method: 'POST', body: '{}' });
check(unauth.status === 401 && unauth.headers.get('www-authenticate'), 'MCP 无令牌 401');
const init = await mcp(tok.token, 'initialize', {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'smoke', version: '0' },
});
check(init.json.result?.serverInfo?.name === 'essaymaster', 'initialize', init.json);
const list = await mcp(tok.token, 'tools/list', {});
const names = (list.json.result?.tools ?? []).map((t) => t.name);
check(names.length === 14, `tools/list（${names.length}）: ${names.join(', ')}`, list.json);

const ss = toolJson(await call(tok.token, 'start_session', { goal: '冒烟测试', model: 'smoke-model' }));
check(ss.session_id, 'start_session');
const ov = toolJson(await call(tok.token, 'corpus_overview', {}));
check(ov.totals?.total_papers >= 1, 'corpus_overview');
const lp = toolJson(await call(tok.token, 'list_papers', { journal: '《世界经济与政治》', status: 'text_ready' }));
check(lp.items?.some((p) => p.id === pid), 'list_papers 按期刊名筛选');
const guide = await call(tok.token, 'get_reading_guide', { stage: 'triage' });
check(guide.json.result?.content?.[0]?.text?.includes('分拣'), 'get_reading_guide');
const rp = toolJson(await call(tok.token, 'read_paper_pages', { paper_id: pid, from: 1, to: 20 }));
check(rp.pages?.length === 3 && rp.unreliable_pages?.[0] === '3(garbled)', 'read_paper_pages', rp);
const bad = await call(tok.token, 'save_triage', {
  paper_id: pid,
  section_outline: [{ heading: '一、问题的提出', pdf_page_start: 2, pdf_page_end: 9 }],
});
check(bad.json.result?.isError, 'save_triage 拒绝越界页码');
const badJ = await call(tok.token, 'save_triage', { paper_id: pid, journal_name: '不存在的期刊' });
check(badJ.json.result?.isError, 'save_triage 拒绝未知期刊');
const st = await call(tok.token, 'save_triage', {
  paper_id: pid,
  journal_name: '外交评论',
  bibliographic: { issue: '5', page_start: '45', page_end: '47' },
  core_question: '为什么结构压力相似的国家却作出不同战略选择？',
  core_argument: '单元层次认知变量经由国内动员能力传导。',
  section_outline: [
    { heading: '一、问题的提出', section_type: 'introduction', pdf_page_start: 2, pdf_page_end: 2 },
    { heading: '三、结论', section_type: 'conclusion', pdf_page_start: 3, pdf_page_end: 3 },
  ],
  model: 'smoke-model',
  session_id: ss.session_id,
});
const stj = toolJson(st);
check(!st.json.result?.isError && stj.status === 'triaged', 'save_triage', st.json);
check(stj.bibliographic_changes?.journal_id?.after === 'jn_zh_002', '题录变化被报告');
const tg = toolJson(
  await call(tok.token, 'tag_paper', {
    paper_id: pid,
    tags: [
      { facet: 'paradigm', name: '新古典现实主义' },
      { facet: 'subfield', name: '国际安全' },
      { facet: 'methodology', name: '不存在的方法' },
    ],
  }),
);
check(tg.added === 2 && tg.problems?.length === 1, 'tag_paper（2 成功 1 拒绝）', tg);
const pt = toolJson(await call(tok.token, 'propose_term', { facet: 'methodology', name: '冒烟方法', description: '测试', reason: '测试' }));
check(pt.status === 'proposed', 'propose_term');
const tx = toolJson(await call(tok.token, 'get_taxonomy', { facet: 'methodology', include_proposed: true }));
check(JSON.stringify(tx).includes('冒烟方法'), 'get_taxonomy 含提议词条');
const nt = toolJson(await call(tok.token, 'add_note', { target_type: 'paper', target_id: pid, author: 'user', kind: 'opinion', content: '这篇的机制部分值得细读', session_id: ss.session_id }));
check(nt.id, 'add_note');
const sf = toolJson(await call(tok.token, 'search_fulltext', { query: '因果链条', journal: '外交评论' }));
check(sf.hits?.length === 1 && sf.hits[0].printed_page === '47', 'search_fulltext 按期刊', sf);
const dos = toolJson(await call(tok.token, 'get_paper_dossier', { paper_id: pid }));
check(dos.analysis?.review_status === 'draft' && dos.tags?.length === 2 && dos.notes?.length === 1, 'get_paper_dossier', dos);
const lj = toolJson(await call(tok.token, 'list_journals', { only_with_papers: true }));
check(lj.length >= 1, 'list_journals');

console.log('— 审核保护');
check((await api('POST', `/api/papers/${pid}/review`, { status: 'approved' })).status === 200, '用户认可分析');
const blocked = await call(tok.token, 'save_triage', { paper_id: pid, core_question: '改写' });
check(blocked.json.result?.isError, '已认可的分析不被静默覆盖');
const es = toolJson(await call(tok.token, 'end_session', { session_id: ss.session_id, summary: '测试完成', open_questions: '下一步读理论部分' }));
check(es.ended, 'end_session');
const ss2 = toolJson(await call(tok.token, 'start_session', { goal: '第二次' }));
check(ss2.last_session?.open_questions === '下一步读理论部分', '新会话接续遗留问题');
const sess = (await api('GET', '/api/sessions')).json;
check(sess.find((x) => x.id === ss.session_id)?.paper_ids?.includes(pid), '会话自动记录论文');
const act = (await api('GET', '/api/activity?limit=100')).json;
check((act.items ?? act).some((x) => x.client === 'smoke' && x.model === 'smoke-model'), '活动日志记录客户端与模型');

console.log('— 清理');
check((await api('DELETE', `/api/papers/${pid}`)).status === 200, '删除论文');
await api('DELETE', `/api/tokens/${tok.id}`);
const revoked = await mcp(tok.token, 'tools/list', {});
check(revoked.status === 401, '吊销后令牌失效');
const proposed = (await api('GET', '/api/taxonomy?facet=methodology')).json.find((t) => t.name === '冒烟方法');
if (proposed) await api('PATCH', `/api/taxonomy/${proposed.id}`, { status: 'deprecated' });

console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
process.exit(failed ? 1 : 0);
