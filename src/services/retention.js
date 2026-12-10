export const RETENTION_MS = 24 * 60 * 60_000;

export function retainedAnalysis(now = new Date()) {
  return { createdAt: { gt: new Date(now.getTime() - RETENTION_MS) } };
}

export function deleteExpiredAnalyses(prisma, now = new Date()) {
  return prisma.analysis.deleteMany({ where: { createdAt: { lte: new Date(now.getTime() - RETENTION_MS) } } });
}

export function registerRetention(app, prisma, { intervalMs = 60_000 } = {}) {
  let timer;
  let pending;
  function cleanup() {
    pending ??= deleteExpiredAnalyses(prisma)
      .catch(() => app.log.error('Falha ao excluir análises expiradas.'))
      .finally(() => { pending = undefined; });
    return pending;
  }

  app.addHook('onReady', async () => {
    await cleanup();
    timer = setInterval(cleanup, intervalMs);
    timer.unref();
  });
  app.addHook('onClose', async () => {
    clearInterval(timer);
    await pending;
  });
}
