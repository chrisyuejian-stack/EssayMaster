// 端到端冒烟测试（仅用于本地 wrangler dev，会写入并清理测试数据）。
// 用法：BASE=http://127.0.0.1:8787 SMOKE_USER=dev SMOKE_PASS=devpass1234 node scripts/smoke-test.mjs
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

const b64url = (bytes) =>
  Buffer.from(bytes)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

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
check((await api('GET', '/healthz')).json.version === '0.9.13', 'healthz 版本 0.9.13');
check((await api('GET', '/api/overview')).status === 401, '未登录访问被拒');
check((await api('POST', '/api/projects/x/relay-diagnose', { raw_markdown: '未登录不得触发半成品接力诊断接口，这段文字足够长以满足最短长度。' })).status === 401, '未登录不得调用接力诊断');
check((await api('GET', '/api/style-exemplars')).status === 401, '未登录不得读取改写正反例原句');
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
    {
      pdf_page: 1,
      body_text: '内容提要 本文试图解释为什么结构压力相似的国家却作出截然不同的战略选择。',
      footnote_text: '① 本文系国家社科基金项目的阶段性成果。需要指出的是，本文并非否认制度约束的独立效用，而是强调其作用受制于安全认知边界。',
    },
    {
      pdf_page: 2,
      body_text: '一、问题的提出 既有解释虽触及体系结构压力与国内政治因素，却未能廓清单元层次认知变量如何经由具体的传导机制塑造国家的战略选择。',
      footnote_text: '',
    },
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

console.log('— OAuth 2.1 动态注册、PKCE 授权与令牌轮换');
const unauth = await fetch(`${BASE}/mcp`, { method: 'POST', body: '{}' });
const wwwAuth = unauth.headers.get('www-authenticate') ?? '';
check(unauth.status === 401 && wwwAuth.includes('resource_metadata='), `MCP 401 返回 RFC 9728 WWW-Authenticate`, wwwAuth);

const prm = await (await fetch(`${BASE}/.well-known/oauth-protected-resource`)).json();
check(prm.resource === `${BASE}/mcp` && prm.authorization_servers?.[0] === BASE, 'RFC 9728 Protected Resource Metadata', prm);
const asm = await (await fetch(`${BASE}/.well-known/oauth-authorization-server`)).json();
check(asm.code_challenge_methods_supported?.includes('S256') && asm.registration_endpoint === `${BASE}/oauth/register`, 'RFC 8414 AS Metadata', asm);

const regRes = await fetch(`${BASE}/oauth/register`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    client_name: 'Claude Web Smoke',
    redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
    token_endpoint_auth_method: 'none',
  }),
});
const reg = await regRes.json();
check(regRes.status === 201 && reg.client_id?.startsWith('emc_'), 'DCR 动态注册客户端', reg);

const codeVerifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
const codeChallenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(codeVerifier)));
const authUrl = `${BASE}/oauth/authorize?client_id=${encodeURIComponent(reg.client_id)}&redirect_uri=${encodeURIComponent('https://claude.ai/api/mcp/auth_callback')}&response_type=code&code_challenge=${encodeURIComponent(codeChallenge)}&code_challenge_method=S256&state=xyz123&scope=mcp`;
const authPageRes = await fetch(authUrl);
const authHtml = await authPageRes.text();
const csrfMatch = authHtml.match(/name="csrf"\s+value="([^"]+)"/);
check(authPageRes.status === 200 && Boolean(csrfMatch?.[1]), 'OAuth 授权页渲染并签发 CSRF');

const formBody = new URLSearchParams({
  client_id: reg.client_id,
  redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
  response_type: 'code',
  code_challenge: codeChallenge,
  code_challenge_method: 'S256',
  state: 'xyz123',
  scope: 'mcp',
  resource: `${BASE}/mcp`,
  csrf: csrfMatch?.[1] ?? '',
  username: USER,
  password: PASS,
  decision: 'approve',
});
const postAuth = await fetch(`${BASE}/oauth/authorize`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: formBody.toString(),
  redirect: 'manual',
});
const loc = postAuth.headers.get('location') ?? '';
const locUrl = loc.startsWith('http') ? new URL(loc) : null;
const authCode = locUrl?.searchParams.get('code') ?? '';
check(postAuth.status === 302 && authCode.startsWith('emac_') && locUrl?.searchParams.get('state') === 'xyz123', 'OAuth 登录后签发授权码', loc);

const badPkce = await fetch(`${BASE}/oauth/token`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    grant_type: 'authorization_code',
    code: authCode,
    client_id: reg.client_id,
    redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
    code_verifier: 'wrong_verifier_123456789012345678901234567890',
  }).toString(),
});
check(badPkce.status === 400, '错误 PKCE code_verifier 被拒');

const tokenRes = await fetch(`${BASE}/oauth/token`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    grant_type: 'authorization_code',
    code: authCode,
    client_id: reg.client_id,
    redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
    code_verifier: codeVerifier,
  }).toString(),
});
const oauthTok = await tokenRes.json();
check(tokenRes.status === 200 && oauthTok.access_token?.startsWith('emo_') && oauthTok.refresh_token?.startsWith('emor_'), 'PKCE S256 换取 OAuth 访问令牌', oauthTok);

const oauthInit = await mcp(oauthTok.access_token, 'initialize', {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'claude-web', version: '1.0' },
});
check(oauthInit.json.result?.serverInfo?.name === 'essaymaster', '使用 OAuth emo_ 令牌调用 /mcp 成功');

