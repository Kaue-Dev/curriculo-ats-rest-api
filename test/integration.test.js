import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { ApiError } from '../src/errors.js';
import { createApp } from '../src/app.js';
import { readConfig } from '../src/config/env.js';
import { createPrisma } from '../src/db/prisma.js';
import { deleteExpiredAnalyses, RETENTION_MS } from '../src/services/retention.js';

const testDatabase = process.env.TEST_DATABASE_URL;
const report = {
  overallScore: 82,
  summary: 'Resumo fictício.',
  sections: [
    { title: 'Experiência', score: 80, tips: ['Inclua resultados mensuráveis.'] },
    { title: 'Habilidades', score: 76, tips: ['Dê contexto às ferramentas.'] },
    { title: 'Formação', score: 90, tips: ['Informe o ano de conclusão.'] },
  ],
};

async function multipart(name, bytes) {
  const data = new FormData();
  data.set('file', new Blob([bytes]), name);
  const request = new Request('http://localhost/', { method: 'POST', body: data });
  return { headers: { 'content-type': request.headers.get('content-type') }, payload: Buffer.from(await request.arrayBuffer()) };
}

test('sessão, upload, retenção e cobrança com PostgreSQL', { skip: !testDatabase }, async (context) => {
  const config = readConfig({
    NODE_ENV: 'test',
    DATABASE_URL: testDatabase,
    INTERNAL_API_TOKEN: 'interno-para-testes-de-integracao-apenas',
    ADMIN_TOKEN: 'administrativo-para-testes-de-integracao',
    FRONTEND_URL: 'https://ats.example.test',
    MP_ACCESS_TOKEN: 'test-token',
    PREMIUM_SOURCE_KEY: 'a'.repeat(64),
    MP_WEBHOOK_SECRET: 'test-webhook-secret',
    MP_WEBHOOK_URL: 'https://backend.example.test/webhooks/mercadopago',
  });
  const db = createPrisma(config.DATABASE_URL);
  const sessions = [];
  const orders = new Map();
  let paymentError = false;
  let generationError = false;
  let premiumCalls = 0;
  let paymentStatus = 'approved';
  const app = await createApp({
    prisma: db, config, logger: false,
    evaluate: async (text, preview) => {
      assert.match(text, /ANA EXEMPLO/);
      if (preview) {
        premiumCalls++;
        if (generationError) throw new ApiError(502, 'Falha de teste');
        await new Promise((resolve) => setTimeout(resolve, 75));
        return report;
      }
      const { title, score } = report.sections[2];
      return { ...report, sections: report.sections.slice(0, 2), lockedSections: [{ title, score }] };
    },
    provider: {
      createPreference: async (order) => {
        const paymentId = String(1000 + orders.size);
        orders.set(paymentId, order);
        return { preferenceId: 'fake-' + paymentId, checkoutUrl: 'https://www.mercadopago.com.br/checkout/' + paymentId };
      },
      fetchPayment: async (id) => {
        if (paymentError) {
          throw new ApiError(503, 'Provedor indisponível');
        }
        const order = orders.get(id);
        return {
          id, status: paymentStatus, external_reference: order.id, currency_id: 'BRL',
          transaction_amount: order.amountCents / 100,
          metadata: { checkout_order_id: order.id },
        };
      },
    },
  });
  context.after(async () => {
    await app.close();
    await db.session.deleteMany({ where: { id: { in: sessions } } });
    await db.$disconnect();
  });

  const internal = { 'x-internal-token': config.INTERNAL_API_TOKEN };
  const pdf = await readFile(new URL('./fixtures/curriculo.pdf', import.meta.url));
  const docx = await readFile(new URL('./fixtures/curriculo.docx', import.meta.url));
  let cookie;
  let firstId;
  let secondId;
  let checkoutId;

  async function upload(name, bytes, currentCookie = cookie) {
    const form = await multipart(name, bytes);
    return app.inject({
      method: 'POST', url: '/resume/evaluate', payload: form.payload,
      headers: { ...internal, ...form.headers, ...(currentCookie ? { cookie: currentCookie } : {}) },
    });
  }

  function request(method, url, payload, headers = {}) {
    return app.inject({
      method, url, payload,
      headers: { ...internal, ...(cookie ? { cookie } : {}), ...headers },
    });
  }

  function notify(paymentId) {
    const ts = String(Math.floor(Date.now() / 1_000));
    const requestId = 'test-notification';
    const digest = createHmac('sha256', config.MP_WEBHOOK_SECRET)
      .update(`id:${paymentId};request-id:${requestId};ts:${ts};`).digest('hex');
    return app.inject({
      method: 'POST', url: `/webhooks/mercadopago?data.id=${paymentId}&type=payment`, payload: { type: 'payment' },
      headers: { 'x-request-id': requestId, 'x-signature': `ts=${ts},v1=${digest}` },
    });
  }

  await context.test('inicializa a sessão no primeiro relatório e valida o tamanho no servidor', async () => {
    assert.equal((await app.inject('/health')).statusCode, 200);
    assert.equal((await app.inject('/credits')).statusCode, 403);
    assert.equal((await request('GET', '/resume/latest')).statusCode, 404);
    const result = await upload('curriculo.pdf', pdf);
    assert.equal(result.statusCode, 200, result.body);
    cookie = result.headers['set-cookie'].split(';')[0];
    assert.match(result.headers['set-cookie'], /HttpOnly; SameSite=Lax/);
    sessions.push(cookie.split('=')[1]);
    firstId = result.json().analysis.id;
    assert.equal(result.json().evaluation.sections.length, 2);
    const stored = await db.analysis.findUniqueOrThrow({ where: { id: firstId } });
    assert.equal(stored.resumeText, null);
    assert.ok(stored.premiumSource);
    assert.doesNotMatch(stored.premiumSource, /ANA EXEMPLO/);
    assert.equal(stored.complete, false);
    assert.doesNotMatch(result.body, /Formação|Informe o ano/);
    assert.equal((await request('POST', '/resume/unlock-latest', { analysisId: firstId })).statusCode, 402);
    assert.equal(premiumCalls, 0);
    assert.equal((await upload('curriculo.pdf', Buffer.alloc(5 * 1024 * 1024 + 1))).statusCode, 413);
    assert.equal((await upload('curriculo.docx', Buffer.from('docx inválido'))).statusCode, 422);
    assert.equal((await request('GET', '/resume/latest', undefined, { cookie: '' })).statusCode, 404);
  });

  await context.test('recupera o pedido e aguarda o webhook antes de entregar o relatório original', async () => {
    const route = '/payments/mercadopago/create-checkout';
    const created = await request('POST', route, { analysisId: firstId });
    assert.equal(created.statusCode, 200, created.body);
    checkoutId = created.json().checkoutId;
    assert.equal((await request('POST', route, { analysisId: firstId })).json().checkoutId, checkoutId);
    const second = await upload('curriculo.docx', docx);
    assert.equal(second.statusCode, 200, second.body);
    secondId = second.json().analysis.id;

    const statusRoute = `/payments/mercadopago/checkouts/${checkoutId}`;
    assert.equal((await request('GET', statusRoute)).json().status, 'pending');
    assert.equal((await request('GET', statusRoute, undefined, { cookie: '' })).statusCode, 404);
    paymentError = true;
    assert.equal((await notify('1000')).statusCode, 503);
    paymentError = false;

    for (const response of await Promise.all([notify('1000'), notify('1000')])) {
      assert.equal(response.statusCode, 200, response.body);
    }
    const status = (await request('GET', statusRoute)).json();
    assert.deepEqual([status.status, status.analysisId, status.unlocked, status.credits.balance], ['approved', firstId, false, 3]);
    assert.equal(premiumCalls, 0);
    generationError = true;
    assert.equal((await request('POST', '/resume/unlock-latest', { analysisId: firstId })).statusCode, 502);
    assert.equal((await request('GET', '/credits')).json().balance, 3);
    generationError = false;
    const unlocked = await request('POST', '/resume/unlock-latest', { analysisId: firstId });
    assert.equal(unlocked.statusCode, 200, unlocked.body);
    assert.equal(unlocked.json().credits.balance, 2);
    assert.equal((await db.analysis.findUniqueOrThrow({ where: { id: firstId } })).premiumSource, null);
    assert.equal((await request('GET', `/resume/latest?analysisId=${firstId}`)).json().evaluation.sections.length, 3);
    assert.equal((await request('GET', '/resume/latest')).json().analysis.id, secondId);
  });

  await context.test('desbloquear duas vezes consome somente um crédito', async () => {
    const payload = { analysisId: secondId };
    const callsBefore = premiumCalls;
    const responses = await Promise.all([
      request('POST', '/resume/unlock-latest', payload),
      request('POST', '/resume/unlock-latest', payload),
    ]);
    assert.deepEqual(responses.map((res) => res.statusCode).sort(), [200, 409]);
    assert.equal(responses.find((res) => res.statusCode === 200).json().credits.balance, 1);
    assert.equal(premiumCalls, callsBefore + 1);
    assert.equal(await db.creditUsage.count({ where: { analysisId: secondId } }), 1);
    await request('POST', '/credits/reset', undefined, { 'x-admin-token': config.ADMIN_TOKEN });
    assert.equal((await request('POST', '/resume/unlock-latest', payload)).statusCode, 200);
  });

  await context.test('recusa leitura após o prazo e elimina dados de todas as sessões', async () => {
    await db.analysis.update({ where: { id: firstId }, data: { createdAt: new Date(Date.now() - RETENTION_MS - 1) } });
    assert.equal((await request('GET', `/resume/latest?analysisId=${firstId}`)).statusCode, 404);
    assert.ok((await deleteExpiredAnalyses(db)).count >= 1);
    assert.equal(await db.analysis.findUnique({ where: { id: firstId } }), null);
    assert.equal((await request('GET', `/payments/mercadopago/checkouts/${checkoutId}`)).json().analysisId, null);
  });

  await context.test('baixa de estorno concluído é idempotente', async () => {
    paymentStatus = 'refunded';
    assert.equal((await notify('1000')).statusCode, 200);
    assert.equal((await notify('1000')).statusCode, 200);
    const reversals = await db.creditGrant.count({ where: { sessionId: sessions[0], reason: 'mercadopago_refund' } });
    assert.equal(reversals, 1);
    assert.equal((await request('GET', `/payments/mercadopago/checkouts/${checkoutId}`)).json().status, 'refunded');
  });
});
