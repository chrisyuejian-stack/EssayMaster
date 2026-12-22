import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { addEvidence } from '../../src/db/evidence';
import { findJournalByName } from '../../src/db/journals';
import {
  assembleManuscript,
  getManuscriptExportDownload,
  lintManuscript,
  normalizeSectionMarkdownHeading,
} from '../../src/db/manuscript';
import { createPaper, replacePages } from '../../src/db/papers';
import {
  checkGate,
  createWritingProject,
  getProjectState,
  reviewProjectArtifact,
  saveProjectArtifact,
  updateWritingProject,
} from '../../src/db/projects';
import { crc32, parseInlineTokens, makeInternalFootnoteToken } from '../../src/domain/docx';
import type { Env } from '../../src/env';
import { MemoryD1 } from './d1-memory';

const USER = { actor: 'user' as const, client: 'web' };
const AI = { actor: 'ai' as const, client: 'codex', model: 'gpt-6.3-astra' };

function mockEnv(db: D1Database): Env & { r2: Map<string, Uint8Array> } {
  const store = new Map<string, Uint8Array>();
  return {
    r2: store,
    DB: db,
    PAPERS: {
      put: async (k: string, v: ArrayBuffer | Uint8Array) => {
        const bytes = v instanceof Uint8Array ? v : new Uint8Array(v);
        store.set(k, bytes);
        return { size: bytes.byteLength };
      },
      get: async (k: string) => {
        const b = store.get(k);
        return b ? { body: b } : null;
      },
      delete: async (k: string) => {
        store.delete(k);
      },
    } as unknown as R2Bucket,
    ASSETS: {} as Fetcher,
    ADMIN_USERNAME: 'admin',
    ADMIN_PASSWORD_HASH: 'x',
    SESSION_SECRET: 'test-session-secret-0123456789abcdef',
  };
}

/** 解析并校验 PKZIP 二进制归档（验证签名、DOS 日期、CRC32 与 deflate-raw 解压）。 */
async function unzipAndVerify(zipBytes: Uint8Array): Promise<Map<string, string>> {
  const dv = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  // 查找 EOCD (0x06054b50)
  expect(dv.getUint32(zipBytes.byteLength - 22, true)).toBe(0x06054b50);
  const entryCount = dv.getUint16(zipBytes.byteLength - 12, true);
  const cdOffset = dv.getUint32(zipBytes.byteLength - 6, true);

  const decoder = new TextDecoder();
  const out = new Map<string, string>();
  let cdPos = cdOffset;

  for (let i = 0; i < entryCount; i++) {
    expect(dv.getUint32(cdPos, true)).toBe(0x02014b50);
    const method = dv.getUint16(cdPos + 10, true);
    const dosDate = dv.getUint16(cdPos + 14, true);
    // 校验合法 MS-DOS 日期（月份 1..12，日 1..31）
    const month = (dosDate >> 5) & 0x0f;
    const day = dosDate & 0x1f;
    expect(month).toBeGreaterThanOrEqual(1);
    expect(month).toBeLessThanOrEqual(12);
    expect(day).toBeGreaterThanOrEqual(1);
    expect(day).toBeLessThanOrEqual(31);

    const expectedCrc = dv.getUint32(cdPos + 16, true);
    const compSize = dv.getUint32(cdPos + 20, true);
    const uncompSize = dv.getUint32(cdPos + 24, true);
    const nameLen = dv.getUint16(cdPos + 28, true);
    const extraLen = dv.getUint16(cdPos + 30, true);
    const commentLen = dv.getUint16(cdPos + 32, true);
    const localOffset = dv.getUint32(cdPos + 42, true);
    const name = decoder.decode(zipBytes.subarray(cdPos + 46, cdPos + 46 + nameLen));

    expect(dv.getUint32(localOffset, true)).toBe(0x04034b50);
    const localNameLen = dv.getUint16(localOffset + 26, true);
    const localExtraLen = dv.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const compSlice = zipBytes.subarray(dataStart, dataStart + compSize);

    let rawBytes: Uint8Array;
    if (method === 0) {
      rawBytes = compSlice;
    } else {
      expect(method).toBe(8);
      const ds = new DecompressionStream('deflate-raw');
      const writer = ds.writable.getWriter();
      await writer.write(compSlice as unknown as BufferSource);
      await writer.close();
      rawBytes = new Uint8Array(await new Response(ds.readable).arrayBuffer());
    }

    expect(rawBytes.byteLength).toBe(uncompSize);
    expect(crc32(rawBytes)).toBe(expectedCrc);
    out.set(name, decoder.decode(rawBytes));
    cdPos += 46 + nameLen + extraLen + commentLen;
  }

  return out;
}