const rotRes = await fetch(`${BASE}/oauth/token`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: oauthTok.refresh_token,
    client_id: reg.client_id,
  }).toString(),
});
const rotated = await rotRes.json();
check(rotRes.status === 200 && rotated.access_token && rotated.access_token !== oauthTok.access_token, 'refresh_token 轮换新令牌');
check((await mcp(oauthTok.access_token, 'tools/list', {})).status === 401, '轮换后旧 access_token 立即失效');
check((await mcp(rotated.access_token, 'tools/list', {})).status === 200, '轮换后新 access_token 正常可用');

await fetch(`${BASE}/oauth/revoke`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ token: rotated.access_token }).toString(),
});
check((await mcp(rotated.access_token, 'tools/list', {})).status === 401, 'OAuth /revoke 吊销生效');

console.log('— 静态令牌与 P1+P2+P3 MCP 全流程');
const tok = (await api('POST', '/api/tokens', { name: 'smoke' })).json;
check(tok.token?.startsWith('em_'), '创建静态令牌');
const list = await mcp(tok.token, 'tools/list', {});
const names = (list.json.result?.tools ?? []).map((t) => t.name);
check(
  names.length === 64 &&
    [
      'create_writing_project',
      'get_project_state',
      'build_topic_landscape',
      'check_topic_novelty',
      'import_external_radar',
      'save_project_artifact',
      'review_project_artifact',
      'add_evidence',
      'list_evidence',
      'update_evidence',
      'delete_evidence',
      'get_project_attachment',
      'get_section_brief',
      'update_project_metadata',
      'lint_manuscript',
      'assemble_manuscript',
      'list_trusted_sources',
      'upsert_trusted_source',
      'fetch_external_url',
      'save_project_external_scan',
      'list_project_external_sources',
      'analyze_citation_sources',
      'save_citation_patterns',
      'query_citation_patterns',
      'propose_style_rule',
      'review_style_rule',
      'list_style_rules',
      'get_style_conflict_cases',
      'record_style_adjudication',
      'get_style_guidance',
      'suggest_rewrites',
      'diagnose_relay_manuscript',
      'record_user_revision',
      'curate_style_exemplar',
      'consolidate_style_memory',
      'refresh_style_baselines',
    ].every((n) => names.includes(n)),
  `tools/list（${names.length}）: ${names.join(', ')}`,
  list.json,
);
const promptList = await mcp(tok.token, 'prompts/list', {});
const promptNames = (promptList.json.result?.prompts ?? []).map((p) => p.name);
check(
  promptNames.length === 6 &&
    ['literature-dialogue', 'de-ai-polisher', 'topic-ideation', 'structure-planner', 'mock-reviewer'].every((n) =>
      promptNames.includes(n),
    ),
  `prompts/list（${promptNames.length}）: ${promptNames.join(', ')}`,
  promptList.json,
);
const gotPrompt = await mcp(tok.token, 'prompts/get', {
  name: 'literature-dialogue',
  arguments: { topic: '中等强国对冲分化', target_journal: '外交评论' },
});
check(
  gotPrompt.json.result?.messages?.[0]?.content?.text?.includes('query_theory_matrix'),
  'prompts/get("literature-dialogue")',
);

const ss = toolJson(await call(tok.token, 'start_session', { goal: '冒烟测试', model: 'smoke-model' }));
check(ss.session_id, 'start_session');
const ov = toolJson(await call(tok.token, 'corpus_overview', {}));
check(ov.totals?.total_papers >= 1 && 'total_style_cards' in ov.totals, 'corpus_overview 含 P2 统计');
const lp = toolJson(await call(tok.token, 'list_papers', { journal: '《世界经济与政治》', status: 'text_ready' }));
check(lp.items?.some((p) => p.id === pid), 'list_papers 按期刊名筛选');
const guide = await call(tok.token, 'get_reading_guide', { stage: 'theory' });
check(guide.json.result?.content?.[0]?.text?.includes('因果'), 'get_reading_guide("theory")');
const styleGuide = await call(tok.token, 'get_reading_guide', { stage: 'style' });
check(styleGuide.json.result?.content?.[0]?.text?.includes('去事实化'), 'get_reading_guide("style")');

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

console.log('— P2 理论模型与去事实化文法卡片校验');
const badTheory = await call(tok.token, 'save_theory_model', {
  paper_id: pid,
  label: '越界页码模型',
  paradigm: '新古典现实主义',
  mechanism_chain: [{ step: 'M1', description: '测试', evidence_pages: [99] }],
});
check(badTheory.json.result?.isError, 'save_theory_model 拒绝越界页码');

const savedTheory = await call(tok.token, 'save_theory_model', {
  paper_id: pid,
  label: '结构压力—认知过滤—动员传导模型',
  paradigm: '新古典现实主义',
  literature_critique: '指出既有体系决定论忽视单元层认知与动员中介机制。',
  independent_vars: [{ name: '体系结构压力', description: '外部权力对比变化带来的威胁强度' }],
  mechanism_chain: [
    { step: 'M1：认知变量过滤', description: '战略决策者对外部压力进行威胁评估', evidence_pages: [2] },
    { step: 'M2：国内动员闭合', description: '国内资源汲取能力决定战略调整幅度', evidence_pages: [3] },
  ],
  dependent_var: '国家战略选择分化（制衡/追随/对冲）',
  scope_conditions: '适用于非全面战争状态下的中等强国',
  competing_explanations: [{ explanation: '纯粹结构现实主义', how_ruled_out: '无法解释相同结构压力下的行为分化', evidence_pages: [1, 2] }],
  empirical_cases: [{ case: '菲律宾与越南战略选择比较', period: '2010—2024 年', role: '求异比较案例' }],
  model: 'smoke-model',
  session_id: ss.session_id,
});
const tmJson = toolJson(savedTheory);
check(!savedTheory.json.result?.isError && tmJson.paper_status === 'theory_done', 'save_theory_model 成功推进状态到 theory_done', tmJson);

