import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApp } from '../src/app.js';
import { readConfig } from '../src/config/env.js';
import { createPrisma } from '../src/db/prisma.js';
import { readDemoResume } from '../src/services/portfolioDemo.js';

const testDatabase = process.env.TEST_DATABASE_URL;

async function upload(app, headers, bytes, cookie) {
  const data = new FormData();
  data.set('file', new Blob([bytes]), 'exemplo.pdf');
  const request = new Request('http://localhost/', { method: 'POST', body: data });
  return app.inject({
    method: 'POST',
    url: '/resume/evaluate',
    headers: { ...headers, 'content-type': request.headers.get('content-type'), ...(cookie ? { cookie } : {}) },
    payload: Buffer.from(await request.arrayBuffer()),
  });
}

test('demo pública usa apenas o exemplo, valida sessão e mantém orçamento diário', { skip: !testDatabase }, async (context) => {
  const config = readConfig({
    NODE_ENV: 'test',
    PORTFOLIO_DEMO: 'true',
    DATABASE_URL: testDatabase,
    INTERNAL_API_TOKEN: 'somente-para-o-teste-do-portfolio',
    PREMIUM_SOURCE_KEY: 'a'.repeat(64),
    FRONTEND_URL: 'https://portfolio.example.test',
    DEMO_DAILY_GEMINI_LIMIT: '2',
  });
  const prisma = createPrisma(config.DATABASE_URL);
  const analysisSessions = [];
  let evaluations = 0;

  const preview = {
    overallScore: 76, summary: 'Prévia de teste.',
    sections: [{ title: 'Experiência', score: 78, tips: ['Detalhe os resultados.'] }, { title: 'Formação', score: 75, tips: ['Indique a instituição.'] }],
    lockedSections: [{ title: 'Competências', score: 75 }],
  };
  const app = await createApp({
    config, prisma, logger: false,
    evaluate: async (text, previous) => {
      evaluations++;
      assert.match(text, /CURRÍCULO FICTÍCIO/);
      if (!previous) return preview;
      const { lockedSections, ...base } = previous;
      return {
        ...base,
        sections: [...previous.sections, { title: 'Competências', score: 75, tips: ['Mostre a aplicação das ferramentas.'] }],
      };
    },
  });
  context.after(async () => {
    await app.close();
    await prisma.session.deleteMany({ where: { id: { in: analysisSessions } } });
    await prisma.$disconnect();
  });

  const internal = { 'x-internal-token': config.INTERNAL_API_TOKEN };
  const example = await app.inject({ method: 'GET', url: '/resume/demo-file', headers: internal });
  const bytes = await readDemoResume();
  assert.equal(example.statusCode, 200);
  assert.deepEqual(example.rawPayload, bytes);
  assert.equal((await upload(app, internal, Buffer.from('arquivo diferente'))).statusCode, 422);
  assert.equal(evaluations, 0);

  const report = await upload(app, internal, bytes);
  assert.equal(report.statusCode, 200, report.body);
  assert.equal(report.json().premium.offer.simulated, true);
  const cookie = report.headers['set-cookie'].split(';')[0];
  assert.match(cookie, /^cv_demo_session=/);
  analysisSessions.push(cookie.split('=')[1]);

  const analysisId = report.json().analysis.id;
  const headers = { ...internal, cookie };
  const purchase = await app.inject({ method: 'POST', url: '/payments/mercadopago/create-checkout', headers, payload: { analysisId } });
  assert.equal(purchase.statusCode, 200, purchase.body);
  const { checkoutId, initPoint } = purchase.json();
  assert.equal(initPoint, `https://portfolio.example.test/checkout-demo/${checkoutId}`);
  const approve = `/payments/demo/checkouts/${checkoutId}/approve`;
  assert.equal((await app.inject({ method: 'POST', url: approve, headers: internal })).statusCode, 404);
  const approvals = await Promise.all([1, 2].map(() => app.inject({ method: 'POST', url: approve, headers })));
  assert.deepEqual(approvals.map((response) => response.statusCode), [200, 200]);
  const balance = () => app.inject({ url: '/credits', headers });
  assert.equal((await balance()).json().balance, 3);

  const unlocked = await app.inject({ method: 'POST', url: '/resume/unlock-latest', headers, payload: { analysisId } });
  assert.equal(unlocked.statusCode, 200, unlocked.body);
  assert.equal(unlocked.json().premium.unlocked, true);
  assert.equal((await balance()).json().balance, 2);
  assert.equal((await upload(app, internal, bytes, cookie)).statusCode, 429);
  assert.equal(evaluations, 2);
});
