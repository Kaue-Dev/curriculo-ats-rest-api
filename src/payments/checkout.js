import { withSessionLock } from '../db/prisma.js';
import { getCreditsBalance, hasUnlocked, unlockWithCredit } from '../billing/credits.js';
import { retainedAnalysis } from '../services/retention.js';
import { hasPremium, readReport } from '../services/resumeService.js';
import { DEMO_PROVIDER } from '../services/portfolioDemo.js';
import { ApiError } from '../errors.js';

const CHECKOUT_LIFETIME_MS = 30 * 60_000;
const CREATING_TIMEOUT_MS = 30_000;

export async function getOrReserveCheckout(prisma, sessionId, analysisId, config) {
  const provider = config.PORTFOLIO_DEMO ? DEMO_PROVIDER : 'mercadopago';
  return withSessionLock(prisma, sessionId, async (tx) => {
    const now = new Date();
    const analysis = await tx.analysis.findFirst({
      where: { id: analysisId, sessionId, ...retainedAnalysis(now) },
      orderBy: { createdAt: 'desc' },
    });
    if (!analysis) throw new ApiError(404, 'Análise indisponível ou expirada.');
    if (!hasPremium(readReport(analysis.evaluation)) || await hasUnlocked(tx, sessionId, analysis.id)) {
      throw new ApiError(409, 'Esta análise já está disponível por completo.');
    }
    if (await getCreditsBalance(tx, sessionId) > 0) {
      throw new ApiError(409, 'Você já tem créditos para desbloquear esta análise. Atualize a página.');
    }

    const active = await tx.checkoutOrder.findFirst({
      where: {
        sessionId, analysisId: analysis.id, provider, expiresAt: { gt: now },
        OR: [
          { status: 'pending' },
          { status: 'creating', updatedAt: { gt: new Date(now.getTime() - CREATING_TIMEOUT_MS) } },
        ],
      },
      orderBy: { createdAt: 'desc' },
    });
    if (active?.status === 'creating') throw new ApiError(409, 'O checkout está sendo preparado. Tente novamente.');
    if (active?.checkoutUrl) return { order: active, reserved: false };

    const order = await tx.checkoutOrder.create({
      data: {
        sessionId, analysisId: analysis.id, provider, createdAt: now,
        amountCents: config.priceCents, currency: 'BRL', credits: config.CREDITS_PER_PURCHASE,
        expiresAt: new Date(now.getTime() + CHECKOUT_LIFETIME_MS),
      },
    });
    return { order, reserved: true };
  });
}

export async function applyPayment(prisma, order, payment, paymentId) {
  return withSessionLock(prisma, order.sessionId, async (tx) => {
    const current = await tx.checkoutOrder.findUniqueOrThrow({ where: { id: order.id } });
    if (current.status === 'refunded') return;
    if (current.provider === DEMO_PROVIDER && current.status !== 'approved' &&
        (current.status !== 'pending' || current.expiresAt <= new Date())) {
      throw new ApiError(409, 'Pedido de demonstração expirado.');
    }

    if (['refunded', 'charged_back'].includes(payment.status)) {
      if (current.status !== 'approved' || current.paymentId !== paymentId) return;
      await tx.creditGrant.create({
        data: { sessionId: current.sessionId, credits: -current.credits, reason: 'mercadopago_refund' },
      });
      await tx.checkoutOrder.update({ where: { id: current.id }, data: { status: 'refunded' } });
      return;
    }

    if (current.status === 'approved') return;
    if (['rejected', 'cancelled'].includes(payment.status)) {
      await tx.checkoutOrder.update({ where: { id: current.id }, data: { status: 'failed' } });
      return;
    }
    if (payment.status !== 'approved') return;

    await tx.checkoutOrder.update({
      where: { id: current.id },
      data: { paymentId, status: 'approved' },
    });
    await tx.creditGrant.create({
      data: { sessionId: current.sessionId, credits: current.credits, reason: current.provider },
    });

    const analysis = await tx.analysis.findFirst({
      where: { id: current.analysisId, sessionId: current.sessionId, complete: true, ...retainedAnalysis() },
      select: { id: true },
    });
    if (analysis) await unlockWithCredit(tx, current.sessionId, analysis.id);
  });
}