const scRes = await call(tok.token, 'save_style_cards', {
  paper_id: pid,
  model: 'smoke-model',
  session_id: ss.session_id,
  cards: [
    // 0: 完全合格的正文去事实化卡片
    {
      section_type: 'literature_review',
      rhetorical_move: '肯定前人并指明机制黑箱',
      abstract_skeleton:
        '既有解释虽触及[宏观结构性变量]与[单元政治因素]，却未能廓清[中介认知变量]如何经由[微观传导机制]塑造[国家战略选择]。',
      original_excerpt:
        '既有解释虽触及体系结构压力与国内政治因素，却未能廓清单元层次认知变量如何经由具体的传导机制塑造国家的战略选择。',
      excerpt_pdf_page: 2,
      connectors: ['既有解释虽触及……却未能廓清……', '如何经由……塑造……'],
      usage_notes: '先肯定前人研究触及的宏观变量，再精准切入跨层次传导机制黑箱。',
    },
    // 1: 页下注学术商榷卡片（匹配第 1 页 footnote_text）
    {
      section_type: 'footnote_debate',
      rhetorical_move: '克制型学术商榷脚注',
      abstract_skeleton: '需要指出的是，本文并非否认[竞争性解释变量]的独立效用，而是强调其作用受制于[核心认知边界条件]。',
      original_excerpt: '需要指出的是，本文并非否认制度约束的独立效用，而是强调其作用受制于安全认知边界。',
      excerpt_pdf_page: 1,
      connectors: ['需要指出的是，本文并非否认……的独立效用，而是强调……'],
      usage_notes: '用于核心概念脚注中的防御性限定。',
    },
    // 2: 故意残留案例专名“菲律宾”，应通过但附带 warnings
    {
      section_type: 'conclusion',
      rhetorical_move: '微观因果链条递进',
      abstract_skeleton: '对菲律宾而言，这一因果链条的闭合依赖于[单元层动员能力]。',
      original_excerpt: '这一因果链条的闭合依赖于国内动员能力。',
      excerpt_pdf_page: 3,
      connectors: ['这一因果链条的闭合依赖于……'],
    },
    // 3: 编造的不存在原文，必须被拒绝
    {
      section_type: 'introduction',
      rhetorical_move: '破题悖论引入',
      abstract_skeleton: '面对[相同外部冲击]，为何[行为体]呈现出截然相反的反应？',
      original_excerpt: '面对完全相同的国际体系外部冲击，各国在外交战略上呈现出截然相反的反应。',
      excerpt_pdf_page: 1,
      connectors: ['面对……为何……'],
    },
    // 4: 缺少 [占位符] 的骨架，必须被拒绝
    {
      section_type: 'introduction',
      rhetorical_move: '破题悖论引入',
      abstract_skeleton: '为什么结构压力相似的国家却作出截然不同的战略选择。',
      original_excerpt: '本文试图解释为什么结构压力相似的国家却作出截然不同的战略选择。',
      excerpt_pdf_page: 1,
      connectors: ['为什么……却作出……'],
    },
  ],
});
const scJson = toolJson(scRes);
check(
  !scRes.json.result?.isError &&
    scJson.saved_count === 3 &&
    scJson.failed_count === 2 &&
    scJson.paper_status === 'style_done' &&
    scJson.results?.[1]?.matched_in === 'footnote' &&
    scJson.results?.[2]?.warnings?.length >= 1 &&
    scJson.results?.[3]?.code === 'excerpt_not_found' &&
    scJson.results?.[4]?.code === 'missing_placeholder',
  'save_style_cards 逐字匹配（3 入库含页下注与专名警告 + 2 拦截编造原句/无占位符）',
  scJson,
);

const lsc = toolJson(await call(tok.token, 'list_style_cards', { journal: '外交评论', q: '传导机制' }));
check(lsc.total >= 1 && lsc.search_mode === 'fts', 'list_style_cards FTS5 检索', lsc);
const ltm = toolJson(await call(tok.token, 'list_theory_models', { paradigm: '新古典现实主义', paper_id: pid }));
check(ltm.total === 1, 'list_theory_models 按理论流派检索', ltm);

const dos = toolJson(await call(tok.token, 'get_paper_dossier', { paper_id: pid }));
check(
  dos.theory_models?.length === 1 && dos.style_cards?.length === 3 && dos.paper?.status === 'style_done',
  'get_paper_dossier 完整返回理论模型与文法卡片',
  dos.counts,
);

console.log('— 审核保护与 P3 协同写作支持');
check((await api('POST', `/api/papers/${pid}/review`, { status: 'approved' })).status === 200, '用户认可分拣分析');
check((await api('POST', `/api/theory-models/${tmJson.id}/review`, { status: 'approved' })).status === 200, '用户认可理论模型');
const batchApp = (await api('POST', `/api/papers/${pid}/style-cards/approve-all`, {})).json;
check(
  batchApp.approved === 2 && batchApp.skipped === 1,
  `一键批量认可跳过含专名警告卡片（approved=${batchApp.approved}, skipped=${batchApp.skipped}）`,
  batchApp,
);

