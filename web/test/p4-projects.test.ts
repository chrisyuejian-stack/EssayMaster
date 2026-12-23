import { describe, expect, it } from 'vitest';
import { detectRadarFormat, parseRadarText } from '../../src/domain/radar';
import { findJournalByName } from '../../src/db/journals';
import { buildTopicLandscape, checkTopicNovelty, importExternalRadar, renderLandscapeMd } from '../../src/db/landscape';
import { createPaper, getPaper, replacePages } from '../../src/db/papers';
import {
  createWritingProject,
  getProjectState,
  reviewProjectArtifact,
  saveProjectArtifact,
} from '../../src/db/projects';
import { addNote, upsertAnalysis } from '../../src/db/reading';
import { addPaperTags, findTerm } from '../../src/db/taxonomy';
import { saveTheoryModel } from '../../src/db/theory';
import { MemoryD1 } from './d1-memory';

const USER = { actor: 'user' as const, client: 'web' };
const AI = { actor: 'ai' as const, client: 'codex', model: 'gpt-6.3-astra' };

const REFWORKS = `RT Journal Article
SR 1
A1 王五;赵六;
AD 清华大学国际关系学系
T1 东南亚国家的对冲战略：一项比较研究
JF 世界经济与政治
YR 2023
IS 05
K1 战略对冲;东南亚;大国竞争
AB 本文比较东南亚国家在中美竞争中的对冲战略差异。
DS CNKI

RT Journal Article
SR 1
A1 钱七;
T1 联盟管理与小国自主
JF 外交评论
YR 2022
K1 联盟管理;小国
AB 讨论小国在联盟中的自主空间。
`;

const ENDNOTE = `%0 Journal Article
%A 孙八
%A 周九
%T 中等强国战略对冲的国内政治根源
%J 国际政治科学
%D 2024
%N 02
%K 战略对冲;国内政治;中等强国
%X 本文从国内政治联盟角度解释中等强国对冲强度差异。
%W CNKI
`;

async function seed(db: D1Database) {
  const wep = (await findJournalByName(db, '世界经济与政治'))!;
  const fa = (await findJournalByName(db, '外交评论'))!;
  const ncr = (await findTerm(db, 'paradigm', '新古典现实主义'))!;

  const mk = async (sha: string, title: string, journalId: string, keywords: string[]) =>
    createPaper(
      db,
      { sha256: sha.repeat(64), title, journal_id: journalId, pub_year: 2024, file_size: 1000, page_count: 2, keywords, language: 'zh' },
      USER,
    );

  const p1 = await mk('a', '结构压力与认知框架：中等强国的战略对冲', wep.id, ['战略对冲', '威胁认知']);
  const p2 = await mk('b', '经济依赖与中等强国的战略对冲', fa.id, ['战略对冲', '经济相互依赖']);
  const p3 = await mk('c', '东南亚国家战略对冲的话语建构', fa.id, ['战略对冲', '话语']);

  for (const pid of [p1, p2, p3]) {
    await replacePages(
      db,
      pid,
      [
        { pdf_page: 1, body_text: '战略对冲是中等强国应对大国竞争的常见选择。', footnote_text: '', text_source: 'pdfjs', quality: 'ok' },
        { pdf_page: 2, body_text: '本文讨论战略对冲强度的差异及其根源。', footnote_text: '', text_source: 'pdfjs', quality: 'ok' },
      ],
      null,
      USER,
    );
  }
  await upsertAnalysis(db, p1, { core_question: '为何面临相似体系压力的中等强国采取差异化的战略对冲？' }, USER);
  await upsertAnalysis(db, p2, { core_question: '经济依赖如何塑造中等强国的战略对冲强度？' }, USER);
  await addPaperTags(db, p1, [ncr.id], USER);

  await saveTheoryModel(
    db,
    (await getPaper(db, p1))!,
    {
      label: '威胁认知过滤模型',
      paradigm: '新古典现实主义',
      independent_vars: [{ name: '体系权力转移压力', description: '大国竞争烈度上升' }],
      mechanism_chain: [{ step: '精英威胁认知过滤', description: '领导核心解码外部风险', evidence_pages: [1] }],
      dependent_var: '中等强国战略对冲强度分化',
      scope_conditions: '非全面军事冲突时期',
      competing_explanations: [{ explanation: '经济相互依赖抑制论', how_ruled_out: '经贸深化期仍上升', evidence_pages: [] }],
      empirical_cases: [{ case: '越南', period: '2015—2025 年', role: '比较案例' }],
    },
    USER,
  );
  await saveTheoryModel(
    db,
    (await getPaper(db, p2))!,
    {
      label: '经济依赖锁定模型',
      independent_vars: [{ name: '对华贸易依存度', description: '贸易占比' }],
      mechanism_chain: [{ step: '出口部门游说集团施压', description: '商界利益集团反对选边站队', evidence_pages: [2] }],
      dependent_var: '中等强国战略对冲强度差异',
      scope_conditions: '高度外向型经济体',
      competing_explanations: [],
      empirical_cases: [{ case: '马来西亚', period: '2010—2020 年', role: '单案例' }],
    },
    USER,
  );
  return { wep, fa, p1, p2, p3 };
}

