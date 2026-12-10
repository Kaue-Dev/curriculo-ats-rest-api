import { randomUUID } from 'node:crypto';
import { ensureSession, findSession, matchesToken, UUID_PATTERN } from '../auth/session.js';
import { getCreditsBalance, grantAdminCredits, hasUnlocked, resetAdminCredits, unlockWithCredit } from '../billing/credits.js';
import { withSessionLock } from '../db/prisma.js';
import { ApiError } from '../errors.js';
import { retainedAnalysis } from '../services/retention.js';
import { hasPremium, readReport, redactCommonIdentifiers, reportResponse } from '../services/resumeService.js';
import { DEMO_RESUME_FILENAME, readDemoResume, reserveDemoGeminiRequest, selectDemoUpload } from '../services/portfolioDemo.js';
import { protectPremiumSource, readPremiumSource } from '../services/premiumSource.js';

function getAnalysisId(value) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) throw new ApiError(400, 'Identificador da análise inválido.');
  return value;
}

function findAnalysis(db, sessionId, id) {
  return db.analysis.findFirst({
    where: { id, sessionId, ...retainedAnalysis() },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
}

function requireAnalysis(analysis) {
  if (!analysis) throw new ApiError(404, 'Análise indisponível ou expirada.');
  return analysis;
}

async function readUpload(request) {
  if (!request.isMultipart()) throw new ApiError(400, 'Envie um currículo pelo formulário.');
  let upload;
  for await (const part of request.parts()) {
    if (part.type !== 'file' || part.fieldname !== 'file') throw new ApiError(400, 'Envie somente um arquivo de currículo.');
    const name = part.filename.split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f]/g, '').slice(-255);
    upload = { name, bytes: await part.toBuffer() };
  }
  if (!upload?.bytes.length) throw new ApiError(400, 'Selecione um arquivo de currículo.');
  return upload;
}