// P3：期刊风格档案、理论矩阵、句法卡调取、跨刊对比与引文页码核查
const smokeJournalName = `冒烟测试学刊_${sha.slice(0, 6)}`;
const createdJ = await api('POST', '/api/journals', {
  name_zh: smokeJournalName,
  language: 'zh',
  tier: 'CSSCI',
  journal_group: 'theory',
  citation_style: '页下注每页重新编号',
});
check(createdJ.status === 200, '创建测试期刊用于风格档案版本校验');

const upProf1 = toolJson(
  await call(tok.token, 'update_journal_profile', {
    journal: smokeJournalName,
    based_on_paper_ids: [pid],
    summary: '初版测试档案：偏重微观因果机制与比较案例过程追踪。',
    taboos: '忌空泛对策口号',
    model: 'smoke-model',
    session_id: ss.session_id,
  }),
);
check(upProf1.profile?.version === 1 && upProf1.profile?.is_current === true, 'update_journal_profile 创建 v1 草稿', upProf1);
check(
  (await api('POST', `/api/journal-profiles/${upProf1.profile.id}/review`, { status: 'approved' })).status === 200,
  '后台认可期刊档案 v1',
);
const upProf2 = toolJson(
  await call(tok.token, 'update_journal_profile', {
    journal: smokeJournalName,
    based_on_paper_ids: [pid],
    summary: 'v2 草稿：新增定量混合设计观察。',
    model: 'smoke-model',
  }),
);
check(upProf2.profile?.version === 2 && upProf2.profile?.is_current === false, '已有 approved 档案时 AI 新草稿不覆盖 is_current');
const gotProf = toolJson(await call(tok.token, 'get_journal_profile', { journal: smokeJournalName }));
check(
  gotProf.current_profile?.version === 1 && gotProf.pending_draft?.version === 2,
  'get_journal_profile 同时返回当前生效版与待审新草稿',
);

const qtm = toolJson(await call(tok.token, 'query_theory_matrix', { topic: '结构压力 动员', paradigm: '新古典现实主义' }));
check(qtm.count >= 1 && qtm.items?.[0]?.causal_chain_summary?.includes('体系结构压力'), 'query_theory_matrix 联合召回因果矩阵', qtm);

const fsc = toolJson(
  await call(tok.token, 'fetch_style_cards', {
    journal: '外交评论',
    section_type: 'literature_review',
    limit: 5,
  }),
);
check(fsc.cards?.length >= 1 && fsc.writing_constraints?.length >= 3, 'fetch_style_cards 返回目标期刊句法卡与防抄袭约束', fsc);

const cmpJ = toolJson(await call(tok.token, 'compare_journals', { journals: ['外交评论', smokeJournalName] }));
check(cmpJ.journals?.length === 2, 'compare_journals 跨刊风格与语料对比');

const vc = toolJson(
  await call(tok.token, 'verify_citation', {
    claim_or_query: '需要指出的是，本文并非否认制度约束的独立效用，而是强调其作用受制于安全认知边界。',
    author: '张三',
    target_journal: smokeJournalName,
  }),
);
check(
  vc.hit_count >= 1 &&
    vc.hits?.[0]?.exact_quote_verified === true &&
    vc.hits?.[0]?.matched_in === 'footnote' &&
    vc.hits?.[0]?.printed_page === '45' &&
    vc.hits?.[0]?.formatted_citations?.cssci_footnote?.includes('第45页'),
  'verify_citation 原句逐字核实 + 页下注精确印刷页码格式化',
  vc,
);

const blocked = await call(tok.token, 'save_triage', { paper_id: pid, core_question: '改写' });
check(blocked.json.result?.isError, '已认可的分拣分析不被静默覆盖');
const blockedTm = await call(tok.token, 'save_theory_model', {
  paper_id: pid,
  id: tmJson.id,
  label: '篡改已认可模型',
});
check(blockedTm.json.result?.isError, '已认可的理论模型不被静默覆盖');

console.log('— P4-A 论文产线（立项 → 版图 → 查新）');
const cwp = toolJson(
  await call(tok.token, 'create_writing_project', {
    direction: '中等强国战略对冲的国内政治根源',
    target_journals: ['世界经济与政治'],
    user_quote: '冒烟测试：我想写中等强国战略对冲',
    model: 'smoke-model',
    session_id: ss.session_id,
  }),
);
const wpId = cwp.project?.id;
check(wpId?.startsWith('wp') && cwp.brief?.status === 'draft', 'create_writing_project（立项卡 v1 草稿）', cwp);
const lockedLand = await call(tok.token, 'build_topic_landscape', { project_id: wpId, keywords: ['战略对冲'], model: 'smoke-model' });
check(lockedLand.json.result?.isError, '严格门禁：立项卡未认可时版图被锁', lockedLand.json);
const apvBrief = toolJson(
  await call(tok.token, 'review_project_artifact', {
    artifact_id: cwp.brief?.id,
    decision: 'approve',
    user_confirmation: '可以，就按这个方向',
    model: 'smoke-model',
    session_id: ss.session_id,
  }),
);
check(apvBrief.artifact?.status === 'approved' || apvBrief.status === 'approved', 'review_project_artifact 认可立项卡', apvBrief);

const restTrusted = await api('GET', '/api/sources/trusted');
check(restTrusted.status === 200 && restTrusted.json?.counts?.total >= 50, 'REST GET /api/sources/trusted（三级权威信源白名单）', restTrusted.json?.counts);
const mcpTrusted = toolJson(await call(tok.token, 'list_trusted_sources', { tier: 'tier1_official' }));
check(mcpTrusted.total >= 10, 'MCP list_trusted_sources（一级官方信源）', mcpTrusted.counts);