async function seedReadyProject(db: D1Database) {
  const wep = (await findJournalByName(db, '世界经济与政治'))!;
  const paperId = await createPaper(
    db,
    {
      sha256: 'a'.repeat(64),
      title: '体系压力与联盟缓冲机制',
      authors: [{ name: '李明' }],
      journal_id: wep.id,
      pub_year: 2024,
      issue: '4',
      page_start: '30',
      page_end: '55',
      printed_page_offset: 29,
      language: 'zh',
      page_count: 2,
      file_size: 10240,
    },
    USER,
  );
  await replacePages(
    db,
    paperId,
    [
      {
        pdf_page: 1,
        printed_page: '30',
        body_text: '在大国战略竞争加剧的背景下，中等强国并非被动顺从单一强权，而是依托区域制度网络构建缓冲空间。',
        footnote_text: '',
        text_source: 'pdfjs',
        quality: 'ok',
      },
      {
        pdf_page: 2,
        printed_page: '31',
        body_text: '执政联盟内部的产业偏好分化直接决定了安全对冲与经济嵌入的组合形态。',
        footnote_text: '',
        text_source: 'pdfjs',
        quality: 'ok',
      },
    ],
    29,
    USER,
  );

  const { project, brief } = await createWritingProject(
    db,
    {
      direction: '东盟中等强国战略对冲分化研究',
      target_journal_ids: [wep.id],
    },
    AI,
  );
  await reviewProjectArtifact(db, brief.id, { decision: 'approve', note: '立项通过' }, AI);

  const arg = await saveProjectArtifact(
    db,
    {
      project_id: project.id,
      kind: 'argument',
      skip_gate_reason: '测试直达论证框架',
      content_md: '# 论证框架\n核心概念为“制度缓冲”与“联盟分化”。',
      content_json: {
        research_question: '为什么体系压力相近的东盟国家战略对冲形态分化？',
        core_argument: '国内“联盟分化”塑造了国家运用“制度缓冲”的方式。',
        mechanism: [
          {
            step: '联盟分化',
            description: '出口导向与安全部门的政策权重拉锯',
            observable_implications: ['部际协调文件的优先级排序差异'],
          },
        ],
        competing_explanations: [
          { explanation: '纯地缘距离决定论', how_ruled_out: '地理毗邻度相近国家仍呈现显著防务合作差异' },
          { explanation: '历史领土争端决定论', how_ruled_out: '同属争端当事国在不同内阁任期内出现急剧转向' },
        ],
        scope_conditions: ['非条约盟友的中等强国'],
        case_selection: { cases: ['马来西亚', '越南'], logic: '最大相似系统设计控制体系位置' },
        contributions: ['打开安全对冲的国内执政联盟黑箱'],
      },
    },
    AI,
  );
  await reviewProjectArtifact(db, arg.artifact.id, { decision: 'approve', note: '论证框架认可' }, AI);

  const outline = await saveProjectArtifact(
    db,
    {
      project_id: project.id,
      kind: 'outline',
      content_md: '# 结构大纲',
      content_json: {
        target_journal: '世界经济与政治',
        title: '联盟分化、制度缓冲与中等强国战略对冲',
        total_word_budget: 1200,
        sections: [
          {
            section_key: 's1_intro',
            heading: '一、问题的提出',
            section_type: 'introduction',
            purpose: '提出经验困惑',
            moves: ['肯定前人并指明机制黑箱'],
            word_budget: 400,
            evidence_slots: [],
            citation_slots: [],
          },
          {
            section_key: 's2_theory',
            heading: '二、理论机制：联盟分化与制度缓冲',
            section_type: 'theory_framework',
            purpose: '阐释传导链条',
            moves: ['微观因果链条递进'],
            word_budget: 400,
            evidence_slots: [],
            citation_slots: [],
          },
          {
            section_key: 's3_conclusion',
            heading: '三、结论',
            section_type: 'conclusion',
            purpose: '总结贡献与边界',
            moves: ['理论贡献阐述'],
            word_budget: 400,
            evidence_slots: [],
            citation_slots: [],
          },
        ],
      },
    },
    AI,
  );
  await reviewProjectArtifact(db, outline.artifact.id, { decision: 'approve', note: '大纲认可' }, AI);

  // E1 & E2 来自同一篇库内论文的不同页（测试首次全注 + 再次引用自动短注！）
  await addEvidence(
    db,
    project.id,
    {
      kind: 'library_quote',
      section_key: 's1_intro',
      paper_id: paperId,
      pdf_page: 1,
      claim_or_summary: '中等强国依托制度网络构建缓冲空间',
      excerpt: '在大国战略竞争加剧的背景下，中等强国并非被动顺从单一强权，而是依托区域制度网络构建缓冲空间。',
    },
    AI,
  );
  await addEvidence(
    db,
    project.id,
    {
      kind: 'library_paraphrase',
      section_key: 's2_theory',
      paper_id: paperId,
      pdf_page: 2,
      claim_or_summary: '产业偏好分化影响安全对冲与经济嵌入组合',
    },
    AI,
  );
  // E3 为带结构化 bibliography 的英文库外专著
  await addEvidence(
    db,
    project.id,
    {
      kind: 'external_literature',
      section_key: 's2_theory',
      claim_or_summary: '结构压力与国家战略自主空间',
      bibliography: {
        authors: ['Evelyn Goh'],
        title: 'Meeting the China Challenge: The U.S. in Southeast Asian Regional Security Strategies',
        publisher: 'East-West Center',
        place: 'Washington, D.C.',
        year: 2005,
        pages: '18-22',
        language: 'en',
        item_type: 'report',
      },
    },
    AI,
  );

  return { project, paperId };
}

