import { z } from 'zod';
import { FACETS, NOTE_KINDS, NOTE_TARGETS, PAGE_QUALITIES, SECTION_TYPES, TEXT_SOURCES } from './shared/constants';

const shortText = z.string().trim().max(500);
const longText = z.string().trim().max(20000);

export const authorSchema = z.object({
  name: z.string().trim().min(1).max(100),
  affiliation: z.string().trim().max(300).optional().nullable(),
});

/** 可编辑的题录字段（全部可选）。 */
export const bibliographicPatchSchema = z
  .object({
    title: z.string().trim().min(1).max(500),
    title_en: shortText.nullable(),
    subtitle: shortText.nullable(),
    authors: z.array(authorSchema).max(30),
    journal_id: z.string().max(64).nullable(),
    pub_year: z.number().int().min(1900).max(2100).nullable(),
    volume: z.string().max(20).nullable(),
    issue: z.string().max(20).nullable(),
    page_start: z.string().max(20).nullable(),
    page_end: z.string().max(20).nullable(),
    doi: z.string().max(200).nullable(),
    clc_code: z.string().max(100).nullable(),
    fund: z.string().max(2000).nullable(),
    keywords: z.array(z.string().trim().min(1).max(60)).max(30),
    abstract: longText.nullable(),
    language: z.enum(['zh', 'en']),
    printed_page_offset: z.number().int().min(-5000).max(5000).nullable(),
  })
  .partial();
export type BibliographicPatch = z.infer<typeof bibliographicPatchSchema>;

export const createPaperSchema = bibliographicPatchSchema.extend({
  title: z.string().trim().min(1).max(500),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  file_size: z.number().int().positive(),
  page_count: z.number().int().min(1).max(2000),
});
export type CreatePaperInput = z.infer<typeof createPaperSchema>;

export const pageSchema = z.object({
  pdf_page: z.number().int().min(1),
  printed_page: z.string().max(20).nullable().optional(),
  body_text: z.string().max(200000),
  footnote_text: z.string().max(100000).default(''),
  text_source: z.enum(TEXT_SOURCES).default('pdfjs'),
  quality: z.enum(PAGE_QUALITIES).default('ok'),
});
export type PageInput = z.infer<typeof pageSchema>;
export const pagesUploadSchema = z.object({
  pages: z.array(pageSchema).min(1).max(2000),
  printed_page_offset: z.number().int().min(-5000).max(5000).nullable().optional(),
});

export const sectionOutlineItemSchema = z.object({
  heading: z.string().trim().min(1).max(200).describe('章节标题原文，如“一、问题的提出”'),
  section_type: z.enum(SECTION_TYPES).optional().describe('章节功能类型'),
  pdf_page_start: z.number().int().min(1),
  pdf_page_end: z.number().int().min(1),
});

export const analysisSchema = z.object({
  core_question: longText.optional().describe('研究问题：用一两句话写出作者要解释的困惑/问题'),
  core_argument: longText.optional().describe('核心论点：作者给出的回答与主要发现'),
  research_design: longText.optional().describe('研究设计：方法、案例/数据选择、分析单位'),
  contributions: z.array(z.string().trim().min(1).max(1000)).max(10).optional().describe('作者自称的理论/经验贡献'),
  limitations: longText.optional().describe('局限与未解决问题（作者自述或阅读中发现）'),
  section_outline: z.array(sectionOutlineItemSchema).max(60).optional().describe('章节大纲及其 PDF 页码范围'),
});
export type AnalysisInput = z.infer<typeof analysisSchema>;

export const notePayloadSchema = z.object({
  target_type: z.enum(NOTE_TARGETS),
  target_id: z.string().max(64).nullable().optional(),
  kind: z.enum(NOTE_KINDS).default('opinion'),
  content: z.string().trim().min(1).max(20000),
  session_id: z.string().max(64).nullable().optional(),
});

export const termPayloadSchema = z.object({
  facet: z.enum(FACETS),
  name: z.string().trim().min(1).max(60),
  description: z.string().trim().max(2000).nullable().optional(),
  parent_id: z.string().max(64).nullable().optional(),
  aliases: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
});

export const journalPayloadSchema = z.object({
  name_zh: z.string().trim().min(1).max(200),
  name_en: z.string().trim().max(200).nullable().optional(),
  language: z.enum(['zh', 'en']),
  tier: z.enum(['CSSCI', 'CSSCI_EXT', 'SSCI', 'OTHER']),
  tier_list_version: z.string().max(50).nullable().optional(),
  journal_group: z.enum(['theory', 'policy', 'area', 'adjacent']).nullable().optional(),
  sponsor: z.string().max(200).nullable().optional(),
  citation_style: longText.nullable().optional(),
  submission_notes: longText.nullable().optional(),
});