const blockedBeforeScan = await call(tok.token, 'build_topic_landscape', {
  project_id: wpId,
  keywords: ['战略对冲', '中等强国'],
  model: 'smoke-model',
});
check(blockedBeforeScan.json.result?.isError, '严格门禁：未执行立项近3–5年外部权威扫描时版图被锁', blockedBeforeScan.json);

const extScan = toolJson(
  await call(tok.token, 'save_project_external_scan', {
    project_id: wpId,
    items: [
      {
        title: `CSIS Southeast Asia Hedging Report ${sha.slice(0, 6)}`,
        url: `https://www.csis.org/analysis/southeast-asia-hedging-${sha.slice(0, 6)}`,
        authors_or_org: 'CSIS',
        pub_year: 2025,
        summary: '系统梳理近三年东南亚中等强国在防务与产业链上的双重对冲态势。',
        upstream_citations: [
          {
            title: 'ASEAN Indo-Pacific Outlook Implementation Statement 2024',
            outlet_or_org: 'ASEAN Secretariat',
            channel_type: 'intl_org',
            how_used: '直接援引东盟官方声明界定制度对冲底线。',
          },
        ],
      },
      {
        title: `中等强国战略对冲的国内政治联盟机制研究 ${sha.slice(0, 6)}`,
        url: `https://kns.cnki.net/kcms2/article/abstract?v=${sha.slice(0, 8)}`,
        authors_or_org: '中国知网（CNKI）',
        pub_year: 2025,
        summary: '受限于 CNKI 付费墙仅获取题录与摘要。',
      },
    ],
    model: 'smoke-model',
    session_id: ss.session_id,
  }),
);
check(
  extScan.saved_count === 2 && extScan.paywall_count_added === 1 && extScan.learned_patterns_count === 1,
  'save_project_external_scan（付费墙边界识别 + 顺藤摸瓜沉淀上游引源偏好）',
  extScan,
);

const citAnalysis = toolJson(await call(tok.token, 'analyze_citation_sources', { paper_id: pid }));
check(typeof citAnalysis.empirical?.total_footnotes === 'number', 'analyze_citation_sources（单篇页下注引源实测）', citAnalysis.empirical);

const land = toolJson(
  await call(tok.token, 'build_topic_landscape', { project_id: wpId, keywords: ['战略对冲', '中等强国', '国内动员'], model: 'smoke-model', session_id: ss.session_id }),
);
check(
  land.artifact_id && land.landscape?.gap_signals?.length === 7 && land.landscape?.external_scan?.paywall_needed_count === 1,
  'build_topic_landscape（七类缺口信号 + 外部权威摸底与付费墙待补清单）',
  land,
);
const radarText = `RT Journal Article\nT1 中等强国对冲战略的国内政治逻辑${sha.slice(0, 6)}\nA1 张三\nJF 外交评论\nYR 2023\nK1 中等强国;对冲\n\nRT Journal Article\nT1 东南亚国家的大国平衡外交${sha.slice(0, 6)}\nA1 李四\nJF 国际政治科学\nYR 2022\n`;
const rad = toolJson(await call(tok.token, 'import_external_radar', { text: radarText, project_id: wpId, model: 'smoke-model' }));
check(rad.inserted === 2 && rad.format_detected === 'refworks', 'import_external_radar（RefWorks 识别 + 入雷达）', rad);
const nov = toolJson(
  await call(tok.token, 'check_topic_novelty', {
    title: '中等强国对冲战略的国内政治逻辑',
    puzzle: '为什么体系压力相近的中等强国对冲强度不同？',
    keywords: ['中等强国', '对冲'],
    project_id: wpId,
  }),
);
check(nov.verdict && nov.closest_radar?.[0]?.similarity > 0, `check_topic_novelty（${nov.verdict_label}）`, nov);
const pst = toolJson(await call(tok.token, 'get_project_state', { project_id: wpId }));
check(pst.next_step && pst.radar_item_count === 2, 'get_project_state（next_step + 雷达计数）', pst);
const pGuide = await call(tok.token, 'get_reading_guide', { stage: 'project' });
check(pGuide.json.result?.content?.[0]?.text?.includes('门禁'), 'get_reading_guide("project")');
const restProj = await api('GET', `/api/projects/${wpId}`);
check(restProj.status === 200 && restProj.json?.project?.id === wpId, 'REST GET /api/projects/:id', restProj.json);

console.log('— P4-B 论文产线（证据台账 → 外部附件 → 分节简报 → 分节成文）');
const dGuide = await call(tok.token, 'get_reading_guide', { stage: 'project_drafting' });
check(dGuide.json.result?.content?.[0]?.text?.includes('证据台账'), 'get_reading_guide("project_drafting")');

const savedOutline = toolJson(
  await call(tok.token, 'save_project_artifact', {
    project_id: wpId,
    kind: 'outline',
    skip_gate_reason: '冒烟测试直达 S4 结构阶段',
    content_md: '# 期刊化结构\n\n一、问题的提出\n二、理论机制\n三、结论',
    content_json: {
      target_journal: '世界经济与政治',
      total_word_budget: 1500,
      sections: [
        {
          section_key: 's1_intro',
          heading: '一、问题的提出',
          section_type: 'introduction',
          purpose: '引出经验困惑并界定理论缺口',
          moves: ['肯定前人并指明机制黑箱'],
          word_budget: 500,
          evidence_slots: ['对冲政策统计表'],
          citation_slots: ['认知传导代表文献'],
        },
        {
          section_key: 's2_mech',
          heading: '二、理论机制',
          section_type: 'theory_framework',
          purpose: '展开因果传导',
          moves: ['微观因果链条递进'],
          word_budget: 500,
          evidence_slots: [],
          citation_slots: [],
        },
        {
          section_key: 's3_conc',
          heading: '三、结论',
          section_type: 'conclusion',
          purpose: '提炼理论贡献',
          moves: ['理论贡献阐述'],
          word_budget: 500,
          evidence_slots: [],
          citation_slots: [],
        },
      ],
    },
    model: 'smoke-model',
    session_id: ss.session_id,
  }),
);
check(savedOutline.artifact_id, 'save_project_artifact(outline)', savedOutline);
await call(tok.token, 'review_project_artifact', {
  artifact_id: savedOutline.artifact_id,
  decision: 'approve',
  user_confirmation: '结构可以，开始准备证据',
  model: 'smoke-model',
  session_id: ss.session_id,
});

