import { describe, expect, it } from 'vitest';
import {
  addEvidence,
  assertAddEvidenceAllowed,
  attachmentDownloadHeaders,
  createProjectAttachment,
  decodeAttachmentTextPrefix,
  deleteEvidence,
  listProjectAttachments,
  summarizeAttachmentText,
  updateEvidence,
} from '../../src/db/evidence';
import { findJournalByName } from '../../src/db/journals';
import {
  createWritingProject,
  getArtifact,
  getWritingProject,
  reviewProjectArtifact,
  saveProjectArtifact,
  updateWritingProject,
} from '../../src/db/projects';
import { formatAcademicCitations, formatExternalCitations } from '../../src/db/writing';
import { parseEvidenceCitationMarkers } from '../../src/domain/draft-checks';
import type { Env } from '../../src/env';
import { MAX_ATTACHMENT_SUMMARY_BYTES } from '../../src/shared/constants';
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

async function seedProject(db: D1Database) {
  const wep = (await findJournalByName(db, '世界经济与政治'))!;
  return createWritingProject(db, { direction: '审计修补：已认可产物保护', target_journal_ids: [wep.id] }, AI);
}

describe('审计 blocker 1：已认可产物保护', () => {
  it('批准后续草稿、复活驳回版本、重写审核记录均须 overwrite_approved；用户直写不得留下双 approved', async () => {
    const db = new MemoryD1().asD1();
    const { project, brief } = await seedProject(db);
    await reviewProjectArtifact(db, brief.id, { decision: 'approve', note: 'v1 通过' }, AI);

    const v2 = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'brief',
        content_md: '立项卡 v2',
        content_json: { direction: '审计修补：已认可产物保护（修订）', target_journals: ['世界经济与政治'] },
      },
      AI,
    );
    expect(v2.artifact.status).toBe('draft');

    await expect(reviewProjectArtifact(db, v2.artifact.id, { decision: 'approve', note: '想直接换 v2' }, AI)).rejects.toMatchObject({
      code: 'already_approved',
    });
    expect((await getArtifact(db, brief.id))!.status).toBe('approved');
    expect((await getArtifact(db, v2.artifact.id))!.status).toBe('draft');

    await reviewProjectArtifact(db, v2.artifact.id, { decision: 'reject', note: '先驳回' }, AI);
    expect((await getArtifact(db, v2.artifact.id))!.status).toBe('rejected');
    await expect(reviewProjectArtifact(db, v2.artifact.id, { decision: 'approve', note: '复活驳回稿' }, AI)).rejects.toMatchObject({
      code: 'already_approved',
    });

    const approved = (await getArtifact(db, brief.id))!;
    const noteBefore = approved.review_note;
    const reviewedAt = approved.reviewed_at;
    await expect(reviewProjectArtifact(db, brief.id, { decision: 'approve', note: '重写审核记录' }, AI)).rejects.toMatchObject({
      code: 'already_approved',
    });
    const approvedAfter = (await getArtifact(db, brief.id))!;
    expect(approvedAfter.review_note).toBe(noteBefore);
    expect(approvedAfter.reviewed_at).toBe(reviewedAt);

    await reviewProjectArtifact(db, v2.artifact.id, { decision: 'approve', note: '授权取代', overwrite_approved: true }, AI);
    expect((await getArtifact(db, brief.id))!.status).toBe('superseded');
    expect((await getArtifact(db, v2.artifact.id))!.status).toBe('approved');

    const userProj = await createWritingProject(db, { direction: '用户直写立项', target_journal_ids: [project.target_journal_ids[0]!] }, USER);
    expect(userProj.brief.status).toBe('approved');
    await expect(
      saveProjectArtifact(
        db,
        {
          project_id: userProj.project.id,
          kind: 'brief',
          content_md: '用户再写一版',
          content_json: { direction: '用户直写立项（第二版）', target_journals: ['世界经济与政治'] },
        },
        USER,
      ),
    ).rejects.toMatchObject({ code: 'already_approved' });

    const replaced = await saveProjectArtifact(
      db,
      {
        project_id: userProj.project.id,
        kind: 'brief',
        content_md: '用户授权取代',
        content_json: { direction: '用户直写立项（授权取代）', target_journals: ['世界经济与政治'] },
        overwrite_approved: true,
      },
      USER,
    );
    expect(replaced.artifact.status).toBe('approved');
    const { results } = await db
      .prepare(`SELECT status FROM project_artifacts WHERE project_id = ? AND kind = 'brief' AND status = 'approved'`)
      .bind(userProj.project.id)
      .all<{ status: string }>();
    expect(results).toHaveLength(1);
    expect((await getArtifact(db, userProj.brief.id))!.status).toBe('superseded');
  });
});