describe('P4-C S7 全稿体检与严格门禁', () => {
  it('多章节部分认可时锁定 review_report 门禁；检出跨节术语混用、核心概念缺失与未核验直接引语阻断', async () => {
    const db = new MemoryD1().asD1();
    const { project } = await seedReadyProject(db);

    // 只写并认可第 1 节：此时还有 2 节未写，review_report 门禁必须关闭
    const s1 = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'section_draft',
        section_key: 's1_intro',
        content_md:
          '## 一、问题的提出\n\n既有文献指出，“在大国战略竞争加剧的背景下，中等强国并非被动顺从单一强权，而是依托区域制度网络构建缓冲空间。”[[E1]] 围绕安全困境的讨论虽已展开，但特朗普执政时期的经验显示国内机制仍待打开。',
        content_json: { heading: '一、问题的提出' },
      },
      AI,
    );
    await reviewProjectArtifact(db, s1.artifact.id, { decision: 'approve', note: '第一节通过' }, AI);

    const gatePartial = await checkGate(db, project.id, 'review_report');
    expect(gatePartial.open).toBe(false);
    expect(gatePartial.blocking_reason).toContain('s2_theory');

    await expect(
      saveProjectArtifact(
        db,
        {
          project_id: project.id,
          kind: 'review_report',
          content_md: '# 过早提交审查报告',
          content_json: {
            target_journal: '世界经济与政治',
            verdict: 'minor_revision',
            overall_assessment: '尚未写完后两节就试图统稿审查。',
          },
        },
        AI,
      ),
    ).rejects.toMatchObject({ code: 'gate_locked' });

    // 第 2 节故意制造：(1) 将未逐字核验的 library_paraphrase [[E2]] 套上长双引号伪装成直接引语；(2) 术语混用“安全两难”“川普”；(3) 不出现“制度缓冲”
    const s2Bad = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'section_draft',
        section_key: 's2_theory',
        content_md:
          '学者曾直接写道：“这是一段未经库内原文逐字核验却加上双引号的转述内容”[[E2]]。面对安全两难与川普时期的关税冲击，联盟分化改变了对冲成本[[E3]]。',
        content_json: { heading: '二、理论机制：联盟分化与制度缓冲' },
      },
      AI,
    );
    const s3 = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'section_draft',
        section_key: 's3_conclusion',
        content_md: '本文从联盟分化视角重塑了中等强国对冲的微观解释边界。',
        content_json: { heading: '三、结论' },
      },
      AI,
    );
    await reviewProjectArtifact(db, s2Bad.artifact.id, { decision: 'approve', note: '暂过第2节' }, AI);
    await reviewProjectArtifact(db, s3.artifact.id, { decision: 'approve', note: '过第3节' }, AI);

    const lintBad = await lintManuscript(db, project.id);
    expect(lintBad.passed).toBe(false);
    expect(lintBad.issues.some((i) => i.code === 'unverified_direct_quote' && i.severity === 'blocker')).toBe(true);
    expect(lintBad.issues.some((i) => i.code === 'terminology_variant_conflict')).toBe(true);
    expect(lintBad.issues.some((i) => i.code === 'core_concept_missing_in_body')).toBe(true);

    // 存在硬阻断时，review_report 不允许把 verdict 标为 ready
    await expect(
      saveProjectArtifact(
        db,
        {
          project_id: project.id,
          kind: 'review_report',
          content_md: '# 虚假无错审查报告',
          content_json: {
            target_journal: '世界经济与政治',
            verdict: 'ready',
            overall_assessment: '试图在存在未核验直接引语阻断时谎称可导出。',
          },
        },
        AI,
      ),
    ).rejects.toMatchObject({ code: 'lint_blocked' });

    // 即便传入 skip_gate_reason，存在硬阻断时 assembleManuscript 也绝对拒收
    const env = mockEnv(db);
    await expect(
      assembleManuscript(env, project.id, { skip_gate_reason: '试图强行跳过硬阻断导出' }, AI),
    ).rejects.toMatchObject({ code: 'lint_blocked' });
  });
});