const badEv = await call(tok.token, 'add_evidence', {
  project_id: wpId,
  kind: 'library_quote',
  section_key: 's1_intro',
  paper_id: pid,
  claim_or_summary: '伪造原句',
  excerpt: '原文里根本不存在的一句假话用于测试逐字核验拦截',
  model: 'smoke-model',
});
check(badEv.json.result?.isError, 'add_evidence 拦截编造的库内直接引语');

const ev1 = toolJson(
  await call(tok.token, 'add_evidence', {
    project_id: wpId,
    kind: 'library_quote',
    section_key: 's1_intro',
    paper_id: pid,
    pdf_page: 1,
    claim_or_summary: '认知边界制约制度约束效用',
    excerpt: '需要指出的是，本文并非否认制度约束的独立效用，而是强调其作用受制于安全认知边界。',
    model: 'smoke-model',
    session_id: ss.session_id,
  }),
);
check(ev1.item?.code === 'E1' && ev1.item?.exact_quote_verified === true && ev1.item?.printed_page === '45', 'add_evidence 库内页下注逐字核验 + E1 入账', ev1);

const ev2 = toolJson(
  await call(tok.token, 'add_evidence', {
    project_id: wpId,
    kind: 'data',
    section_key: 's1_intro',
    slot_hint: '对冲政策统计表',
    claim_or_summary: '东盟国家防务与经贸双轨指数对比',
    source_citation: '作者整理东盟双轨对冲数据集（2020—2025）',
    attachment_filename: 'asean_hedging.csv',
    attachment_text: 'country,year,hedging_index\nVietnam,2024,0.78\nMalaysia,2024,0.82\n',
    model: 'smoke-model',
    session_id: ss.session_id,
  }),
);
check(ev2.item?.code === 'E2' && ev2.item?.attachment_id?.startsWith('att'), 'add_evidence 外部 CSV 自动存附件并关联 E2', ev2);

const attInfo = toolJson(await call(tok.token, 'get_project_attachment', { project_id: wpId, attachment_id: ev2.item.attachment_id }));
check(attInfo.meta?.row_count === 2 && attInfo.text?.includes('Malaysia,2024,0.82'), 'get_project_attachment 读取 CSV 列行摘要与文本', attInfo);

const sb = toolJson(await call(tok.token, 'get_section_brief', { project_id: wpId, section_key: 's1_intro' }));
check(sb.section_plan?.section_key === 's1_intro' && sb.evidence?.usable_count >= 2, 'get_section_brief 一次性组装大纲+句法骨架+证据', sb);

const badDraft = await call(tok.token, 'save_project_artifact', {
  project_id: wpId,
  kind: 'section_draft',
  section_key: 's1_intro',
  content_md: '本文引用了未入账的编号 [[E99]]。',
  content_json: { heading: '一、问题的提出' },
  model: 'smoke-model',
});
check(badDraft.json.result?.isError, 'save_project_artifact(section_draft) 拦截未入账 [[E99]]');

const goodDraft = toolJson(
  await call(tok.token, 'save_project_artifact', {
    project_id: wpId,
    kind: 'section_draft',
    section_key: 's1_intro',
    content_md:
      '在大国竞争加剧的区域秩序中，东南亚中等强国在防务合作与产业链嵌入上的双轨指数维持在高位 [[E2]]。既有研究正如学者在商榷中所言，“需要指出的是，本文并非否认制度约束的独立效用，而是强调其作用受制于安全认知边界。” [[E1]] 然而，安全认知边界本身如何受国内执政联盟内部利益分化的塑形，仍有待从微观政治动员机制加以拆解。',
    content_json: { heading: '一、问题的提出', moves_used: ['肯定前人并指明机制黑箱'] },
    model: 'smoke-model',
    session_id: ss.session_id,
  }),
);
check(goodDraft.artifact_id && goodDraft.evidence_codes_used?.includes('E1') && goodDraft.evidence_codes_used?.includes('E2'), 'save_project_artifact(section_draft) 通过台账核验并统计字数', goodDraft);

const apvSec1 = toolJson(
  await call(tok.token, 'review_project_artifact', {
    artifact_id: goodDraft.artifact_id,
    decision: 'approve',
    user_confirmation: '第一节通过，继续写第二节',
    model: 'smoke-model',
  }),
);
check(apvSec1.status === 'approved' && apvSec1.next_step?.includes('s2_mech'), 'review_project_artifact 认可第一节后 next_step 指向第二节', apvSec1);

const restEv = await api('GET', `/api/projects/${wpId}/evidence`);
check(restEv.status === 200 && restEv.json?.counts?.total === 2, 'REST GET /api/projects/:id/evidence', restEv.json);