describe('审计 blocker 2：附件下载防 XSS', () => {
  it('仅 pdf/plain/png/jpeg/webp 可 inline，其余强制下载并带 nosniff 与 CSP', () => {
    const pdf = attachmentDownloadHeaders('application/pdf', 'paper.pdf');
    expect(pdf['content-disposition']).toMatch(/^inline;/);
    expect(pdf['content-type']).toBe('application/pdf');
    expect(pdf['x-content-type-options']).toBe('nosniff');
    expect(pdf['content-security-policy']).toBe("default-src 'none'; sandbox");

    const png = attachmentDownloadHeaders('image/png', 'chart.png');
    expect(png['content-disposition']).toMatch(/^inline;/);

    const html = attachmentDownloadHeaders('text/html', 'xss.html');
    expect(html['content-type']).toBe('application/octet-stream');
    expect(html['content-disposition']).toMatch(/^attachment;/);
    expect(html['x-content-type-options']).toBe('nosniff');
    expect(html['content-security-policy']).toContain('sandbox');

    const svg = attachmentDownloadHeaders('image/svg+xml', 'xss.svg');
    expect(svg['content-type']).toBe('application/octet-stream');
    expect(svg['content-disposition']).toMatch(/^attachment;/);

    const csv = attachmentDownloadHeaders('text/csv', 'data.csv');
    expect(csv['content-disposition']).toMatch(/^attachment;/);
  });
});

describe('审计 blocker 3：缺口状态与引用中的证据不得误删', () => {
  it('只改 note 不得把 needs_user 提升为可引用；草稿仍引用时删除返回 evidence_in_use', async () => {
    const db = new MemoryD1().asD1();
    const { project, brief } = await seedProject(db);
    await reviewProjectArtifact(db, brief.id, { decision: 'approve', note: 'ok' }, AI);
    await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'outline',
        skip_gate_reason: '测试直达结构',
        content_md: '# 结构',
        content_json: {
          target_journal: '世界经济与政治',
          total_word_budget: 1200,
          sections: [
            {
              section_key: 's1_intro',
              heading: '一、引言',
              section_type: 'introduction',
              purpose: '提出问题',
              moves: ['提出研究问题'],
              word_budget: 400,
              evidence_slots: [],
              citation_slots: [],
            },
            {
              section_key: 's2_theory',
              heading: '二、理论',
              section_type: 'theory_framework',
              purpose: '展开机制',
              moves: ['机制推演'],
              word_budget: 400,
              evidence_slots: [],
              citation_slots: [],
            },
            {
              section_key: 's3_conc',
              heading: '三、结论',
              section_type: 'conclusion',
              purpose: '收束',
              moves: ['总结发现'],
              word_budget: 400,
              evidence_slots: [],
              citation_slots: [],
            },
          ],
        },
      },
      AI,
    );
    const outline = await db
      .prepare(`SELECT id FROM project_artifacts WHERE project_id = ? AND kind = 'outline' ORDER BY version DESC LIMIT 1`)
      .bind(project.id)
      .first<{ id: string }>();
    await reviewProjectArtifact(db, outline!.id, { decision: 'approve', note: '结构过' }, AI);

    const gap = await addEvidence(
      db,
      project.id,
      {
        kind: 'data',
        section_key: 's1_intro',
        claim_or_summary: '待补东盟技术审查统计',
        source_citation: '内部工作底稿（尚未核实）',
        status: 'needs_user',
      },
      AI,
    );
    expect(gap.item.status).toBe('needs_user');

    const noted = await updateEvidence(db, project.id, gap.item.code, { note: 'Jasmine 说下周给表' }, AI);
    expect(noted.status).toBe('needs_user');
    expect(noted.note).toBe('Jasmine 说下周给表');

    const claimed = await updateEvidence(db, project.id, gap.item.code, { claim_or_summary: '仍待补：东盟技术审查统计表' }, AI);
    expect(claimed.status).toBe('needs_user');

    const filled = await updateEvidence(
      db,
      project.id,
      gap.item.code,
      { source_citation: '作者整理东盟技术审查数据库（2020—2025）' },
      AI,
    );
    expect(filled.status).toBe('unverified_external');

    const draft = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'section_draft',
        section_key: 's1_intro',
        content_md: '东盟国家在技术审查上的政策分化已经可以观察到 [[E1]]。下文转入国内联盟机制。',
        content_json: { heading: '一、引言' },
      },
      AI,
    );
    expect(draft.artifact.status).toBe('draft');

    await expect(deleteEvidence(db, project.id, 'E1', AI)).rejects.toMatchObject({ code: 'evidence_in_use' });

    await reviewProjectArtifact(db, draft.artifact.id, { decision: 'approve', note: '第一节过' }, AI);
    await expect(deleteEvidence(db, project.id, 'E1', AI)).rejects.toMatchObject({ code: 'evidence_in_use' });
  });
});