describe('P4-C S8 Markdown 与原生页下注 Word (.docx) 导出', () => {
  it('生成合法 OOXML .docx（原生页下注、重复引用短注、三线表、XML 控制字符净化）与多引注体例切换', async () => {
    const db = new MemoryD1().asD1();
    const env = mockEnv(db);
    const { project } = await seedReadyProject(db);

    // 写入含 XML 特殊字符与非法控制字符 \x07 的元数据，检验 OOXML 转义安全性
    await updateWritingProject(
      db,
      project.id,
      {
        title: '联盟分化、制度缓冲与战略对冲——基于东南亚比较视角\x07',
        author: '张某某 & 李某某',
        affiliation: '某某大学国际关系学院 <IR School>',
        fund_note: '国家社科基金项目“区域安全架构 & 对冲”（24CGJ001）',
        abstract_zh:
          '在大国竞争持续深化的区域格局下，体系位置相近的东南亚中等强国为何在防务合作与经济嵌入之间呈现出显著不同的战略对冲强度？既有结构现实主义关注外部安全压力的线性传导，却忽视了国内执政联盟内部利益结构对外部信号的筛选效应。本文构建“联盟分化—制度缓冲”的因果机制框架，指出执政联盟内部出口导向集团与安全官僚集团的权重对比决定了国家依托区域多边制度构建缓冲空间的方式。比较案例追踪表明，联盟内部分化程度越高，国家越倾向于采取低对抗性的制度缓冲与双轨对冲组合。',
        keywords_zh: ['战略对冲', '联盟分化', '制度缓冲', '中等强国'],
        title_en: 'Coalition Cleavages, Institutional Buffering, and Strategic Hedging',
        abstract_en:
          'Why do Southeast Asian middle powers facing comparable systemic pressures exhibit divergent strategic hedging patterns? Moving beyond purely structural accounts, this article argues that domestic coalition cleavages shape how states leverage regional institutional buffering to calibrate security alignment and economic engagement.',
        keywords_en: ['strategic hedging', 'coalition cleavages', 'institutional buffering', 'middle powers'],
      },
      USER,
    );

    const s1 = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'section_draft',
        section_key: 's1_intro',
        content_md:
          '## 一、问题的提出\n\n既有文献指出，“在大国战略竞争加剧的背景下，中等强国并非被动顺从单一强权，而是依托区域制度网络构建缓冲空间。”[[E1]] 围绕安全困境的既有解释尚未充分揭示国内联盟分化如何重塑制度缓冲路径。',
        content_json: { heading: '一、问题的提出' },
      },
      AI,
    );
    const s2 = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'section_draft',
        section_key: 's2_theory',
        content_md: [
          '### （一）传导机制对比',
          '',
          '当执政联盟内部产业偏好分化加剧时，政府需要在安全承诺与经贸收益之间维持精细的制度缓冲[[E2, E3]]。',
          '',
          '| 联盟结构 | 主导机制 | 对冲形态 |',
          '|---|---|---|',
          '| 高度分化 & 多元 | 制度缓冲 <优先> | 强双轨对冲 |',
          '| 高度集中 | 单边安全追随 | 弱对冲 |',
        ].join('\n'),
        content_json: { heading: '二、理论机制：联盟分化与制度缓冲' },
      },
      AI,
    );
    const s3 = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'section_draft',
        section_key: 's3_conclusion',
        content_md: '综合上述比较分析，联盟分化与制度缓冲共同界定了中等强国在大国竞争中的自主空间[[E2]]。',
        content_json: { heading: '三、结论' },
      },
      AI,
    );

    await reviewProjectArtifact(db, s1.artifact.id, { decision: 'approve', note: 's1 ok' }, AI);
    await reviewProjectArtifact(db, s2.artifact.id, { decision: 'approve', note: 's2 ok' }, AI);
    await reviewProjectArtifact(db, s3.artifact.id, { decision: 'approve', note: 's3 ok' }, AI);

    // 未认可 S7 review_report 时 AI 直接导出会被门禁拦截
    await expect(assembleManuscript(env, project.id, {}, AI)).rejects.toMatchObject({ code: 'gate_locked' });

    // 保存并认可 S7 review_report
    const rev = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'review_report',
        content_md: '# 统稿与模拟匿名审稿报告\n\n因果链条与经验证据咬合紧密，建议定稿导出。',
        content_json: {
          target_journal: '世界经济与政治',
          verdict: 'ready',
          overall_assessment: '研究谜题清晰，联盟分化至制度缓冲的传导机制完整，可直接进入排版导出。',
          major_comments: [],
          minor_comments: [],
        },
      },
      AI,
    );
    expect((rev.artifact.content_json.lint_snapshot as { passed: boolean }).passed).toBe(true);
    await reviewProjectArtifact(db, rev.artifact.id, { decision: 'approve', note: '统稿通过，导出成稿' }, AI);

    // 1. 默认按《世界经济与政治》自动匹配 cssci_footnote 导出 v1
    const exp1 = await assembleManuscript(env, project.id, { citation_style: 'auto' }, AI);
    expect(exp1.artifact.version).toBe(1);
    expect(exp1.summary.citation_mode.mode).toBe('cssci_footnote');
    expect(exp1.summary.footnote_count).toBe(3); // [[E1]], [[E2, E3]], [[E2]]
    expect(exp1.summary.bibliography_count).toBe(0);

    // 检查章节标题未重复，且首次引用为全注（含《世界经济与政治》2024年第4期，第30页），第二次引用同一篇论文的不同页自动转为短注（李明：《体系压力与联盟缓冲机制》，第31页）
    const md1 = exp1.artifact.content_md;
    expect(md1.match(/^## 一、问题的提出$/gm)?.length).toBe(1);
    expect(md1).toContain('[^1]: 李明：《体系压力与联盟缓冲机制》，载《世界经济与政治》2024年第4期，第30页。');
    expect(md1).toContain('[^2]: 李明：《体系压力与联盟缓冲机制》，第31页；Evelyn Goh');
    expect(md1).toContain('[^3]: 李明：《体系压力与联盟缓冲机制》，第31页。');

    // 解压校验生成的 .docx 二进制与 OOXML XML 结构
    const zipEntries = await unzipAndVerify(exp1.docx_bytes);
    expect(zipEntries.has('[Content_Types].xml')).toBe(true);
    expect(zipEntries.has('word/document.xml')).toBe(true);
    expect(zipEntries.has('word/footnotes.xml')).toBe(true);
    expect(zipEntries.has('word/styles.xml')).toBe(true);

    const docXml = zipEntries.get('word/document.xml')!;
    const fnXml = zipEntries.get('word/footnotes.xml')!;
    expect(docXml).not.toContain('\x07'); // 非法 XML 控制字符已被剥离
    expect(docXml).toContain('张某某 &amp; 李某某');
    expect(docXml).toContain('&lt;IR School&gt;');
    expect(docXml).toContain('<w:footnoteReference w:id="1"/>');
    expect(docXml).toContain('<w:footnoteReference w:id="2"/>');
    expect(docXml).toContain('<w:footnoteReference w:id="3"/>');
    expect(docXml).toContain('<w:tbl>'); // Markdown 表格已转为学术三线表
    expect(fnXml).toContain('<w:footnote w:id="1">');
    expect(fnXml).toContain('第30页');
    expect(fnXml).toContain('<w:footnote w:id="2">');
    expect(fnXml).toContain('第31页');

    // 使用独立第三方解释器（Python zipfile.testzip + xml.etree.ElementTree）逐文件校验 PKZIP 与 XML 语法合法性
    const pyOut = execFileSync(
      'python3',
      [
        '-c',
        [
          'import io, sys, zipfile, xml.etree.ElementTree as ET',
          'zf = zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))',
          'assert zf.testzip() is None, "CRC/ZIP error"',
          'for name in zf.namelist():',
          '    ET.fromstring(zf.read(name))',
          'print(len(zf.namelist()))',
        ].join('\n'),
      ],
      { input: Buffer.from(exp1.docx_bytes), encoding: 'utf-8' },
    );
    expect(Number(pyOut.trim())).toBe(9);

    // 2. 切换为 author_year 导出 v2（验证多次生成快照不触发唯一索引冲突，且自动生成文内夹注 + 参考文献表）
    const exp2 = await assembleManuscript(env, project.id, { citation_style: 'author_year' }, AI);
    expect(exp2.artifact.version).toBe(2);
    expect(exp2.summary.footnote_count).toBe(0);
    expect(exp2.summary.bibliography_count).toBe(2); // 李明 (2024) 去重为 1 条 + Evelyn Goh (2005) 1 条
    expect(exp2.artifact.content_md).toContain('（李明，2024：30）');
    expect(exp2.artifact.content_md).toContain('（李明，2024：31；Goh 2005, 18-22）');
    expect(exp2.artifact.content_md).toContain('## 参考文献');

    // 3. 验证下载接口返回强制 attachment 与防嗅探/沙箱 CSP 安全响应头
    const dlDocx = await getManuscriptExportDownload(env, project.id, exp1.artifact.id, 'docx');
    expect(dlDocx).not.toBeNull();
    expect(dlDocx!.headers['content-disposition']).toMatch(/^attachment;/);
    expect(dlDocx!.headers['x-content-type-options']).toBe('nosniff');
    expect(dlDocx!.headers['content-security-policy']).toContain("default-src 'none'");
    expect(dlDocx!.headers['content-type']).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );

    const dlLatestMd = await getManuscriptExportDownload(env, project.id, 'latest', 'md');
    expect(dlLatestMd).not.toBeNull();
    expect(dlLatestMd!.headers['content-disposition']).toContain('_v2.md');

    const st = await getProjectState(db, project.id);
    expect(st?.project.current_stage).toBe('export');
    expect(st?.manuscript_exports.length).toBe(2);
  });

  it('normalizeSectionMarkdownHeading 消除分节稿首行重复标题并降级误用的单井号子标题', () => {
    const out = normalizeSectionMarkdownHeading('# 一、问题的提出\n\n段落一。\n\n# 内部子标题\n\n段落二。', '一、问题的提出');
    expect(out.startsWith('## 一、问题的提出\n\n段落一。')).toBe(true);
    expect(out).toContain('### 内部子标题');
  });
});

