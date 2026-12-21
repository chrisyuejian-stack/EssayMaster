import overviewGuide from '../../guides/00-overview.md';
import triageGuide from '../../guides/10-triage.md';
import theoryGuide from '../../guides/20-theory.md';
import styleGuide from '../../guides/30-style-cards.md';
import journalProfileGuide from '../../guides/40-journal-profile.md';
import writingGuide from '../../guides/50-writing-support.md';

export const GUIDE_STAGES = ['overview', 'triage', 'theory', 'style', 'journal_profile', 'writing'] as const;
export type GuideStage = (typeof GUIDE_STAGES)[number];

export const GUIDES: Record<GuideStage, string> = {
  overview: overviewGuide,
  triage: triageGuide,
  theory: theoryGuide,
  style: styleGuide,
  journal_profile: journalProfileGuide,
  writing: writingGuide,
};