console.log('— P4-C 论文产线（S7 全稿体检与模拟审稿 → S8 Markdown & Word .docx 导出）');
const rGuide = await call(tok.token, 'get_reading_guide', { stage: 'project_review' });
check(rGuide.json.result?.content?.[0]?.text?.includes('assemble_manuscript'), 'get_reading_guide("project_review")');

// 补齐第 2、3 节并认可，再写入中英文题要元数据
for (const [secKey, heading, text] of [
  ['s2_mech', '二、理论机制', '执政联盟内部偏好分化通过安全认知边界调节制度约束与对冲强度 [[E1, E2]]。'],
  ['s3_conc', '三、结论', '本研究将国内联盟分化引入中等强国对冲理论，拓展了体系压力传导的微观机制边界 [[E1]]。'],
]) {
  const dr = toolJson(
    await call(tok.token, 'save_project_artifact', {
      project_id: wpId,
      kind: 'section_draft',
      section_key: secKey,
      content_md: text,
      content_json: { heading },
      model: 'smoke-model',
      session_id: ss.session_id,
    }),
  );
  await call(tok.token, 'review_project_artifact', {
    artifact_id: dr.artifact_id,
    decision: 'approve',
    user_confirmation: `${secKey} 审阅通过`,
    model: 'smoke-model',
  });
}

const upMeta = toolJson(
  await call(tok.token, 'update_project_metadata', {
    project_id: wpId,
    title: '联盟分化与中等强国战略对冲的国内根源',
    author: '冒烟测试作者',
    affiliation: '国际关系研究所',
    fund_note: '国家社科基金测试项目（26CS001）',
    abstract_zh:
      '在大国战略竞争加剧的背景下，体系位置相近的中等强国为何在防务合作与经济嵌入之间呈现出差异化的战略对冲组合？既有研究侧重体系压力的线性传导，未能充分揭示国内执政联盟结构如何筛选外部安全信号。本文提出国内联盟分化与安全认知边界共同塑造国家双轨对冲强度的微观因果机制，并结合区域数据进行检验，拓展了战略对冲理论的国内政治微观基础。',
    keywords_zh: ['战略对冲', '中等强国', '联盟分化', '安全认知'],
    title_en: 'Coalition Cleavages and Domestic Roots of Middle-Power Strategic Hedging',
    abstract_en:
      'Why do middle powers facing comparable systemic pressures adopt divergent hedging strategies? This study highlights how domestic coalition cleavages filter external systemic pressures and shape dual-track hedging intensity.',
    keywords_en: ['strategic hedging', 'middle powers', 'coalition cleavages'],
    model: 'smoke-model',
  }),
);
check(upMeta.keywords_zh?.length === 4, 'update_project_metadata 写入封面与中英文题要', upMeta);

const lintRes = toolJson(await call(tok.token, 'lint_manuscript', { project_id: wpId }));
check(lintRes.passed === true && lintRes.ready_for_export === true && lintRes.blocker_count === 0, 'lint_manuscript 全稿确定性体检通过', lintRes);

const mockPrompt = await mcp(tok.token, 'prompts/get', { name: 'mock-reviewer', arguments: { project_id: wpId } });
check(mockPrompt.json?.result?.messages?.[0]?.content?.text?.includes('lint_manuscript'), 'MCP Prompt mock-reviewer');

const savedRev = toolJson(
  await call(tok.token, 'save_project_artifact', {
    project_id: wpId,
    kind: 'review_report',
    content_md: '# 统稿与模拟审稿报告\n\n机制清晰，引证核验无误，建议定稿导出。',
    content_json: {
      target_journal: '世界经济与政治',
      verdict: 'ready',
      overall_assessment: '研究谜题明确，引注全部经库内页码核验，符合期刊体例。',
      major_comments: [],
      minor_comments: [],
    },
    model: 'smoke-model',
    session_id: ss.session_id,
  }),
);
check(savedRev.artifact_id, 'save_project_artifact(review_report)', savedRev);
await call(tok.token, 'review_project_artifact', {
  artifact_id: savedRev.artifact_id,
  decision: 'approve',
  user_confirmation: '统稿审查通过，导出 Word 与 Markdown',
  model: 'smoke-model',
});

const assembled = toolJson(
  await call(tok.token, 'assemble_manuscript', {
    project_id: wpId,
    citation_style: 'auto',
    model: 'smoke-model',
    session_id: ss.session_id,
  }),
);
check(
  assembled.artifact_id &&
    assembled.summary?.footnote_count >= 3 &&
    assembled.summary?.docx_size > 2000 &&
    assembled.content_md?.includes('[^1]:') &&
    assembled.content_md?.includes('第45页'),
  'assemble_manuscript 拼装全文页下注并生成 Word .docx',
  assembled,
);

const restLint = await api('GET', `/api/projects/${wpId}/lint`);
check(restLint.status === 200 && restLint.json?.passed === true, 'REST GET /api/projects/:id/lint');

const docxResp = await fetch(`${BASE}/api/projects/${wpId}/exports/${assembled.artifact_id}/file?format=docx`, {
  headers: { cookie },
});
const docxBuf = new Uint8Array(await docxResp.arrayBuffer());
check(
  docxResp.status === 200 &&
    docxResp.headers.get('content-disposition')?.startsWith('attachment;') &&
    docxResp.headers.get('x-content-type-options') === 'nosniff' &&
    docxBuf[0] === 0x50 &&
    docxBuf[1] === 0x4b,
  'REST 下载 .docx（PKZIP 魔数校验 + 强制 attachment 安全响应头）',
);

