import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import { matchesToken } from './auth/session.js';
import { ApiError } from './errors.js';
import { createMercadoPagoClient } from './payments/mercadopago.js';
import { paymentsRoutes } from './routes/paymentsRoutes.js';
import { resumeRoutes } from './routes/resumeRoutes.js';
import { extractResume, MAX_FILE_BYTES } from './services/extractResume.js';
import { createResumeEvaluator } from './services/resumeService.js';
import { registerRetention } from './services/retention.js';

export async function createApp({
  prisma,
  config,
  evaluate = createResumeEvaluator(config),
  extract = extractResume,
  provider = createMercadoPagoClient(config),
  logger = true,
}) {
  const app = Fastify({
    logger,
    bodyLimit: 64 * 1024,
    requestTimeout: 30_000,
    disableRequestLogging: true,
  });

  app.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    if (!request.routeOptions.config.external && config.INTERNAL_API_TOKEN &&
        !matchesToken(request.headers['x-internal-token'], config.INTERNAL_API_TOKEN)) {
      throw new ApiError(403, 'Acesso negado.');
    }
  });

  await app.register(rateLimit, { max: 180, timeWindow: '1 minute', hook: 'onRequest' });
  await app.register(multipart, {
    limits: { fileSize: MAX_FILE_BYTES, files: 1, fields: 0, parts: 2 },
    throwFileSizeLimit: true,
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ApiError) {
      return reply.code(error.statusCode).send({ error: error.message, reqId: request.id });
    }
    if (error.statusCode === 413 && error.code === 'FST_REQ_FILE_TOO_LARGE') {
      return reply.code(413).send({ error: 'Arquivo excede 5 MB.' });
    }
    if (error.statusCode >= 400 && error.statusCode < 500) {
      const message = error.statusCode === 429 ? 'Muitas solicitações. Tente novamente em instantes.' : 'Solicitação inválida.';
      return reply.code(error.statusCode).send({ error: message, reqId: request.id });
    }
    request.log.error({ code: error.code, name: error.name }, 'Erro interno na API.');
    return reply.code(500).send({ error: 'Erro interno. Tente novamente.', reqId: request.id });
  });

  app.get('/health', { config: { external: true } }, async () => ({ status: 'ok' }));
  await app.register(resumeRoutes, { prisma, config, evaluate, extract });
  await app.register(paymentsRoutes, { prisma, config, provider });
  registerRetention(app, prisma, { intervalMs: config.PORTFOLIO_DEMO ? 10 * 60_000 : 60_000 });
  return app;
}
