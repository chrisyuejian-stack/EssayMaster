import overviewGuide from '../../guides/00-overview.md';
import triageGuide from '../../guides/10-triage.md';
import theoryGuide from '../../guides/20-theory.md';
import styleGuide from '../../guides/30-style-cards.md';
import journalProfileGuide from '../../guides/40-journal-profile.md';
import writingGuide from '../../guides/50-writing-support.md';
import projectGuide from '../../guides/60-project-pipeline.md';
import projectTopicGuide from '../../guides/61-project-landscape-topic.md';
import projectArgumentGuide from '../../guides/62-project-argument.md';
import projectOutlineGuide from '../../guides/63-project-outline.md';
import projectDraftingGuide from '../../guides/64-project-evidence-drafting.md';
import projectReviewGuide from '../../guides/65-project-review-export.md';
import styleMemoryGuide from '../../guides/66-style-memory.md';

export const GUIDE_STAGES = [
  'overview',
  'triage',
  'theory',
  'style',
  'journal_profile',
  'writing',
  'project',
  'project_topic',
  'project_argument',
  'project_outline',
  'project_drafting',
  'project_review',
  'style_memory',
] as const;
export type GuideStage = (typeof GUIDE_STAGES)[number];

export const GUIDES: Record<GuideStage, string> = {
  overview: overviewGuide,
  triage: triageGuide,
  theory: theoryGuide,
  style: styleGuide,
  journal_profile: journalProfileGuide,
  writing: writingGuide,
  project: projectGuide,
  project_topic: projectTopicGuide,
  project_argument: projectArgumentGuide,
  project_outline: projectOutlineGuide,
  project_drafting: projectDraftingGuide,
  project_review: projectReviewGuide,
  style_memory: styleMemoryGuide,
};