const mdResp = await fetch(`${BASE}/api/projects/${wpId}/exports/${assembled.artifact_id}/file?format=md`, {
  headers: { cookie },
});
const mdText = await mdResp.text();
check(mdResp.status === 200 && mdText.includes('【内容提要】') && mdText.includes('[^1]:'), 'REST 下载 .md 成稿全文');

console.log('— P5 作者行文记忆 × 库内文法协同');
const smGuide = await call(tok.token, 'get_reading_guide', { stage: 'style_memory' });
check(smGuide.json.result?.content?.[0]?.text?.includes('record_style_adjudication'), 'get_reading_guide("style_memory")');

const propRule = toolJson(
  await call(tok.token, 'propose_style_rule', {
    statement: '引言不用“本文将从……层面展开”的元叙事句式，直接由经验困惑引出问题',
    rule_kind: 'avoid',
    scope_level: 'project',
    project_id: wpId,
    detector: { type: 'builtin', id: 'meta_narration' },
    origin: 'user_correction',
    user_quote: '冒烟测试：引言少用元叙事铺垫',
    model: 'smoke-model',
    session_id: ss.session_id,
  }),
);
check(propRule.rule?.id?.startsWith('sr_') && propRule.rule?.status === 'candidate', 'propose_style_rule 创建候选行文规则并核验库内证据', propRule);

const autoDetRule = toolJson(
  await call(tok.token, 'propose_style_rule', {
    statement: '中文国际关系论文不用首都代指国家；根据实际行为主体使用国家、政府、部门或官员的准确名称。',
    rule_kind: 'lexicon',
    scope_level: 'project',
    project_id: wpId,
    origin: 'user_correction',
    user_quote: '冒烟测试：不用首都代指国家',
    model: 'smoke-model',
    session_id: ss.session_id,
  }),
);
check(
  autoDetRule.rule?.has_detector === true && autoDetRule.rule?.detector?.id === 'capital_metonymy',
  'propose_style_rule 未传 detector 时自动推断 capital_metonymy 检测器',
  autoDetRule,
);

const restRules = await api('GET', '/api/style-rules?status=live');
check(restRules.status === 200 && restRules.json?.count >= 5, 'REST GET /api/style-rules（内置 + 候选规则）', restRules.json?.count);

const srCheck = toolJson(
  await call(tok.token, 'suggest_rewrites', {
    text: '在大国竞争加剧的区域秩序中，这一转向不能仅由体系压力加以解释 [[E2]]。正如相关商榷所言，“需要指出的是，本文并非否认制度约束的独立效用，而是强调其作用受制于安全认知边界。” [[E1]] 本文将从三个层面展开论述。',
    project_id: wpId,
    section_key: 's1_intro',
    candidate_rewrite: '东南亚国家外交政策发生了很大变化 [[E2]]。学者们对此有不同看法。',
  }),
);
check(
  srCheck.academic_anchors?.project_anchors?.section_plan?.section_type === 'introduction' &&
    srCheck.academic_anchors?.project_anchors?.cited_or_section_evidence?.length >= 2 &&
    srCheck.paragraph_arc?.four_step_progression?.length === 4 &&
    srCheck.journal_paths?.every((p) => p.reference_only_excerpt?.do_not_copy === true) &&
    srCheck.candidate_check?.depth_retention?.preserved === false,
  'suggest_rewrites 自动回挂项目学术锚点、段落四步弧线与原刊语域原句，并静默拦截降维改写',
  srCheck,
);

const relayDiag = toolJson(
  await call(tok.token, 'diagnose_relay_manuscript', {
    project_id: wpId,
  }),
);
check(
  relayDiag.overview?.section_count >= 1 && Array.isArray(relayDiag.sections) && Array.isArray(relayDiag.relay_workflow_guidance),
  'diagnose_relay_manuscript 半成品接力全篇诊断（锚点提取 + 查重 + 断层扫描）',
  relayDiag,
);

const revSec = await api('POST', `/api/projects/${wpId}/sections/s1_intro/revision`, {
  content_md:
    '在大国竞争加剧的区域秩序中，东南亚国家在防务合作与产业链嵌入上的双轨指数维持在高位 [[E2]]。正如相关商榷所言，“需要指出的是，本文并非否认制度约束的独立效用，而是强调其作用受制于安全认知边界。” [[E1]] 由此引出的问题是：执政联盟内部利益分化如何塑形这一认知边界？',
  approve: true,
  overwrite_approved: true,
});
check(
  revSec.status === 200 && revSec.json?.artifact?.status === 'approved' && revSec.json?.style_learning?.revision_pairs >= 1,
  'REST POST /api/projects/:id/sections/:key/revision（在线改写 + 自动差分改写对）',
  revSec.json,
);

await api('POST', `/api/style-rules/${propRule.rule.id}/review`, { action: 'reject', note: '冒烟测试清理' });
if (autoDetRule.rule?.id) {
  await api('POST', `/api/style-rules/${autoDetRule.rule.id}/review`, { action: 'reject', note: '冒烟测试清理' });
}

check((await api('PATCH', `/api/projects/${wpId}`, { status: 'archived' })).status === 200, 'REST PATCH 归档冒烟项目');

const es = toolJson(await call(tok.token, 'end_session', { session_id: ss.session_id, summary: '测试完成', open_questions: '下一步读第二批论文' }));
check(es.ended, 'end_session');

console.log('— 清理');
check((await api('DELETE', `/api/papers/${pid}`)).status === 200, '删除论文（级联清理理论模型与卡片）');
await api('DELETE', `/api/tokens/${tok.id}`);
const revoked = await mcp(tok.token, 'tools/list', {});
check(revoked.status === 401, '吊销后静态令牌失效');

console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
process.exit(failed ? 1 : 0);