describe('审计 blocker 4：导出前置数据模型与引注语法', () => {
  it('引注只接受单编号与逗号/分号多编号；拒绝页码修饰；既有 [[E1]] 仍合法', () => {
    expect(parseEvidenceCitationMarkers('分化已经出现 [[E1]]。').codes).toEqual(['E1']);
    expect(parseEvidenceCitationMarkers('机制与数据 [[E1, E2]] 以及 [[E3；E4]]。').codes).toEqual(['E1', 'E2', 'E3', 'E4']);
    expect(parseEvidenceCitationMarkers('非法页码 [[E1, p.12]] 与 [[E2 参见]]。').invalid).toEqual(['[[E1, p.12]]', '[[E2 参见]]']);
    expect(parseEvidenceCitationMarkers('非法页码 [[E1, p.12]]').codes).toEqual([]);
  });

  it('库内引文含参考文献与再次引用短格式；项目可写入成稿封面字段；库外文献可存结构化题录', async () => {
    const formatted = formatAcademicCitations({
      language: 'zh',
      title: '结构压力与认知框架',
      subtitle: null,
      authors: [{ name: '李明' }],
      journal_name: '世界经济与政治',
      journal_name_en: null,
      pub_year: 2025,
      volume: null,
      issue: '4',
      page_start: '45',
      page_end: '62',
      printed_page: '45',
      pdf_page: 1,
    });
    expect(formatted.cssci_footnote).toContain('第45页');
    expect(formatted.cssci_bibliography).toContain('第45—62页');
    expect(formatted.cssci_bibliography).not.toContain('第45页');
    expect(formatted.cssci_short).toContain('李明');
    expect(formatted.ssci_short.length).toBeGreaterThan(0);

    const external = formatExternalCitations(
      { authors: ['Keohane, Robert'], title: 'After Hegemony', container_title: 'Princeton University Press', year: 1984, language: 'en', item_type: 'book', publisher: 'Princeton University Press', place: 'Princeton' },
      'Keohane 1984',
    );
    expect(external.cssci_bibliography).toContain('After Hegemony');
    expect(external.ssci_short).toContain('Keohane');

    const db = new MemoryD1().asD1();
    const { project, brief } = await seedProject(db);
    const updated = await updateWritingProject(
      db,
      project.id,
      {
        abstract_zh: '本文讨论战略对冲的国内政治根源。',
        title_en: 'Domestic Roots of Hedging',
        abstract_en: 'This article examines domestic sources of hedging.',
        keywords_zh: ['战略对冲', '国内政治'],
        keywords_en: ['hedging', 'domestic politics'],
        author: 'Jasmine',
        affiliation: '某大学国际关系学院',
        fund_note: '国家社科基金青年项目',
      },
      USER,
    );
    expect(updated.abstract_zh).toContain('战略对冲');
    expect(updated.keywords_en).toEqual(['hedging', 'domestic politics']);
    expect((await getWritingProject(db, project.id))!.fund_note).toContain('青年项目');

    await reviewProjectArtifact(db, brief.id, { decision: 'approve', note: 'ok' }, AI);
    const outlineSaved = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'outline',
        skip_gate_reason: '测试',
        content_md: '# 结构',
        content_json: {
          target_journal: '世界经济与政治',
          total_word_budget: 1200,
          sections: [
            { section_key: 's1_intro', heading: '一', section_type: 'introduction', purpose: 'p', moves: ['提出研究问题'], word_budget: 400 },
            { section_key: 's2_theory', heading: '二', section_type: 'theory_framework', purpose: 'p', moves: ['机制推演'], word_budget: 400 },
            { section_key: 's3_conc', heading: '三', section_type: 'conclusion', purpose: 'p', moves: ['总结发现'], word_budget: 400 },
          ],
        },
      },
      AI,
    );
    await reviewProjectArtifact(db, outlineSaved.artifact.id, { decision: 'approve', note: '结构过' }, AI);

    const ext = await addEvidence(
      db,
      project.id,
      {
        kind: 'external_literature',
        claim_or_summary: '霸权之后的合作机制',
        bibliography: {
          authors: ['罗伯特·基欧汉'],
          title: '霸权之后',
          container_title: '上海人民出版社',
          year: 2012,
          language: 'zh',
          item_type: 'book',
          publisher: '上海人民出版社',
          place: '上海',
        },
      },
      AI,
    );
    expect(ext.item.bibliography.title).toBe('霸权之后');
    expect(ext.item.formatted_citations.cssci_bibliography).toContain('霸权之后');
    expect(ext.item.formatted_citations.cssci_short).toContain('基欧汉');

    await expect(
      saveProjectArtifact(
        db,
        {
          project_id: project.id,
          kind: 'section_draft',
          section_key: 's1_intro',
          content_md: '既有研究已经指出合作仍可能发生 [[E1, p.12]]。',
          content_json: { heading: '一' },
        },
        AI,
      ),
    ).rejects.toMatchObject({ code: 'invalid_citation_marker' });

    const okDraft = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'section_draft',
        section_key: 's1_intro',
        content_md: '既有研究已经指出合作仍可能发生 [[E1]]。',
        content_json: { heading: '一' },
      },
      AI,
    );
    expect(okDraft.artifact.content_json.evidence_codes_used).toEqual(['E1']);
  });
});

