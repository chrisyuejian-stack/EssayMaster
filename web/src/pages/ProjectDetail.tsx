import { useEffect, useState } from 'preact/hooks';
import {
  ATTACHMENT_KINDS,
  ATTACHMENT_KIND_LABELS,
  ARTIFACT_STATUS_LABELS,
  CITATION_EXPORT_STYLES,
  CITATION_EXPORT_STYLE_LABELS,
  PROJECT_STAGES,
  PROJECT_STAGE_LABELS,
  type AttachmentKind,
  type CitationExportStyle,
} from '../../../src/shared/constants';
import {
  api,
  styleApi,
  type EvidenceListResponse,
  type ManuscriptLintResponse,
  type ProjectArtifactFull,
  type ProjectAttachmentItem,
  type ProjectExternalScanSummary,
  type ProjectStateResponse,
  type StyleCheckSnapshot,
} from '../api';
import { fmtSize, fmtTime, inputValue, Loading, TableScroll, useAsync } from '../components/ui';

type DetailTab = 'stages' | 'external' | 'evidence' | 'meta' | 'export';

const PROJECT_STATUS_LABELS: Record<string, string> = {
  active: '进行中',
  paused: '已暂停',
  done: '已完稿',
  archived: '已归档',
};

function splitKeywords(raw: string): string[] {
  return raw
    .split(/[;；,，、\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function ProjectDetail({ id }: { id: string }) {
  const [tab, setTab] = useState<DetailTab>('stages');
  const [selectedArtifactId, setSelectedArtifactId] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  const stateReq = useAsync(() => api.get<ProjectStateResponse>(`/projects/${id}`), [id]);
  const st = stateReq.data;

  const updateStatus = async (newStatus: string) => {
    setErrMsg(null);
    setMsg(null);
    try {
      await api.patch(`/projects/${id}`, { status: newStatus });
      await stateReq.reload();
      setMsg(`项目状态已更新为「${PROJECT_STATUS_LABELS[newStatus] ?? newStatus}」。`);
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <Loading error={stateReq.error} loading={stateReq.loading && !st}>
      {st && (
        <div>
          <div class="row between" style={{ marginBottom: '8px' }}>
            <div class="row">
              <a href="#/projects" class="small">
                ← 返回写作项目
              </a>
              <span class="badge triaged">{st.project.stage_label}</span>
              <span class={`badge ${st.project.status === 'active' || st.project.status === 'done' ? 'ok' : ''}`}>
                {PROJECT_STATUS_LABELS[st.project.status] ?? st.project.status}
              </span>
            </div>
            <div class="row">
              <label class="muted small">项目状态：</label>
              <select value={st.project.status} onChange={(e) => void updateStatus(inputValue(e))}>
                {Object.entries(PROJECT_STATUS_LABELS).map(([k, label]) => (
                  <option key={k} value={k}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <h1 style={{ marginBottom: '8px' }}>{st.project.title}</h1>
          <div class="muted small" style={{ marginBottom: '12px' }}>
            选题方向：{st.project.direction}
          </div>

          {msg && <div class="notice small">{msg}</div>}
          {errMsg && (
            <div class="notice small error" style={{ borderColor: '#f0c6c2' }}>
              {errMsg}
            </div>
          )}

          {/* 顶部概况与阶段进度条 */}
          <div class="panel">
            <div class="row" style={{ marginBottom: '10px' }}>
              {st.target_journals.map((j) => (
                <span key={j.id} class="badge wrap">
                  《{j.name}》（{j.role} · {j.tier} · 库内 {j.paper_count} 篇 / 句法卡 {j.card_count} 张
                  {j.profile ? ` · 档案 v${j.profile.version}` : ' · 无档案'}）
                </span>
              ))}
              {st.external_scan && (
                <span class={`badge wrap ${st.external_scan.completed ? 'ok' : 'warn'}`}>
                  近3—5年外部权威摸底：{st.external_scan.total} 条（公开全文 {st.external_scan.fetched_fulltext_count} · 付费墙待补{' '}
                  {st.external_scan.paywall_needed_count}）
                </span>
              )}
              <span class="badge wrap">
                证据台账：{st.evidence_summary.total} 条（已核验 {st.evidence_summary.verified} · 外部{' '}
                {st.evidence_summary.unverified_external} · 缺口 {st.evidence_summary.needs_user}）
              </span>
              <span class="badge wrap">外部附件：{st.evidence_summary.attachment_count} 个</span>
            </div>

            <div class="row" style={{ gap: '4px', marginBottom: '10px' }}>
              {PROJECT_STAGES.map((stage) => {
                const active = st.project.current_stage === stage;
                const passed = PROJECT_STAGES.indexOf(stage) < PROJECT_STAGES.indexOf(st.project.current_stage as (typeof PROJECT_STAGES)[number]);
                return (
                  <span
                    key={stage}
                    class={`badge ${active ? 'triaged' : passed ? 'approved' : ''}`}
                    style={{ fontWeight: active ? 700 : 400 }}
                  >
                    {PROJECT_STAGE_LABELS[stage]}
                  </span>
                );
              })}
            </div>

            <div class="snippet">
              <strong>下一步建议：</strong>
              {st.next_step}
            </div>
          </div>

          {st.external_scan && st.external_scan.paywall_needed_count > 0 && (
            <div class="notice small" style={{ borderColor: '#e6c88a', background: '#fdf6e7' }}>
              <div class="row between" style={{ marginBottom: '6px' }}>
                <strong>
                  ⚠️ 付费墙边界待补材料提醒（共 {st.external_scan.paywall_needed_count} 项）：以下权威来源受限于付费墙仅获取题录/摘要，若需作为正文关键引证，请上传全文 PDF 至「上传论文」或本项目「外部附件」
                </strong>
                <button class="small" onClick={() => setTab('external')}>
                  查看完整外部检索台账 →
                </button>
              </div>
              <ul class="list-plain">
                {st.external_scan.paywall_items.slice(0, 6).map((pw) => (
                  <li key={pw.id}>
                    <strong>{pw.title}</strong>
                    <span class="muted">
                      （{pw.authors_or_org ?? pw.domain ?? '付费库'} {pw.pub_year ?? ''}）
                    </span>
                    {pw.paywall_notice && <div class="muted">{pw.paywall_notice}</div>}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div class="tabs">
            <button class={tab === 'stages' ? 'active' : ''} onClick={() => setTab('stages')}>
              阶段产物与分节稿
            </button>
            <button class={tab === 'external' ? 'active' : ''} onClick={() => setTab('external')}>
              近3—5年外部权威摸底 ({st.external_scan?.total ?? 0})
            </button>
            <button class={tab === 'evidence' ? 'active' : ''} onClick={() => setTab('evidence')}>
              证据台账与附件 ({st.evidence_summary.total} / {st.evidence_summary.attachment_count})
            </button>
            <button class={tab === 'meta' ? 'active' : ''} onClick={() => setTab('meta')}>
              封面与中英文题要
            </button>
            <button class={tab === 'export' ? 'active' : ''} onClick={() => setTab('export')}>
              S7 统稿体检 & S8 导出 ({st.manuscript_exports?.length ?? 0})
            </button>
          </div>

          {tab === 'stages' && (
            <StagesTab
              projectId={id}
              st={st}
              selectedArtifactId={selectedArtifactId}
              onSelectArtifact={setSelectedArtifactId}
              onReload={async () => {
                await stateReq.reload();
              }}
            />
          )}
          {tab === 'external' && (
            <ExternalScanTab
              projectId={id}
              onChanged={async () => {
                await stateReq.reload();
              }}
            />
          )}
          {tab === 'evidence' && (
            <EvidenceAndAttachmentsTab
              projectId={id}
              onChanged={async () => {
                await stateReq.reload();
              }}
            />
          )}
          {tab === 'meta' && (
            <FrontMatterTab
              st={st}
              onSaved={async () => {
                await stateReq.reload();
                setMsg('封面与中英文题要元数据已保存。');
              }}
            />
          )}
          {tab === 'export' && (
            <LintAndExportTab
              projectId={id}
              st={st}
              onExported={async () => {
                await stateReq.reload();
              }}
            />
          )}
        </div>
      )}
    </Loading>
  );
}

// ---------------------------------------------------------------------------
// Tab 1：阶段产物与各章节分节稿审阅
// ---------------------------------------------------------------------------

function StagesTab({
  projectId,
  st,
  selectedArtifactId,
  onSelectArtifact,
  onReload,
}: {
  projectId: string;
  st: ProjectStateResponse;
  selectedArtifactId: string | null;
  onSelectArtifact: (id: string | null) => void;
  onReload: () => Promise<void>;
}) {
  const defaultId =
    selectedArtifactId ??
    st.section_progress.find((s) => s.effective)?.effective?.id ??
    st.artifacts[st.artifacts.length - 1]?.effective?.id ??
    null;

  const artReq = useAsync(
    () => (defaultId ? api.get<ProjectArtifactFull>(`/projects/${projectId}/artifacts/${defaultId}`) : Promise.resolve(null)),
    [projectId, defaultId],
  );
  const [reviewNote, setReviewNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [reviewErr, setReviewErr] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState(false);
  const [draftText, setDraftText] = useState('');
  const [revisionMsg, setRevisionMsg] = useState<string | null>(null);

  useEffect(() => {
    setEditingDraft(false);
    setReviewErr(null);
  }, [defaultId]);

  const startEditDraft = (art: ProjectArtifactFull) => {
    setDraftText(art.content_md);
    setReviewErr(null);
    setRevisionMsg(null);
    setEditingDraft(true);
  };

  const handleSaveRevision = async (art: ProjectArtifactFull, approve: boolean) => {
    if (!art.section_key) return;
    setReviewErr(null);
    setRevisionMsg(null);
    if (draftText.trim().length < 20) {
      setReviewErr('分节稿正文不能少于 20 个字。');
      return;
    }
    if (draftText.trim() === art.content_md.trim()) {
      setReviewErr('改写内容与当前底稿完全相同。');
      return;
    }
    let overwrite = false;
    if (approve && art.status === 'approved') {
      if (!confirm('本节已有「已认可」版本。保存并认可将取代当前认可稿，是否继续？')) return;
      overwrite = true;
    }
    setBusy(true);
    try {
      const res = await styleApi.saveSectionRevision(projectId, art.section_key, {
        content_md: draftText,
        base_artifact_id: art.id,
        approve,
        overwrite_approved: overwrite || undefined,
      });
      const pairs = res.style_learning?.revision_pairs ?? 0;
      const statusLabel = ARTIFACT_STATUS_LABELS[res.artifact.status as keyof typeof ARTIFACT_STATUS_LABELS] ?? res.artifact.status;
      setRevisionMsg(
        `已保存为你署名的 v${res.artifact.version}（${statusLabel}）${
          pairs > 0 ? `，自动差分提取 ${pairs} 组改写对${approve ? '并升级为范例' : '（认可后自动升级为范例）'}` : ''
        }。`,
      );
      setEditingDraft(false);
      onSelectArtifact(res.artifact.id);
      await onReload();
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (approve && message.includes('overwrite_approved') && confirm(`${message}\n\n是否确认取代当前已认可版本？`)) {
        try {
          const res = await styleApi.saveSectionRevision(projectId, art.section_key, {
            content_md: draftText,
            base_artifact_id: art.id,
            approve,
            overwrite_approved: true,
          });
          const pairs = res.style_learning?.revision_pairs ?? 0;
          const statusLabel = ARTIFACT_STATUS_LABELS[res.artifact.status as keyof typeof ARTIFACT_STATUS_LABELS] ?? res.artifact.status;
          setRevisionMsg(
            `已保存为你署名的 v${res.artifact.version}（${statusLabel}）${
              pairs > 0 ? `，自动差分提取 ${pairs} 组改写对并升级为范例` : ''
            }。`,
          );
          setEditingDraft(false);
          onSelectArtifact(res.artifact.id);
          await onReload();
          return;
        } catch (e2) {
          setReviewErr(e2 instanceof Error ? e2.message : String(e2));
        }
      } else {
        setReviewErr(message);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleReview = async (art: ProjectArtifactFull, decision: 'approve' | 'reject') => {
    setReviewErr(null);
    setRevisionMsg(null);
    let overwrite = false;
    if (art.status === 'approved') {
      if (!confirm('该版本已处于「已认可」状态，确定要覆盖审核结论吗？')) return;
      overwrite = true;
    }
    setBusy(true);
    try {
      await api.post(`/projects/${projectId}/artifacts/${art.id}/review`, {
        decision,
        note: reviewNote.trim() || (decision === 'approve' ? '管理后台审阅通过' : '管理后台驳回待改'),
        overwrite_approved: overwrite || undefined,
      });
      setReviewNote('');
      await onReload();
      await artReq.reload();
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (message.includes('overwrite_approved') && confirm(`${message}\n\n是否确认取代当前已认可版本？`)) {
        try {
          await api.post(`/projects/${projectId}/artifacts/${art.id}/review`, {
            decision,
            note: reviewNote.trim() || '管理后台确认取代旧版',
            overwrite_approved: true,
          });
          setReviewNote('');
          await onReload();
          await artReq.reload();
          return;
        } catch (e2) {
          setReviewErr(e2 instanceof Error ? e2.message : String(e2));
        }
      } else {
        setReviewErr(message);
      }
    } finally {
      setBusy(false);
    }
  };

  const styleCheck =
    artReq.data?.kind === 'section_draft' ? (artReq.data.content_json?.style_check as StyleCheckSnapshot | undefined) : undefined;

  return (
    <div class="grid cols-2">
      <div>
        <div class="panel">
          <h2>阶段产物（S0–S4 / S7–S8）</h2>
          {st.artifacts.length > 0 ? (
            <TableScroll>
              <table>
                <thead>
                  <tr>
                    <th>阶段产物</th>
                    <th>生效版本</th>
                    <th>状态</th>
                    <th>历史版本</th>
                  </tr>
                </thead>
                <tbody>
                  {st.artifacts.map((a) => (
                    <tr key={a.kind}>
                      <td>
                        <strong>{a.label}</strong>
                      </td>
                      <td>
                        {a.effective ? (
                          <button class="link" onClick={() => onSelectArtifact(a.effective!.id)}>
                            v{a.effective.version}（查看全文）
                          </button>
                        ) : (
                          <span class="muted small">—</span>
                        )}
                      </td>
                      <td>
                        {a.effective && (
                          <span class={`badge ${a.effective.status}`}>
                            {ARTIFACT_STATUS_LABELS[a.effective.status as keyof typeof ARTIFACT_STATUS_LABELS] ?? a.effective.status}
                          </span>
                        )}
                      </td>
                      <td class="small">
                        {a.versions.map((v) => (
                          <button
                            key={v.id}
                            class="link"
                            style={{ marginRight: '6px', fontWeight: defaultId === v.id ? 700 : 400 }}
                            onClick={() => onSelectArtifact(v.id)}
                          >
                            v{v.version}
                          </button>
                        ))}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScroll>
          ) : (
            <div class="muted small">暂无产物</div>
          )}
        </div>

        <div class="panel">
          <h2>分节写作进度（S6）</h2>
          {st.section_progress.length > 0 ? (
            <TableScroll>
              <table>
                <thead>
                  <tr>
                    <th>章节</th>
                    <th>预算</th>
                    <th>证据/缺口</th>
                    <th>当前版本</th>
                    <th>历史</th>
                  </tr>
                </thead>
                <tbody>
                  {st.section_progress.map((s) => (
                    <tr key={s.section_key}>
                      <td>
                        <div>
                          <strong>{s.heading}</strong>
                        </div>
                        <div class="mono muted">{s.section_key}</div>
                      </td>
                      <td class="small">{s.word_budget ? `${s.word_budget} 字` : '—'}</td>
                      <td class="small">
                        可用 {s.evidence_usable_count}
                        {s.evidence_gap_count > 0 && <span class="error"> · 缺口 {s.evidence_gap_count}</span>}
                      </td>
                      <td>
                        {s.effective ? (
                          <div class="row">
                            <button class="link" onClick={() => onSelectArtifact(s.effective!.id)}>
                              v{s.effective.version}
                            </button>
                            <span class={`badge ${s.effective.status}`}>
                              {ARTIFACT_STATUS_LABELS[s.effective.status as keyof typeof ARTIFACT_STATUS_LABELS] ?? s.effective.status}
                            </span>
                            {s.effective.stale && <span class="badge warn">陈旧</span>}
                          </div>
                        ) : (
                          <span class="muted small">未撰写</span>
                        )}
                      </td>
                      <td class="small">
                        {s.versions.map((v) => (
                          <button
                            key={v.id}
                            class="link"
                            style={{ marginRight: '6px', fontWeight: defaultId === v.id ? 700 : 400 }}
                            onClick={() => onSelectArtifact(v.id)}
                          >
                            v{v.version}
                          </button>
                        ))}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScroll>
          ) : (
            <div class="muted small">完成 S4 期刊化结构后在此展示分节进度。</div>
          )}
        </div>
      </div>

      <div class="panel">
        <h2>产物全文审阅</h2>
        <Loading error={artReq.error} loading={artReq.loading}>
          {artReq.data ? (
            <div>
              <div class="row between" style={{ marginBottom: '8px' }}>
                <div class="row">
                  <strong>
                    {artReq.data.kind}
                    {artReq.data.section_key ? ` (${artReq.data.section_key})` : ''} · v{artReq.data.version}
                  </strong>
                  <span class={`badge ${artReq.data.status}`}>
                    {ARTIFACT_STATUS_LABELS[artReq.data.status as keyof typeof ARTIFACT_STATUS_LABELS] ?? artReq.data.status}
                  </span>
                  {artReq.data.kind === 'section_draft' && (
                    <span class={`badge ${artReq.data.created_by === 'user' ? 'user' : 'ai'}`}>
                      {artReq.data.created_by === 'user' ? '你亲手改写' : 'AI 起草'}
                    </span>
                  )}
                </div>
                <div class="row">
                  {artReq.data.kind === 'section_draft' && artReq.data.section_key && !editingDraft && (
                    <button class="small" disabled={busy} onClick={() => startEditDraft(artReq.data!)}>
                      在线改写本节
                    </button>
                  )}
                  <span class="muted small">{fmtTime(artReq.data.created_at)}</span>
                </div>
              </div>

              {revisionMsg && <div class="notice small">{revisionMsg}</div>}

              {artReq.data.warnings.length > 0 && (
                <div class="notice small">
                  <strong>系统质量提示：</strong>
                  <ul style={{ margin: '4px 0 0 18px', padding: 0 }}>
                    {artReq.data.warnings.map((w, i) => (
                      <li key={i}>{w}</li>
                    ))}
                  </ul>
                </div>
              )}

              {styleCheck && <StyleCheckBlock check={styleCheck} />}

              {reviewErr && <div class="error small" style={{ marginBottom: '8px' }}>{reviewErr}</div>}

              {editingDraft ? (
                <div style={{ marginTop: '8px' }}>
                  <div class="muted small" style={{ marginBottom: '6px' }}>
                    直接修改正文（请保留已核验的 <span class="mono">[[E..]]</span> 引注标记）。保存后生成由你署名的新版本，并自动与当前底稿做句级差分，沉淀为行文记忆改写对。
                  </div>
                  <textarea
                    value={draftText}
                    onInput={(e) => setDraftText(inputValue(e))}
                    style={{ width: '100%', minHeight: '340px', fontFamily: 'inherit', lineHeight: 1.65 }}
                  />
                  <div class="row" style={{ marginTop: '8px', justifyContent: 'flex-end' }}>
                    <button disabled={busy} onClick={() => setEditingDraft(false)}>
                      取消
                    </button>
                    <button disabled={busy} onClick={() => void handleSaveRevision(artReq.data!, false)}>
                      {busy ? '保存中…' : '仅保存草稿'}
                    </button>
                    <button class="primary" disabled={busy} onClick={() => void handleSaveRevision(artReq.data!, true)}>
                      {busy ? '保存中…' : '保存并认可通过'}
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <div class="row" style={{ marginBottom: '10px' }}>
                    <input
                      class="grow"
                      placeholder="可选：填写审阅意见或确认批注…"
                      value={reviewNote}
                      onInput={(e) => setReviewNote(inputValue(e))}
                    />
                    <button class="primary" disabled={busy} onClick={() => void handleReview(artReq.data!, 'approve')}>
                      认可通过
                    </button>
                    <button class="danger" disabled={busy} onClick={() => void handleReview(artReq.data!, 'reject')}>
                      驳回
                    </button>
                  </div>

                  <div class="pagetext">{artReq.data.content_md}</div>
                </>
              )}
            </div>
          ) : (
            <div class="muted small">点击左侧任意产物或分节稿查看全文。</div>
          )}
        </Loading>
      </div>
    </div>
  );
}

function StyleCheckBlock({ check }: { check: StyleCheckSnapshot }) {
  const warnings = check.warnings ?? [];
  const hints = check.hints ?? [];
  const overrides = check.overridden ?? (check.overridden_rule_ids ?? []).map((id) => ({ rule_id: id, reason: null as string | null, statement: id }));
  const clean = warnings.length === 0 && hints.length === 0 && overrides.length === 0;
  return (
    <div class="case-item small" style={{ marginBottom: '10px', background: '#fafaf7' }}>
      <div class="row between" style={{ marginBottom: '4px' }}>
        <div class="row">
          <strong>文风体检</strong>
          {clean ? (
            <span class="badge ok">未触发告警或提示</span>
          ) : (
            <>
              {warnings.length > 0 && <span class="badge warn">告警 {warnings.length}</span>}
              {hints.length > 0 && <span class="badge">提示 {hints.length}</span>}
            </>
          )}
          {overrides.length > 0 && <span class="badge">声明豁免 {overrides.length}</span>}
        </div>
        <a href="#/style-rules" class="small">
          管理行文规则与冲突裁决 →
        </a>
      </div>
      {check.baseline && (
        <div class="muted" style={{ marginBottom: clean ? 0 : '4px' }}>
          同刊同章节语料基线：{check.baseline}
        </div>
      )}
      {warnings.length > 0 && (
        <ul style={{ margin: '4px 0 0 18px', padding: 0 }}>
          {warnings.map((w, i) => (
            <li key={`w${i}`}>{w}</li>
          ))}
        </ul>
      )}
      {hints.length > 0 && (
        <ul style={{ margin: '4px 0 0 18px', padding: 0 }}>
          {hints.map((h, i) => (
            <li key={i} class="muted">
              {h}
            </li>
          ))}
        </ul>
      )}
      {overrides.length > 0 && (
        <ul style={{ margin: '4px 0 0 18px', padding: 0 }}>
          {overrides.map((o, i) => (
            <li key={`o${i}`} class="muted">
              已声明豁免 {o.rule_id}
              {o.statement && o.statement !== o.rule_id ? `（${o.statement}）` : ''}
              {o.reason ? `：${o.reason}` : ''}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Tab 2：证据台账与外部大附件上传
// ---------------------------------------------------------------------------

function EvidenceAndAttachmentsTab({ projectId, onChanged }: { projectId: string; onChanged: () => Promise<void> }) {
  const evReq = useAsync(() => api.get<EvidenceListResponse>(`/projects/${projectId}/evidence`), [projectId]);
  const attReq = useAsync(
    () => api.get<{ attachments: ProjectAttachmentItem[] }>(`/projects/${projectId}/attachments`),
    [projectId],
  );

  const [kind, setKind] = useState<AttachmentKind>('data');
  const [desc, setDesc] = useState('');
  const [uploading, setUploading] = useState(false);
  const [upErr, setUpErr] = useState<string | null>(null);

  const onUploadFile = async (file: File | null) => {
    if (!file) return;
    setUpErr(null);
    setUploading(true);
    try {
      const form = new FormData();
      form.append('file', file);
      form.append('kind', kind);
      if (desc.trim()) form.append('description', desc.trim());
      await api.post(`/projects/${projectId}/attachments`, form);
      setDesc('');
      await attReq.reload();
      await onChanged();
    } catch (e) {
      setUpErr(e instanceof Error ? e.message : String(e));
    } finally {
      setUploading(false);
    }
  };

  const onDeleteAttachment = async (att: ProjectAttachmentItem) => {
    if (!confirm(`确定删除外部附件「${att.filename}」吗？`)) return;
    try {
      await api.del(`/projects/${projectId}/attachments/${att.id}`);
      await attReq.reload();
      await onChanged();
    } catch (e) {
      setUpErr(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div>
      <div class="panel">
        <h2>上传外部材料附件（CSV / 统计表 / 档案公文 / 笔记扫描件）</h2>
        <div class="muted small" style={{ marginBottom: '10px' }}>
          上传后原件安全保存于 Cloudflare R2，CSV/TSV/TXT 将自动解析列名与行数摘要，MCP 客户端可通过{' '}
          <span class="mono">get_project_attachment</span> 读取并关联到证据台账。
        </div>
        {upErr && <div class="error small" style={{ marginBottom: '8px' }}>{upErr}</div>}
        <div class="row" style={{ marginBottom: '12px' }}>
          <select value={kind} onChange={(e) => setKind(inputValue(e) as AttachmentKind)}>
            {ATTACHMENT_KINDS.map((k) => (
              <option key={k} value={k}>
                {ATTACHMENT_KIND_LABELS[k]}
              </option>
            ))}
          </select>
          <input
            class="grow"
            placeholder="附件说明（如：2015–2025 年东盟十国双边贸易面板数据）"
            value={desc}
            onInput={(e) => setDesc(inputValue(e))}
          />
          <label class="btn" style={{ cursor: uploading ? 'default' : 'pointer' }}>
            {uploading ? '上传中…' : '选择文件上传'}
            <input
              type="file"
              style={{ display: 'none' }}
              disabled={uploading}
              onChange={(e) => {
                const f = (e.currentTarget as HTMLInputElement).files?.[0] ?? null;
                void onUploadFile(f);
                (e.currentTarget as HTMLInputElement).value = '';
              }}
            />
          </label>
        </div>

        <Loading error={attReq.error} loading={attReq.loading}>
          {attReq.data && attReq.data.attachments.length > 0 ? (
            <TableScroll>
              <table>
                <thead>
                  <tr>
                    <th>文件名</th>
                    <th>类型</th>
                    <th>大小</th>
                    <th>说明 / 自动摘要</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {attReq.data.attachments.map((a) => (
                    <tr key={a.id}>
                      <td>
                        <div style={{ fontWeight: 600 }}>{a.filename}</div>
                        <div class="mono muted">{a.id}</div>
                      </td>
                      <td>
                        <span class="badge">{a.kind_label}</span>
                      </td>
                      <td class="small muted">{fmtSize(a.file_size)}</td>
                      <td class="small">
                        {a.description && <div>{a.description}</div>}
                        {a.preview && <div class="muted">{a.preview}</div>}
                      </td>
                      <td class="small">
                        {a.has_r2_file && (
                          <a
                            href={`/api/projects/${projectId}/attachments/${a.id}/file`}
                            target="_blank"
                            rel="noreferrer"
                            style={{ marginRight: '8px' }}
                          >
                            下载
                          </a>
                        )}
                        <button class="link error" onClick={() => void onDeleteAttachment(a)}>
                          删除
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScroll>
          ) : (
            <div class="muted small">暂无外部附件。</div>
          )}
        </Loading>
      </div>

      <div class="panel">
        <h2>证据台账（S5 · 正文以 [[E..]] 引用）</h2>
        <Loading error={evReq.error} loading={evReq.loading}>
          {evReq.data && evReq.data.items.length > 0 ? (
            <TableScroll>
              <table>
                <thead>
                  <tr>
                    <th>编号</th>
                    <th>类型 / 状态</th>
                    <th>章节</th>
                    <th>支撑论断 / 原文摘录</th>
                    <th>规范引注（导出页下注底本）</th>
                  </tr>
                </thead>
                <tbody>
                  {evReq.data.items.map((it) => (
                    <tr key={it.id}>
                      <td class="mono" style={{ fontWeight: 700 }}>
                        {it.placeholder}
                      </td>
                      <td>
                        <div>
                          <span class="badge wrap">{it.kind_label}</span>
                        </div>
                        <div style={{ marginTop: '4px' }}>
                          <span
                            class={`badge wrap ${it.status === 'verified' ? 'ok' : it.status === 'needs_user' ? 'bad' : 'draft'}`}
                          >
                            {it.status_label}
                          </span>
                        </div>
                      </td>
                      <td class="mono small">{it.section_key ?? '通用'}</td>
                      <td class="small">
                        <div>{it.claim_or_summary}</div>
                        {it.excerpt && <div class="snippet">“{it.excerpt}”</div>}
                      </td>
                      <td class="small">{it.source_citation ?? <span class="muted">待补材料</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScroll>
          ) : (
            <div class="muted small">尚未登记证据台账。</div>
          )}
        </Loading>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Tab 3：封面与中英文题要元数据编辑
// ---------------------------------------------------------------------------

function FrontMatterTab({ st, onSaved }: { st: ProjectStateResponse; onSaved: () => Promise<void> }) {
  const p = st.project;
  const [title, setTitle] = useState(p.title);
  const [author, setAuthor] = useState(p.author ?? '');
  const [affiliation, setAffiliation] = useState(p.affiliation ?? '');
  const [fundNote, setFundNote] = useState(p.fund_note ?? '');
  const [abstractZh, setAbstractZh] = useState(p.abstract_zh ?? '');
  const [keywordsZh, setKeywordsZh] = useState(p.keywords_zh.join('；'));
  const [titleEn, setTitleEn] = useState(p.title_en ?? '');
  const [abstractEn, setAbstractEn] = useState(p.abstract_en ?? '');
  const [keywordsEn, setKeywordsEn] = useState(p.keywords_en.join('; '));
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    setTitle(p.title);
    setAuthor(p.author ?? '');
    setAffiliation(p.affiliation ?? '');
    setFundNote(p.fund_note ?? '');
    setAbstractZh(p.abstract_zh ?? '');
    setKeywordsZh(p.keywords_zh.join('；'));
    setTitleEn(p.title_en ?? '');
    setAbstractEn(p.abstract_en ?? '');
    setKeywordsEn(p.keywords_en.join('; '));
  }, [p.id, p.updated_at]);

  const save = async (e: Event) => {
    e.preventDefault();
    setErr(null);
    setSaving(true);
    try {
      await api.patch(`/projects/${p.id}`, {
        title: title.trim() || p.title,
        author: author.trim() || null,
        affiliation: affiliation.trim() || null,
        fund_note: fundNote.trim() || null,
        abstract_zh: abstractZh.trim() || null,
        keywords_zh: splitKeywords(keywordsZh),
        title_en: titleEn.trim() || null,
        abstract_en: abstractEn.trim() || null,
        keywords_en: splitKeywords(keywordsEn),
      });
      await onSaved();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : String(ex));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form class="panel form" onSubmit={(e) => void save(e)}>
      <h2 class="full">成稿封面与中英文题要（S8 导出排入 Word / Markdown 卷首）</h2>
      {err && <div class="full error small">{err}</div>}

      <label>论文标题</label>
      <input value={title} onInput={(e) => setTitle(inputValue(e))} />

      <label>作者署名</label>
      <input placeholder="如：王某某" value={author} onInput={(e) => setAuthor(inputValue(e))} />

      <label>作者单位</label>
      <input placeholder="如：某某大学国际关系学院" value={affiliation} onInput={(e) => setAffiliation(inputValue(e))} />

      <label>基金与作者注</label>
      <textarea
        placeholder="如：国家社会科学基金青年项目“……”（项目编号：……）阶段性成果；作者简介：……"
        value={fundNote}
        onInput={(e) => setFundNote((e.currentTarget as HTMLTextAreaElement).value)}
      />

      <label>中文摘要</label>
      <div>
        <textarea
          style={{ minHeight: '110px' }}
          placeholder="客观第三人称概述核心困惑、因果机制与经验证据（国内 C 刊通常 250–350 字）"
          value={abstractZh}
          onInput={(e) => setAbstractZh((e.currentTarget as HTMLTextAreaElement).value)}
        />
        <div class="muted small">当前字符数：{abstractZh.trim().length}</div>
      </div>

      <label>中文关键词</label>
      <input
        placeholder="3–5 个关键词，以分号“；”分隔"
        value={keywordsZh}
        onInput={(e) => setKeywordsZh(inputValue(e))}
      />

      <label>英文标题</label>
      <input placeholder="English Title" value={titleEn} onInput={(e) => setTitleEn(inputValue(e))} />

      <label>英文摘要</label>
      <textarea
        style={{ minHeight: '100px' }}
        placeholder="English Abstract (120–250 words)"
        value={abstractEn}
        onInput={(e) => setAbstractEn((e.currentTarget as HTMLTextAreaElement).value)}
      />

      <label>英文关键词</label>
      <input
        placeholder="3–5 English keywords, separated by '; '"
        value={keywordsEn}
        onInput={(e) => setKeywordsEn(inputValue(e))}
      />

      <div class="full row">
        <button type="submit" class="primary" disabled={saving}>
          {saving ? '保存中…' : '保存封面与题要信息'}
        </button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------
// Tab 4：S7 全稿确定性体检 + S8 Markdown / Word (.docx) 导出下载
// ---------------------------------------------------------------------------

function LintAndExportTab({
  projectId,
  st,
  onExported,
}: {
  projectId: string;
  st: ProjectStateResponse;
  onExported: () => Promise<void>;
}) {
  const [citationStyle, setCitationStyle] = useState<CitationExportStyle>('auto');
  const [includeEn, setIncludeEn] = useState(true);
  const [allowDrafts, setAllowDrafts] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [expErr, setExpErr] = useState<string | null>(null);
  const [expMsg, setExpMsg] = useState<string | null>(null);

  const lintReq = useAsync(
    () => api.get<ManuscriptLintResponse>(`/projects/${projectId}/lint?citation_style=${citationStyle}`),
    [projectId, citationStyle],
  );
  const lint = lintReq.data;

  const triggerExport = async () => {
    setExpErr(null);
    setExpMsg(null);
    setExporting(true);
    try {
      const res = await api.post<{
        ok: boolean;
        artifact: { id: string; version: number };
        summary: { word_count: number; footnote_count: number; bibliography_count: number };
      }>(`/projects/${projectId}/export`, {
        citation_style: citationStyle,
        include_en_abstract: includeEn,
        allow_draft_sections: allowDrafts,
      });
      await onExported();
      await lintReq.reload();
      setExpMsg(
        `已生成成稿快照 v${res.artifact.version}（正文 ${res.summary.word_count} 字，注释 ${res.summary.footnote_count} 条，参考文献 ${res.summary.bibliography_count} 条），可在下方直接下载 Word (.docx) 或 Markdown (.md)。`,
      );
    } catch (e) {
      setExpErr(e instanceof Error ? e.message : String(e));
    } finally {
      setExporting(false);
    }
  };

  const exportsList = st.manuscript_exports ?? [];

  return (
    <div>
      {/* S8 导出面板 */}
      <div class="panel">
        <h2>S8 成稿拼装与导出（原生页下注 Word .docx + Markdown .md）</h2>
        <div class="form" style={{ marginBottom: '12px' }}>
          <label>引注与文献体例</label>
          <select value={citationStyle} onChange={(e) => setCitationStyle(inputValue(e) as CitationExportStyle)}>
            {CITATION_EXPORT_STYLES.map((s) => (
              <option key={s} value={s}>
                {CITATION_EXPORT_STYLE_LABELS[s]}
              </option>
            ))}
          </select>

          <label>导出选项</label>
          <div class="row">
            <label class="check-row small" style={{ color: 'var(--ink)', paddingTop: 0 }}>
              <input type="checkbox" checked={includeEn} onChange={(e) => setIncludeEn((e.currentTarget as HTMLInputElement).checked)} />
              包含英文标题 / 摘要 / 关键词（若已填写）
            </label>
            <label class="check-row small" style={{ color: 'var(--ink)', paddingTop: 0 }}>
              <input
                type="checkbox"
                checked={allowDrafts}
                onChange={(e) => setAllowDrafts((e.currentTarget as HTMLInputElement).checked)}
              />
              允许纳入尚未认可的分节草稿（导出预览稿）
            </label>
          </div>
        </div>

        {expMsg && <div class="notice small">{expMsg}</div>}
        {expErr && <div class="error small" style={{ marginBottom: '10px', whiteSpace: 'pre-wrap' }}>{expErr}</div>}

        <div class="row">
          <button
            class="primary"
            disabled={exporting || Boolean(lint && !lint.passed)}
            onClick={() => void triggerExport()}
          >
            {exporting ? '正在拼装并生成 .docx…' : '生成新成稿快照（Word .docx + Markdown .md）'}
          </button>
          <button disabled={lintReq.loading} onClick={() => void lintReq.reload()}>
            重新运行全稿体检
          </button>
          {lint && !lint.passed && (
            <span class="error small">存在 {lint.blocker_count} 项硬性阻断错误，请先修复后再导出成稿。</span>
          )}
        </div>

        {exportsList.length > 0 && (
          <div style={{ marginTop: '16px' }}>
            <h3>已生成的成稿快照</h3>
            <TableScroll>
              <table>
                <thead>
                  <tr>
                    <th>版本</th>
                    <th>时间</th>
                    <th>字数 / 注释</th>
                    <th>应用体例</th>
                    <th>下载文件</th>
                  </tr>
                </thead>
                <tbody>
                  {exportsList.map((m) => (
                    <tr key={m.id}>
                      <td>
                        <strong>v{m.version}</strong>{' '}
                        <span class={`badge ${m.status}`}>
                          {ARTIFACT_STATUS_LABELS[m.status as keyof typeof ARTIFACT_STATUS_LABELS] ?? m.status}
                        </span>
                      </td>
                      <td class="small muted">{fmtTime(m.created_at)}</td>
                      <td class="small">
                        {m.word_count ?? '—'} 字 · 注释 {m.footnote_count} 条
                        {m.bibliography_count > 0 ? ` · 参考文献 ${m.bibliography_count} 条` : ''}
                      </td>
                      <td class="small muted">{m.citation_label ?? m.citation_mode ?? '—'}</td>
                      <td>
                        <div class="row">
                          {m.has_docx && (
                            <a class="btn" href={m.download_urls.docx}>
                              下载 Word (.docx){m.docx_size ? ` · ${fmtSize(m.docx_size)}` : ''}
                            </a>
                          )}
                          <a class="btn" href={m.download_urls.md}>
                            下载 Markdown (.md)
                          </a>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScroll>
          </div>
        )}
      </div>

      {/* S7 全稿体检结果 */}
      <div class="panel">
        <h2>S7 全稿确定性统稿体检</h2>
        <Loading error={lintReq.error} loading={lintReq.loading && !lint}>
          {lint && (
            <div>
              <div class="grid cols-4" style={{ marginBottom: '12px' }}>
                <div class={`stat ${lint.blocker_count > 0 ? 'alert' : ''}`}>
                  <div class="n" style={{ color: lint.blocker_count > 0 ? 'var(--bad)' : 'var(--ok)' }}>
                    {lint.blocker_count}
                  </div>
                  <div class="l">硬性阻断（未入账引注/未核验引语/缺章节）</div>
                </div>
                <div class={`stat ${lint.warning_count > 0 ? 'alert' : ''}`}>
                  <div class="n">{lint.warning_count}</div>
                  <div class="l">警告（模板腔/反照抄/术语混用/篇幅）</div>
                </div>
                <div class="stat">
                  <div class="n">{lint.metrics.total_body_words}</div>
                  <div class="l">
                    正文字数{lint.metrics.target_word_budget ? ` / 预算 ${lint.metrics.target_word_budget}` : ''}
                  </div>
                </div>
                <div class="stat">
                  <div class="n">
                    {lint.metrics.verified_cited_count} + {lint.metrics.external_cited_count}
                  </div>
                  <div class="l">库内核验引文 + 外部来源（缺口 {lint.metrics.open_gap_count}）</div>
                </div>
              </div>

              <div class="muted small" style={{ marginBottom: '10px' }}>
                匹配引注体例：<strong>{lint.citation_mode.label}</strong>（{lint.citation_mode.reason}）
              </div>

              {lint.issues.length > 0 ? (
                <ul class="list-plain" style={{ marginBottom: '14px' }}>
                  {lint.issues.map((it, idx) => (
                    <li key={idx}>
                      <span
                        class={`badge ${it.severity === 'blocker' ? 'bad' : it.severity === 'warning' ? 'warn' : ''}`}
                        style={{ marginRight: '6px' }}
                      >
                        {it.severity === 'blocker' ? '阻断' : it.severity === 'warning' ? '警告' : '提示'}
                      </span>
                      {it.section_key && (
                        <span class="mono muted" style={{ marginRight: '6px' }}>
                          [{it.section_key}]
                        </span>
                      )}
                      <span>{it.message}</span>
                      {it.suggestion && <div class="muted small">建议：{it.suggestion}</div>}
                    </li>
                  ))}
                </ul>
              ) : (
                <div class="notice small">未发现任何阻断项、警告或术语冲突。</div>
              )}

              {lint.section_breakdown.length > 0 && (
                <TableScroll>
                  <table>
                    <thead>
                      <tr>
                        <th>章节</th>
                        <th>状态</th>
                        <th>实测字数</th>
                        <th>预算</th>
                        <th>偏差</th>
                        <th>实引证据</th>
                      </tr>
                    </thead>
                    <tbody>
                      {lint.section_breakdown.map((s) => (
                        <tr key={s.section_key}>
                          <td>
                            <strong>{s.heading}</strong> <span class="mono muted">({s.section_key})</span>
                          </td>
                          <td>
                            <span class={`badge ${s.status === 'approved' ? 'approved' : s.status === 'draft' ? 'draft' : 'bad'}`}>
                              {s.status === 'approved' ? `已认可 v${s.version}` : s.status === 'draft' ? `草稿 v${s.version}` : '未撰写'}
                            </span>
                            {s.stale && <span class="badge warn" style={{ marginLeft: '4px' }}>陈旧</span>}
                          </td>
                          <td>{s.word_count}</td>
                          <td class="muted">{s.word_budget}</td>
                          <td>
                            {s.deviation_pct === null ? '—' : `${s.deviation_pct > 0 ? `+${s.deviation_pct}` : s.deviation_pct}%`}
                          </td>
                          <td class="mono small">{s.cited_codes.join(', ') || '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </TableScroll>
              )}
            </div>
          )}
        </Loading>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Tab：近 3—5 年外部权威信源摸底与付费墙边界台账
// ---------------------------------------------------------------------------

function safeExternalHref(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.href;
  } catch {
    return null;
  }
  return null;
}

function extTierBadge(tier: string): string {
  if (tier === 'tier1_official') return 'ok';
  if (tier === 'tier2_scholarly_thinktank') return 'triaged';
  if (tier === 'tier3_media') return 'warn';
  if (tier === 'blocked') return 'bad';
  return '';
}

function ExternalScanTab({ projectId, onChanged }: { projectId: string; onChanged: () => Promise<void> }) {
  const scanReq = useAsync(() => api.get<ProjectExternalScanSummary>(`/projects/${projectId}/external-sources`), [projectId]);
  const [filterMode, setFilterMode] = useState<'all' | 'paywall' | 'fulltext'>('all');
  const [errMsg, setErrMsg] = useState<string | null>(null);

  const handleDelete = async (itemId: string, title: string) => {
    if (!confirm(`确定移除外部检索条目「${title}」吗？`)) return;
    setErrMsg(null);
    try {
      await api.del(`/projects/${projectId}/external-sources/${itemId}`);
      await Promise.all([scanReq.reload(), onChanged()]);
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    }
  };

  const scan = scanReq.data;
  const filtered = (scan?.items ?? []).filter((it) => {
    if (filterMode === 'paywall') return it.access_status !== 'fetched_fulltext';
    if (filterMode === 'fulltext') return it.access_status === 'fetched_fulltext';
    return true;
  });

  return (
    <Loading error={scanReq.error} loading={scanReq.loading && !scan}>
      <div>
        {errMsg && (
          <div class="notice small error" style={{ borderColor: '#f0c6c2' }}>
            {errMsg}
          </div>
        )}
        <div class="panel">
          <div class="row between" style={{ marginBottom: '10px' }}>
            <div>
              <h2 style={{ margin: 0 }}>立项近 3—5 年外部权威信源摸底台账</h2>
              <div class="muted small">
                AI 立项时强制检索的政府/国际组织公报（一级）、权威智库报告与核心期刊/数据库（二级）、官方与行业权威媒体报道（三级），以及顺藤摸瓜提取的上游引用与付费墙边界清单。
              </div>
            </div>
            <div class="row">
              <select value={filterMode} onChange={(e) => setFilterMode(inputValue(e) as 'all' | 'paywall' | 'fulltext')}>
                <option value="all">全部检索项 ({scan?.total ?? 0})</option>
                <option value="paywall">仅付费墙待补全文 ({scan?.paywall_needed_count ?? 0})</option>
                <option value="fulltext">已获取公开全文 ({scan?.fetched_fulltext_count ?? 0})</option>
              </select>
              <a href="#/sources" class="btn small">
                配置三级权威信源白名单 →
              </a>
            </div>
          </div>

          {filtered.length === 0 ? (
            <div class="muted small">
              当前暂无匹配的外部检索记录。在 MCP 客户端中立项并推进至文献版图前，AI 会自动检索近 3—5 年外部权威材料并登记于此。
            </div>
          ) : (
            <div class="chain-list">
              {filtered.map((it) => {
                const isPaywall = it.access_status !== 'fetched_fulltext';
                return (
                  <div
                    key={it.id}
                    class="chain-step"
                    style={isPaywall ? { borderLeftColor: 'var(--warn)', background: '#fffcf5' } : undefined}
                  >
                    <div class="row between" style={{ marginBottom: '6px' }}>
                      <div class="row">
                        <span class={`badge ${extTierBadge(it.tier)}`}>{it.tier_label}</span>
                        <span class={`badge ${isPaywall ? 'warn' : 'ok'}`}>{it.access_status_label}</span>
                        {it.pub_year && <span class="badge">{it.pub_date || `${it.pub_year} 年`}</span>}
                        {it.authors_or_org && <span class="muted small">{it.authors_or_org}</span>}
                        {it.domain && <span class="mono muted small">({it.domain})</span>}
                      </div>
                      <button class="small danger" onClick={() => void handleDelete(it.id, it.title)}>
                        移除
                      </button>
                    </div>

                    <div style={{ fontWeight: 600, marginBottom: '4px' }}>
                      {safeExternalHref(it.url) ? (
                        <a href={safeExternalHref(it.url)!} target="_blank" rel="noreferrer">
                          {it.title} ↗
                        </a>
                      ) : (
                        it.title
                      )}
                    </div>

                    <div class="small" style={{ marginBottom: '6px' }}>
                      {it.summary}
                    </div>

                    {it.key_claims_or_data && (
                      <div class="snippet small">
                        <strong>关键论断 / 数据节点：</strong>
                        {it.key_claims_or_data}
                      </div>
                    )}

                    {isPaywall && it.paywall_notice && (
                      <div class="small" style={{ color: 'var(--warn)', marginTop: '4px', fontWeight: 600 }}>
                        ⚠️ 付费墙提醒：{it.paywall_notice}
                      </div>
                    )}

                    {it.upstream_citations.length > 0 && (
                      <div class="small" style={{ marginTop: '6px' }}>
                        <span class="muted">顺藤摸瓜提取并沉淀的上游一手引源：</span>
                        {it.upstream_citations.map((u, idx) => (
                          <span key={idx} class="connector-chip" style={{ marginRight: '4px', marginTop: '2px' }}>
                            {u.outlet_or_org ? `[${u.outlet_or_org}] ` : ''}
                            {u.title}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </Loading>
  );
}

