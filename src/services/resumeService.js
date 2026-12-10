import { GoogleGenAI } from '@google/genai';
import { z } from 'zod';
import { ApiError } from '../errors.js';
import { PREMIUM_PROMPT, PREVIEW_PROMPT, SYSTEM_PROMPT } from '../prompts/resumePrompt.js';

// Recover malformed Portuguese endings without transliterating names such as Mærsk.
const malformedEncia = /(?<![\p{L}\p{M}])(experi|compet|efici|excel|refer|flu|frequ|coer|consist)(?:Ãª|[ãæӕéèëẽ�])(ncias?)(?![\p{L}\p{M}])/giu;

function normalizeReportText(text) {
  return text.normalize('NFC').replace(malformedEncia, (_, stem, ending) => {
    const vowel = stem === stem.toUpperCase() ? 'Ê' : 'ê';
    return `${stem}${vowel}${ending}`;
  });
}

const generatedText = (limit) => z.string().trim().min(1).max(limit).transform(normalizeReportText);
const reportText = (limit) => z.string().min(1).max(limit).transform(normalizeReportText);
const score = z.number().int().min(0).max(100);
const sectionPlan = z.object({ title: generatedText(80), score });
const tips = z.array(generatedText(220)).min(1).max(3);
const previewSchema = z.object({
  summary: generatedText(400),
  sections: z.array(sectionPlan.extend({ tips })).min(1).max(2),
  lockedSections: z.array(sectionPlan).max(6),
});
const premiumSchema = z.object({
  sections: z.array(z.object({ index: z.number().int().min(0).max(15), tips })).min(1).max(16),
});
const legacyReport = z.object({
  overallScore: z.number().finite().min(0).max(100),
  summary: reportText(2_000),
  sections: z.array(z.object({
    title: reportText(200),
    score: z.number().finite().min(0).max(100),
    tips: z.array(reportText(1_000)).max(8),
  })).min(1).max(18),
  lockedSections: z.array(z.object({
    title: reportText(200),
    score: z.number().finite().min(0).max(100),
    tipCount: z.number().int().min(0).max(8).optional(),
  })).max(16).optional(),
});

function responseSchema(schema) {
  const { $schema, ...jsonSchema } = z.toJSONSchema(schema, { io: 'input' });
  return jsonSchema;
}

const previewResponse = responseSchema(previewSchema);
const premiumResponse = responseSchema(premiumSchema);

export function validatePreview(raw) {
  const output = previewSchema.parse(JSON.parse(raw));
  const all = [...output.sections, ...output.lockedSections];
  const titles = new Set(all.map(({ title }) => title.normalize('NFKC').toLocaleLowerCase('pt-BR')));
  if (titles.size !== all.length) throw new Error('O relatório contém seções repetidas.');
  const total = all.reduce((sum, entry) => sum + entry.score, 0);
  return { ...output, overallScore: Math.round(total / all.length) };
}

export function completeReport(preview, raw) {
  const { lockedSections, ...base } = preview;
  const output = premiumSchema.parse(JSON.parse(raw));
  const indexed = new Map(output.sections.map((section) => [section.index, section.tips]));
  if (output.sections.length !== lockedSections.length || indexed.size !== lockedSections.length) {
    throw new Error('Número incorreto de seções premium.');
  }
  const sections = lockedSections.map(({ title, score }, index) => {
    const tips = indexed.get(index);
    if (!tips) throw new Error('Seção premium ausente.');
    return { title, score, tips };
  });
  return { ...base, sections: [...base.sections, ...sections] };
}

export function redactCommonIdentifiers(text) {
  return text
    .replace(/\b[A-Z0-9._%+-]{1,64}@[A-Z0-9.-]{1,253}\.[A-Z]{2,24}\b/gi, '[e-mail informado]')
    .replace(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, '[documento omitido]')
    .replace(/(?<!\d)(?:\+55[ .-]?)?(?:\(\d{2}\)|\d{2})[ .-]?9?\d{4}[ .-]\d{4}(?!\d)/g, '[telefone informado]');
}

export function createResumeEvaluator(config) {
  const client = config.GEMINI_API_KEY ? new GoogleGenAI({ apiKey: config.GEMINI_API_KEY }) : null;
  return async (resumeText, preview = null) => {
    if (!client) throw new ApiError(503, 'Configure GEMINI_API_KEY no servidor para usar a análise.');
    const signal = AbortSignal.timeout(config.GEMINI_TIMEOUT_MS);
    const curriculum = redactCommonIdentifiers(resumeText);
    const contents = preview ? JSON.stringify({
      curriculum,
      previewSections: preview.sections,
      requestedSections: preview.lockedSections.map(({ title }, index) => ({ title, index })),
    }) : curriculum;

    let response;
    try {
      response = await client.models.generateContent({
        model: config.GEMINI_MODEL,
        contents,
        config: {
          systemInstruction: `${SYSTEM_PROMPT}\n\n${preview ? PREMIUM_PROMPT : PREVIEW_PROMPT}`,
          responseMimeType: 'application/json',
          responseJsonSchema: preview ? premiumResponse : previewResponse,
          maxOutputTokens: 4_096,
          abortSignal: signal,
        },
      });
    } catch (error) {
      if (signal.aborted) throw new ApiError(504, 'A análise demorou demais. Tente novamente.');
      if (error.status === 429) throw new ApiError(503, 'A IA atingiu a cota temporária. Tente novamente em instantes.');
      if ([400, 401, 403].includes(error.status) && /API_KEY|API key|PERMISSION_DENIED/i.test(error.message)) {
        throw new ApiError(503, 'O Gemini recusou a chave ou a permissão do projeto. Verifique a configuração.');
      }
      throw new ApiError(502, 'Falha ao consultar a IA. Tente novamente.');
    }

    try {
      return preview ? completeReport(preview, response.text) : validatePreview(response.text);
    } catch {
      throw new ApiError(502, 'A IA não retornou um relatório válido. Tente novamente.');
    }
  };
}

export function readReport(value) {
  const result = legacyReport.safeParse(value);
  if (!result.success) throw new ApiError(422, 'Este relatório não está disponível. Envie o currículo novamente.');
  return result.data;
}

export function hasPremium(report) {
  return report.sections.length > 2 || Boolean(report.lockedSections?.length);
}

export function reportResponse(analysis, report, unlocked, balance, offer) {
  const visible = unlocked ? report.sections : report.sections.slice(0, 2);
  const locked = unlocked ? [] : (report.lockedSections?.length ? report.lockedSections : report.sections.slice(2));
  return {
    success: true,
    analysis: {
      id: analysis.id,
      filename: analysis.filename && normalizeReportText(analysis.filename),
      createdAt: analysis.createdAt,
    },
    evaluation: { overallScore: report.overallScore, summary: report.summary, sections: visible },
    premium: {
      unlocked,
      offer,
      lockedSectionsCount: locked.length,
      lockedTipsCount: locked.reduce((total, item) => total + (item.tipCount ?? item.tips?.length ?? 0), 0),
    },
    credits: { balance },
  };
}
