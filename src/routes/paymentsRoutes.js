import { UUID_PATTERN, findSession } from '../auth/session.js';
import { ApiError } from '../errors.js';
import { getCreditsBalance, hasUnlocked } from '../billing/credits.js';
import { applyPayment, getOrReserveCheckout } from '../payments/checkout.js';
import { getPaymentId, matchesPayment, verifyWebhook } from '../payments/mercadopago.js';
import { DEMO_PROVIDER } from '../services/portfolioDemo.js';
import { retainedAnalysis } from '../services/retention.js';

export async function paymentsRoutes(app, { prisma, config, provider }) {
  const activeProvider = config.PORTFOLIO_DEMO ? DEMO_PROVIDER : 'mercadopago';
  app.post('/payments/mercadopago/create-checkout', {
    config: { rateLimit: { max: 15, timeWindow: '1 minute' } },
  }, async (request) => {
    if (!provider && !config.PORTFOLIO_DEMO) throw new ApiError(503, 'O pagamento está indisponível.');
    const sessionId = await findSession(prisma, request, config);
    if (!sessionId) throw new ApiError(404, 'Análise indisponível ou expirada.');
    const analysisId = request.body?.analysisId;
    if (analysisId !== undefined && (typeof analysisId !== 'string' || !UUID_PATTERN.test(analysisId))) {
      throw new ApiError(400, 'Identificador da análise inválido.');
    }

    const { order, reserved } = await getOrReserveCheckout(prisma, sessionId, analysisId, config);
    if (!reserved) return { success: true, checkoutId: order.id, initPoint: order.checkoutUrl };
    try {
      const preference = config.PORTFOLIO_DEMO
        ? { checkoutUrl: new URL(`/checkout-demo/${order.id}`, config.FRONTEND_URL).href }
        : await provider.createPreference(order);
      await prisma.checkoutOrder.updateMany({
        where: { id: order.id, status: 'creating' },
        data: { ...preference, status: 'pending' },
      });
      return { success: true, checkoutId: order.id, initPoint: preference.checkoutUrl };
    } catch (error) {
      await prisma.checkoutOrder.updateMany({
        where: { id: order.id, status: 'creating' },
        data: { status: 'failed' },
      });
      throw error;
    }
  });

  app.get('/payments/mercadopago/checkouts/:id', async (request) => {
    const sessionId = await findSession(prisma, request, config);
    const { id } = request.params;
    if (!sessionId || !UUID_PATTERN.test(id)) throw new ApiError(404, 'Pedido indisponível.');

    const order = await prisma.checkoutOrder.findFirst({ where: { id, sessionId, provider: activeProvider } });
    if (!order) throw new ApiError(404, 'Pedido indisponível.');
    const hasExpired = ['creating', 'pending'].includes(order.status) && order.expiresAt <= new Date();
    const analysis = await prisma.analysis.findFirst({
      where: { id: order.analysisId, sessionId, ...retainedAnalysis() },
      select: { id: true },
    });
    return {
      success: true,
      status: hasExpired ? 'expired' : order.status,
      analysisId: analysis?.id ?? null,
      unlocked: analysis ? Boolean(await hasUnlocked(prisma, sessionId, analysis.id)) : false,
      credits: { balance: await getCreditsBalance(prisma, sessionId) },
    };
  });

  if (config.PORTFOLIO_DEMO) {
    app.post('/payments/demo/checkouts/:id/approve', {
      config: { rateLimit: { max: 15, timeWindow: '1 minute' } },
    }, async (request) => {
      const sessionId = await findSession(prisma, request, config);
      const { id } = request.params;
      if (!sessionId || !UUID_PATTERN.test(id)) throw new ApiError(404, 'Pedido indisponível.');
      const order = await prisma.checkoutOrder.findFirst({ where: { id, sessionId, provider: DEMO_PROVIDER } });
      if (!order) throw new ApiError(404, 'Pedido indisponível.');
      await applyPayment(prisma, order, { status: 'approved' }, `demo:${order.id}`);
      return { success: true };
    });
  }

  app.post('/webhooks/mercadopago', { config: { external: true } }, async (request) => {
    if (config.PORTFOLIO_DEMO || !provider) throw new ApiError(503, 'O pagamento está indisponível.');
    const query = request.query;
    const body = request.body;
    const paymentId = getPaymentId(query?.['data.id'] ?? body?.data?.id);
    if (!verifyWebhook({
      signature: request.headers['x-signature'],
      requestId: request.headers['x-request-id'],
      paymentId,
      secret: config.MP_WEBHOOK_SECRET,
    })) throw new ApiError(401, 'Notificação inválida.');

    const topic = query?.type ?? body?.type;
    if (topic && topic !== 'payment') return { ok: true };

    const payment = await provider.fetchPayment(paymentId);
    const orderId = payment?.external_reference;
    if (typeof orderId !== 'string' || !UUID_PATTERN.test(orderId)) return { ok: true };

    const order = await prisma.checkoutOrder.findUnique({ where: { id: orderId } });
    if (!order || order.provider !== 'mercadopago' || !matchesPayment(order, payment, paymentId, config)) {
      request.log.warn({ paymentId }, 'Pagamento sem pedido correspondente ou com dados divergentes.');
      return { ok: true };
    }
    await applyPayment(prisma, order, payment, paymentId);
    return { ok: true };
  });
}