describe('P4-A 论文产线：项目、门禁、版图与查新', () => {
  it('严格门禁：未认可上游时拒绝写入，跳过须留痕；认可后旧版本被取代并推进阶段', async () => {
    const db = new MemoryD1().asD1();
    const { wep, fa, p1, p2 } = await seed(db);

    const { project, brief } = await createWritingProject(
      db,
      { direction: '中等强国战略对冲的差异化来源', target_journal_ids: [wep.id, fa.id], user_quote: '我想写中等强国对冲' },
      AI,
    );
    expect(project.current_stage).toBe('brief');
    expect(brief.status).toBe('draft');
    expect(brief.content_md).toContain('《世界经济与政治》（主投）');

    // 立项卡未认可 → landscape 门禁锁定
    const land = await buildTopicLandscape(db, { keywords: ['战略对冲', '威胁认知'], journal_ids: project.target_journal_ids, project_id: project.id });
    await expect(
      saveProjectArtifact(db, { project_id: project.id, kind: 'landscape', content_md: renderLandscapeMd(land), content_json: land as never }, AI),
    ).rejects.toMatchObject({ code: 'gate_locked' });

    // 认可立项卡 → 推进到 landscape
    const r1 = await reviewProjectArtifact(db, brief.id, { decision: 'approve', note: '可以' }, AI);
    expect(r1.project_stage).toBe('landscape');
    const l1 = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'landscape',
        content_md: renderLandscapeMd(land),
        content_json: land as never,
        skip_external_scan_reason: '单元测试跳过外部检索以专注门禁链路',
      },
      AI,
    );
    expect(l1.artifact.version).toBe(1);

    // 版图未认可 → 候选选题门禁锁定；Jasmine 授权跳过后可写入并留痕
    const candidates = {
      candidates: ['T1', 'T2', 'T3'].map((code, i) => ({
        code,
        title: `候选选题 ${i + 1}`,
        puzzle: '相似体系压力下中等强国对冲强度为何分化？',
        causal_chain: { x: '体系压力', mechanisms: ['精英认知'], y: '对冲强度' },
        advances_paper_ids: [p1],
        journal_fit: '契合理论导向',
        data_needs: '库内可得',
        feasibility: '可行',
        risks: '重叠风险',
      })),
    };
    await expect(
      saveProjectArtifact(db, { project_id: project.id, kind: 'topic_candidates', content_md: '候选', content_json: candidates }, AI),
    ).rejects.toMatchObject({ code: 'gate_locked' });
    const skipped = await saveProjectArtifact(
      db,
      { project_id: project.id, kind: 'topic_candidates', content_md: '候选', content_json: candidates, skip_gate_reason: '先跳过版图，直接出选题' },
      AI,
    );
    expect(skipped.gate_skipped).toBe(true);
    expect(skipped.artifact.gate_override_reason).toBe('先跳过版图，直接出选题');
    expect(skipped.artifact.warnings.join('')).toContain('查新');

    // 幻觉论文 ID 被拒收
    await expect(
      saveProjectArtifact(
        db,
        {
          project_id: project.id,
          kind: 'topic_candidates',
          content_md: '候选',
          content_json: { candidates: candidates.candidates.map((c) => ({ ...c, advances_paper_ids: ['pp_FAKE'] })) },
          skip_gate_reason: '先跳过版图',
        },
        AI,
      ),
    ).rejects.toMatchObject({ code: 'unknown_paper_ids' });

    // 题卡：已有候选即可写入；认可题卡同时认可候选清单并推进到 argument
    const card = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'topic_card',
        content_md: '题卡',
        content_json: {
          chosen_candidate_code: 'T1',
          title: '威胁认知与对冲分化',
          research_question: '为何相似压力下对冲强度分化？',
          puzzle: '相似体系压力下中等强国对冲强度为何分化？',
          causal_chain: { x: '体系压力', mechanisms: ['精英认知', '国内动员'], y: '对冲强度' },
          contribution: '整合认知与经济机制',
          advances_paper_ids: [p1, p2],
          target_journal: '世界经济与政治',
          novelty: { closest_paper_ids: [p1], difference: '引入国内动员的条件作用' },
          data_plan: '外交档案与领导人讲话',
        },
      },
      AI,
    );
    const r2 = await reviewProjectArtifact(db, card.artifact.id, { decision: 'approve', note: '就这个' }, AI);
    expect(r2.project_stage).toBe('argument');

    const st = (await getProjectState(db, project.id))!;
    const candArt = st.artifacts.find((a) => a.kind === 'topic_candidates')!;
    expect(candArt.effective?.status).toBe('approved');
    expect(st.gates.find((g) => g.kind === 'argument')?.open).toBe(true);
    expect(st.gates.find((g) => g.kind === 'outline')?.open).toBe(false);
    expect(st.next_step).toContain('project_argument');

    // 立项卡 v2 被认可 → v1 superseded；下游版图被标记 stale（landscape 尚未认可，不计）
    const b2 = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'brief',
        content_md: '立项卡 v2',
        content_json: { direction: '中等强国战略对冲的差异化来源（聚焦东南亚）', target_journals: ['世界经济与政治'] },
      },
      AI,
    );
    expect(b2.artifact.version).toBe(2);
    await reviewProjectArtifact(db, b2.artifact.id, { decision: 'approve', note: '聚焦东南亚', overwrite_approved: true }, USER);
    const st2 = (await getProjectState(db, project.id))!;
    const briefVersions = st2.artifacts.find((a) => a.kind === 'brief')!.versions;
    expect(briefVersions.find((v) => v.version === 1)?.status).toBe('superseded');
    expect(briefVersions.find((v) => v.version === 2)?.status).toBe('approved');

    // 已认可产物不可被随意驳回
    await expect(reviewProjectArtifact(db, b2.artifact.id, { decision: 'reject', note: '撤回' }, AI)).rejects.toMatchObject({
      code: 'already_approved',
    });
  });

  it('文献版图：召回、覆盖度、机制冲突信号与未精读清单；查新命中最相近论文', async () => {
    const db = new MemoryD1().asD1();
    const { wep, p1, p2, p3 } = await seed(db);
    const { project } = await createWritingProject(db, { direction: '中等强国战略对冲', target_journal_ids: [wep.id] }, AI);
    await addNote(
      db,
      { target_type: 'general', author: 'user', kind: 'opinion', content: '战略对冲研究太偏体系层，我更想看国内政治', project_id: project.id },
      AI,
    );

    const land = await buildTopicLandscape(db, {
      keywords: ['战略对冲', '中等强国'],
      journal_ids: project.target_journal_ids,
      project_id: project.id,
    });
    expect(land.coverage.relevant_paper_count).toBe(3);
    expect(land.coverage.theory_model_count).toBe(2);
    expect(land.unread_relevant_papers.map((p) => p.id)).toContain(p3);
    expect(land.unread_relevant_papers.map((p) => p.id)).not.toContain(p1);

    const g1 = land.gap_signals.find((g) => g.code === 'G1')!;
    expect(g1.count).toBe(1);
    const g3 = land.gap_signals.find((g) => g.code === 'G3')!;
    expect(g3.count).toBeGreaterThanOrEqual(1);
    const g7 = land.gap_signals.find((g) => g.code === 'G7')!;
    expect(JSON.stringify(g7.items)).toContain('我更想看国内政治');
    expect(land.target_journals[0]?.name).toBe('世界经济与政治');
    expect(renderLandscapeMd(land)).toContain('G1 机制冲突');

    const nov = await checkTopicNovelty(db, {
      title: '经济依赖与中等强国的战略对冲强度',
      puzzle: '经济依赖如何塑造中等强国的战略对冲强度？',
      keywords: ['经济依赖', '战略对冲'],
      project_id: project.id,
    });
    expect(nov.closest_library[0]?.paper_id).toBe(p2);
    expect(['high_overlap', 'moderate_overlap']).toContain(nov.verdict);
  });

  it('外部雷达：识别并解析 RefWorks / EndNote，去重后参与版图与查新', async () => {
    expect(detectRadarFormat(REFWORKS)).toBe('refworks');
    expect(detectRadarFormat(ENDNOTE)).toBe('endnote');
    const rw = parseRadarText(REFWORKS);
    expect(rw.records).toHaveLength(2);
    expect(rw.records[0]).toMatchObject({ title: '东南亚国家的对冲战略：一项比较研究', journal: '世界经济与政治', pub_year: 2023 });
    expect(rw.records[0]?.authors).toEqual(['王五', '赵六']);
    expect(rw.records[0]?.keywords).toContain('大国竞争');
    const en = parseRadarText(ENDNOTE);
    expect(en.records[0]).toMatchObject({ title: '中等强国战略对冲的国内政治根源', pub_year: 2024 });
    expect(en.records[0]?.authors).toEqual(['孙八', '周九']);
    const ne = parseRadarText('{Reference Type}: Journal Article\n{Title}: 小国对冲的制度根源\n{Author}: 吴十;\n{Year}: 2021\n{Keywords}: 对冲;制度\n');
    expect(ne.format).toBe('noteexpress');
    expect(ne.records[0]?.title).toBe('小国对冲的制度根源');

    const db = new MemoryD1().asD1();
    const { wep } = await seed(db);
    const { project } = await createWritingProject(db, { direction: '战略对冲', target_journal_ids: [wep.id] }, AI);
    const imp1 = await importExternalRadar(db, { text: REFWORKS, project_id: project.id }, AI);
    expect(imp1).toMatchObject({ format_detected: 'refworks', inserted: 2, duplicates: 0 });
    const imp2 = await importExternalRadar(db, { text: REFWORKS + '\n\n' + ENDNOTE.replace(/^/, ''), format: 'auto', project_id: project.id }, AI);
    expect(imp2.duplicates).toBe(2);

    const land = await buildTopicLandscape(db, { keywords: ['战略对冲', '对冲战略'], journal_ids: [wep.id], project_id: project.id });
    expect(land.external_radar.count).toBeGreaterThanOrEqual(1);

    await importExternalRadar(db, { text: ENDNOTE, project_id: project.id }, AI);
    const nov = await checkTopicNovelty(db, {
      title: '中等强国战略对冲的国内政治根源',
      puzzle: '国内政治联盟如何解释中等强国对冲强度差异？',
      keywords: ['战略对冲', '国内政治'],
      project_id: project.id,
    });
    expect(nov.closest_radar[0]?.title).toBe('中等强国战略对冲的国内政治根源');
    expect(nov.verdict).toBe('high_overlap');
  });

  it('期刊化结构：section_key 唯一、修辞动作词表外警告、字数偏差警告', async () => {
    const db = new MemoryD1().asD1();
    const { wep } = await seed(db);
    const { project } = await createWritingProject(db, { direction: '战略对冲', target_journal_ids: [wep.id] }, USER);
    const sec = (key: string, type: string, moves: string[], budget: number) => ({
      section_key: key,
      heading: key,
      section_type: type,
      purpose: '功能',
      moves,
      word_budget: budget,
    });
    const outline = {
      target_journal: '世界经济与政治',
      total_word_budget: 20000,
      sections: [
        sec('s1_intro', 'introduction', ['肯定前人并指明机制黑箱'], 2000),
        sec('s2_lit', 'literature_review', ['一个不存在的修辞动作'], 3000),
        sec('s3_theory', 'theory_framework', ['肯定前人并指明机制黑箱'], 3000),
      ],
    };
    const ok = await saveProjectArtifact(db, { project_id: project.id, kind: 'outline', content_md: '结构', content_json: outline, skip_gate_reason: '测试' }, AI);
    expect(ok.artifact.warnings.join('\n')).toContain('一个不存在的修辞动作');
    expect(ok.artifact.warnings.join('\n')).toContain('偏差超过 15%');
    await expect(
      saveProjectArtifact(
        db,
        {
          project_id: project.id,
          kind: 'outline',
          content_md: '结构',
          content_json: { ...outline, sections: [...outline.sections, sec('s1_intro', 'conclusion', ['x'], 1000)] },
          skip_gate_reason: '测试',
        },
        AI,
      ),
    ).rejects.toMatchObject({ code: 'invalid_content' });
    // 结构校验失败给出字段路径
    await expect(
      saveProjectArtifact(db, { project_id: project.id, kind: 'argument', content_md: '框架', content_json: { research_question: '短' }, skip_gate_reason: '测试' }, AI),
    ).rejects.toMatchObject({ code: 'invalid_content' });
  });
});