describe('审计 blocker 5：大附件摘要与孤儿对象', () => {
  it('超大 CSV 只摘要前缀，不按全文拆行；D1 失败时回滚 R2 对象', async () => {
    const header = 'country,year,value\n';
    const row = 'Malaysia,2024,1\n';
    const big = header + row.repeat(Math.ceil((MAX_ATTACHMENT_SUMMARY_BYTES + 50_000) / row.length));
    const bytes = new TextEncoder().encode(big);
    expect(bytes.byteLength).toBeGreaterThan(MAX_ATTACHMENT_SUMMARY_BYTES);

    const decoded = decodeAttachmentTextPrefix(bytes);
    expect(decoded.source_truncated).toBe(true);
    expect(decoded.text.length).toBeLessThan(big.length);

    const summary = summarizeAttachmentText('big.csv', 'text/csv', decoded.text, { source_truncated: true });
    expect(summary.meta.truncated).toBe(true);
    expect(summary.meta.row_count_is_prefix).toBe(true);
    expect(summary.extracted_text.length).toBeLessThanOrEqual(200_000);

    const db = new MemoryD1().asD1();
    const env = mockEnv(db);
    const { project } = await seedProject(db);
    const att = await createProjectAttachment(
      env,
      project.id,
      { filename: 'big.csv', mime_type: 'text/csv', kind: 'data', bytes },
      USER,
    );
    expect(att.meta.truncated).toBe(true);
    expect(att.file_size).toBe(bytes.byteLength);
    expect(env.r2.size).toBe(1);

    const failing = mockEnv(db);
    const originalBatch = failing.DB.batch.bind(failing.DB);
    failing.DB.batch = (async () => {
      throw new Error('simulated d1 failure');
    }) as typeof failing.DB.batch;
    await expect(
      createProjectAttachment(failing, project.id, { filename: 'orphan.csv', mime_type: 'text/csv', extracted_text: 'a,b\n1,2\n' }, USER),
    ).rejects.toThrow(/simulated d1 failure/);
    expect(failing.r2.size).toBe(0);
    failing.DB.batch = originalBatch;
  });

  it('门禁未开时不得先写附件；add_evidence 校验失败路径可先拦截', async () => {
    const db = new MemoryD1().asD1();
    const env = mockEnv(db);
    const { project } = await seedProject(db);
    await expect(
      assertAddEvidenceAllowed(
        db,
        project.id,
        {
          kind: 'data',
          claim_or_summary: '尚未过 S4 就想挂 CSV',
          source_citation: '不该入库',
        },
        AI,
        { pending_attachment: true },
      ),
    ).rejects.toMatchObject({ code: 'gate_locked' });
    expect(await listProjectAttachments(db, project.id)).toEqual([]);
    expect(env.r2.size).toBe(0);
  });
});