export async function resumeRoutes(app, { prisma, config, evaluate, extract }) {
  const offer = config.MP_ACCESS_TOKEN || config.PORTFOLIO_DEMO
    ? { amountCents: config.priceCents, credits: config.CREDITS_PER_PURCHASE, simulated: config.PORTFOLIO_DEMO }
    : null;
  let activeEvaluations = 0;
  const respond = (analysis, report, unlocked, balance) => reportResponse(analysis, report, unlocked, balance, offer);
  async function withEvaluationSlot(work) {
    if (activeEvaluations >= config.MAX_CONCURRENT_EVALUATIONS) {
      throw new ApiError(503, 'Há muitas análises em andamento. Tente novamente em instantes.');
    }
    activeEvaluations++;
    try {
      return await work();
    } finally {
      activeEvaluations--;
    }
  }

  const evaluationsRateLimit = { config: { rateLimit: { max: config.EVALUATIONS_PER_MINUTE, timeWindow: '1 minute' } } };

  if (config.PORTFOLIO_DEMO) {
    app.get('/resume/demo-file', async (_request, reply) => {
      reply.type('application/pdf');
      reply.header('Content-Disposition', `attachment; filename="${DEMO_RESUME_FILENAME}"`);
      return readDemoResume();
    });
  }

  async function runEvaluation(text, report) {
    if (config.PORTFOLIO_DEMO) await reserveDemoGeminiRequest(prisma, config.DEMO_DAILY_GEMINI_LIMIT);
    return evaluate(text, report);
  }

  app.post('/resume/evaluate', evaluationsRateLimit, async (request, reply) => {
    return withEvaluationSlot(async () => {
      const input = await readUpload(request);
      const upload = config.PORTFOLIO_DEMO ? await selectDemoUpload(input) : input;
      const text = redactCommonIdentifiers(await extract(upload.bytes, upload.name));
      const report = await runEvaluation(text);
      const sessionId = await ensureSession(prisma, request, reply, config);
      const id = randomUUID();
      const locked = hasPremium(report);
      const premiumSource = locked ? protectPremiumSource(text, id, config.PREMIUM_SOURCE_KEY) : null;

      const analysis = await prisma.analysis.create({
        data: {
          id, sessionId, filename: upload.name, model: config.GEMINI_MODEL,
          evaluation: report, complete: !locked, premiumSource,
        },
      });
      return respond(analysis, report, !locked, await getCreditsBalance(prisma, sessionId));
    });
  });

  app.get('/resume/latest', async (request) => {
    const requestedId = getAnalysisId(request.query?.analysisId);
    const sessionId = await findSession(prisma, request, config);
    const analysis = requireAnalysis(sessionId && await findAnalysis(prisma, sessionId, requestedId));
    const report = readReport(analysis.evaluation);
    const [usage, balance] = await Promise.all([
      hasUnlocked(prisma, sessionId, analysis.id),
      getCreditsBalance(prisma, sessionId),
    ]);
    return respond(analysis, report, (!report.lockedSections?.length && Boolean(usage)) || !hasPremium(report), balance);
  });

  app.post('/resume/unlock-latest', evaluationsRateLimit, async (request) => {
    const requestedId = getAnalysisId(request.body?.analysisId);
    const sessionId = await findSession(prisma, request, config);
    if (!sessionId) throw new ApiError(404, 'Análise indisponível ou expirada.');

    const requestState = await withSessionLock(prisma, sessionId, async (tx) => {
      const analysis = requireAnalysis(await findAnalysis(tx, sessionId, requestedId));
      const report = readReport(analysis.evaluation);
      const balance = await getCreditsBalance(tx, sessionId);
      if (!hasPremium(report)) return { response: respond(analysis, report, true, balance) };

      // Older, already generated reports only need a credit, not another model call.
      if (!report.lockedSections?.length) {
        const access = await unlockWithCredit(tx, sessionId, analysis.id);
        if (!access.unlocked) throw new ApiError(402, 'Sem créditos para desbloquear.');
        return { response: respond(analysis, report, true, access.balance) };
      }

      if (balance === 0 && !await hasUnlocked(tx, sessionId, analysis.id)) {
        throw new ApiError(402, 'Sem créditos para desbloquear.');
      }
      const startedAt = new Date();
      const cutoff = new Date(startedAt.getTime() - config.GEMINI_TIMEOUT_MS - 15_000);
      const inProgress = await tx.analysis.findFirst({
        where: { sessionId, premiumStartedAt: { gt: cutoff } },
        select: { id: true },
      });
      if (inProgress) throw new ApiError(409, 'Já existe um relatório em geração. Aguarde e tente novamente.');

      await tx.analysis.update({ where: { id: analysis.id }, data: { premiumStartedAt: startedAt } });
      return { analysis, report, startedAt };
    });
    if (requestState.response) return requestState.response;

    const { analysis, report, startedAt } = requestState;
    try {
      const text = readPremiumSource(analysis, config.PREMIUM_SOURCE_KEY);
      const completed = await withEvaluationSlot(() => runEvaluation(text, report));
      return await withSessionLock(prisma, sessionId, async (tx) => {
        const current = requireAnalysis(await findAnalysis(tx, sessionId, analysis.id));
        if (current.premiumStartedAt?.getTime() !== startedAt.getTime()) {
          throw new ApiError(409, 'A geração foi reiniciada. Consulte o relatório novamente.');
        }
        const access = await unlockWithCredit(tx, sessionId, analysis.id);
        if (!access.unlocked) throw new ApiError(402, 'Sem créditos para desbloquear.');
        await tx.analysis.update({
          where: { id: analysis.id },
          data: {
            evaluation: completed, complete: true, resumeText: null,
            premiumSource: null, premiumStartedAt: null,
          },
        });
        return respond(current, completed, true, access.balance);
      });
    } catch (error) {
      await prisma.analysis.updateMany({
        where: { id: analysis.id, premiumStartedAt: startedAt },
        data: { premiumStartedAt: null },
      }).catch(() => request.log.warn('Não foi possível liberar a tentativa de geração agora.'));
      throw error;
    }
  });

  app.get('/credits', async (request) => {
    const sessionId = await findSession(prisma, request, config);
    return { success: true, balance: sessionId ? await getCreditsBalance(prisma, sessionId) : 0 };
  });

  async function adminSession(request) {
    if (!matchesToken(request.headers['x-admin-token'], config.ADMIN_TOKEN)) throw new ApiError(403, 'Acesso negado.');
    const sessionId = await findSession(prisma, request, config);
    if (!sessionId) throw new ApiError(404, 'Sessão indisponível.');
    return sessionId;
  }

  app.post('/credits/grant', async (request) => {
    const sessionId = await adminSession(request);
    const credits = request.body?.credits ?? 3;
    if (!Number.isInteger(credits) || credits < 1 || credits > 100) throw new ApiError(400, 'Quantidade de créditos inválida.');
    return { success: true, balance: await grantAdminCredits(prisma, sessionId, credits) };
  });

  app.post('/credits/reset', async (request) => {
    const sessionId = await adminSession(request);
    return { success: true, balance: await resetAdminCredits(prisma, sessionId) };
  });
}