describe('P4-C 回归：直接引语闸门、加粗脚注与库外短注', () => {
  it('句号或直角引号夹在直接引语与 [[E..]] 之间时仍阻断未核验库内引语', async () => {
    const db = new MemoryD1().asD1();
    const env = mockEnv(db);
    const { project } = await seedReadyProject(db);

    const s1 = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'section_draft',
        section_key: 's1_intro',
        content_md:
          '既有文献指出，“在大国战略竞争加剧的背景下，中等强国并非被动顺从单一强权，而是依托区域制度网络构建缓冲空间。”[[E1]] 制度缓冲仍待展开。',
        content_json: { heading: '一、问题的提出' },
      },
      AI,
    );
    const s2 = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'section_draft',
        section_key: 's2_theory',
        content_md:
          '学者曾直接写道：“这是一段未经库内原文逐字核验却加上双引号的转述内容”。[[E2]] 另有「这是一段未经库内原文逐字核验却加上直角引号的转述内容」[[E2]]。联盟分化[[E3]]。',
        content_json: { heading: '二、理论机制：联盟分化与制度缓冲' },
      },
      AI,
    );
    const s3 = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'section_draft',
        section_key: 's3_conclusion',
        content_md: '综合上述比较分析，联盟分化与制度缓冲共同界定了中等强国在大国竞争中的自主空间[[E2]]。',
        content_json: { heading: '三、结论' },
      },
      AI,
    );
    await reviewProjectArtifact(db, s1.artifact.id, { decision: 'approve', note: 's1' }, AI);
    await reviewProjectArtifact(db, s2.artifact.id, { decision: 'approve', note: 's2' }, AI);
    await reviewProjectArtifact(db, s3.artifact.id, { decision: 'approve', note: 's3' }, AI);

    const lint = await lintManuscript(db, project.id);
    expect(lint.passed).toBe(false);
    expect(lint.issues.filter((i) => i.code === 'unverified_direct_quote').length).toBeGreaterThanOrEqual(2);
    await expect(assembleManuscript(env, project.id, { skip_gate_reason: '试图跳过硬阻断' }, AI)).rejects.toMatchObject({
      code: 'lint_blocked',
    });
  });

  it('加粗或斜体包裹的 [[E..]] 在 Word 中仍输出对应 footnoteReference', async () => {
    const token = makeInternalFootnoteToken(2);
    const bold = parseInlineTokens(`强调**联盟分化${token}**结束`);
    expect(bold.some((t) => t.kind === 'footnote_ref' && t.id === 2)).toBe(true);
    expect(bold.some((t) => t.kind === 'bold' && t.text.includes('联盟分化'))).toBe(true);
    const italic = parseInlineTokens(`强调*联盟分化${token}*结束`);
    expect(italic.some((t) => t.kind === 'footnote_ref' && t.id === 2)).toBe(true);

    const db = new MemoryD1().asD1();
    const env = mockEnv(db);
    const { project } = await seedReadyProject(db);
    const s1 = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'section_draft',
        section_key: 's1_intro',
        content_md:
          '既有文献指出，“在大国战略竞争加剧的背景下，中等强国并非被动顺从单一强权，而是依托区域制度网络构建缓冲空间。”[[E1]] 制度缓冲仍待展开。',
        content_json: { heading: '一、问题的提出' },
      },
      AI,
    );
    const s2 = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'section_draft',
        section_key: 's2_theory',
        content_md: '理论判断需要被强调：**联盟分化改变对冲成本[[E2]]**。',
        content_json: { heading: '二、理论机制：联盟分化与制度缓冲' },
      },
      AI,
    );
    const s3 = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'section_draft',
        section_key: 's3_conclusion',
        content_md: '综合上述比较分析，联盟分化与制度缓冲共同界定了中等强国在大国竞争中的自主空间[[E2]]。',
        content_json: { heading: '三、结论' },
      },
      AI,
    );
    await reviewProjectArtifact(db, s1.artifact.id, { decision: 'approve', note: 's1' }, AI);
    await reviewProjectArtifact(db, s2.artifact.id, { decision: 'approve', note: 's2' }, AI);
    await reviewProjectArtifact(db, s3.artifact.id, { decision: 'approve', note: 's3' }, AI);

    const exp = await assembleManuscript(env, project.id, { skip_gate_reason: '测试加粗脚注' }, AI);
    const xml = execFileSync(
      'python3',
      ['-c', 'import io,sys,zipfile; z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())); sys.stdout.write(z.read("word/document.xml").decode())'],
      { input: Buffer.from(exp.docx_bytes), encoding: 'utf-8' },
    );
    const refs = [...xml.matchAll(/footnoteReference w:id="(\d+)"/g)].map((m) => m[1]);
    expect(refs).toEqual(['1', '2', '3']);
    expect(xml).not.toContain('FN:');
    expect(xml).toContain('联盟分化改变对冲成本');
  });

  it('缺少 bib_json 的同一库外文献再次引用时合并身份并改用短注', async () => {
    const db = new MemoryD1().asD1();
    const env = mockEnv(db);
    const { project } = await seedReadyProject(db);
    await addEvidence(
      db,
      project.id,
      {
        kind: 'external_literature',
        section_key: 's2_theory',
        claim_or_summary: '无结构化题录的库外专著首次引用',
        source_citation: 'Evelyn Goh, Meeting the China Challenge, East-West Center, 2005, pp. 18-22.',
      },
      AI,
    );
    await addEvidence(
      db,
      project.id,
      {
        kind: 'external_literature',
        section_key: 's3_conclusion',
        claim_or_summary: '同一专著后页',
        source_citation: 'Evelyn Goh, Meeting the China Challenge, East-West Center, 2005, p. 40.',
      },
      AI,
    );

    const s1 = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'section_draft',
        section_key: 's1_intro',
        content_md:
          '既有文献指出，“在大国战略竞争加剧的背景下，中等强国并非被动顺从单一强权，而是依托区域制度网络构建缓冲空间。”[[E1]] 制度缓冲仍待展开。',
        content_json: { heading: '一、问题的提出' },
      },
      AI,
    );
    const s2 = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'section_draft',
        section_key: 's2_theory',
        content_md: '当执政联盟内部产业偏好分化加剧时，政府需要维持精细的制度缓冲[[E2, E4]]。',
        content_json: { heading: '二、理论机制：联盟分化与制度缓冲' },
      },
      AI,
    );
    const s3 = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'section_draft',
        section_key: 's3_conclusion',
        content_md: '后文再次回到同一库外专著的后续页码[[E5]]，并收束到制度缓冲[[E2]]。',
        content_json: { heading: '三、结论' },
      },
      AI,
    );
    await reviewProjectArtifact(db, s1.artifact.id, { decision: 'approve', note: 's1' }, AI);
    await reviewProjectArtifact(db, s2.artifact.id, { decision: 'approve', note: 's2' }, AI);
    await reviewProjectArtifact(db, s3.artifact.id, { decision: 'approve', note: 's3' }, AI);

    const exp = await assembleManuscript(env, project.id, { citation_style: 'cssci_footnote', skip_gate_reason: '测试库外短注' }, AI);
    const notes = exp.artifact.content_md.split('## 注释')[1] ?? '';
    expect(notes).toContain('[^2]: 李明：《体系压力与联盟缓冲机制》，第31页；Evelyn Goh, Meeting the China Challenge, East-West Center, 2005, pp. 18-22。');
    expect(notes).toContain('[^3]: Evelyn Goh, Meeting the China Challenge, East-West Center, 2005, p. 40。');
    expect(notes.match(/Evelyn Goh, Meeting the China Challenge, East-West Center, 2005, pp\. 18-22/g)?.length).toBe(1);
  });
});
