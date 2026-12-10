import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { extractResume } from '../src/services/extractResume.js';
import { completeReport, createResumeEvaluator, readReport, reportResponse, validatePreview } from '../src/services/resumeService.js';

const sections = [
  { title: 'Experiência', score: 80, tips: ['Inclua resultados mensuráveis.'] },
  { title: 'Habilidades', score: 76, tips: ['Dê contexto às ferramentas.'] },
  { title: 'Formação', score: 90, tips: ['Informe o ano de conclusão.'] },
];

test('extrai texto de um PDF simples e de um DOCX', async () => {
  for (const filename of ['curriculo.pdf', 'curriculo.docx']) {
    const bytes = await readFile(new URL(`./fixtures/${filename}`, import.meta.url));
    assert.match(await extractResume(bytes, filename), /ANA EXEMPLO/);
  }
});

test('retorna erro de arquivo inválido sem encaminhar detalhes do parser', async () => {
  await assert.rejects(extractResume(Buffer.from('documento inválido'), 'curriculo.docx'), { statusCode: 422 });
  assert.throws(() => extractResume(Buffer.from('documento inválido'), 'curriculo.txt'), { statusCode: 415 });
});

test('valida o contrato do provedor e mantém a mesma nota após desbloquear', () => {
  const { tips, ...locked } = sections[2];
  const report = validatePreview(JSON.stringify({ summary: 'Resumo de teste.', sections: sections.slice(0, 2), lockedSections: [locked] }));
  const completed = completeReport(report, JSON.stringify({ sections: [{ index: 0, tips }] }));
  const metadata = { id: 'analysis', filename: 'curriculo.pdf', createdAt: new Date() };
  const free = reportResponse(metadata, report, false, 0, null);
  const paid = reportResponse(metadata, completed, true, 2, null);

  assert.equal(free.evaluation.overallScore, 82);
  assert.equal(free.evaluation.overallScore, paid.evaluation.overallScore);
  assert.equal(free.evaluation.sections.length, 2);
  assert.equal(paid.evaluation.sections.length, 3);
  assert.equal(free.premium.lockedSectionsCount, 1);
  assert.equal(free.premium.lockedTipsCount, 0);
  assert.doesNotMatch(JSON.stringify(free), /Informe o ano|Formação/);
  assert.throws(() => validatePreview('resposta textual'));
  assert.throws(() => validatePreview(JSON.stringify({ summary: 'Inválido', sections: 'inválido' })));
  assert.throws(() => validatePreview(JSON.stringify({ summary: 'Inválido', sections: [sections[0], sections[0]] })));
});

test('converte uma resposta inválida do Gemini em falha recuperável', async (context) => {
  context.mock.method(globalThis, 'fetch', async () => Response.json({
    candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: '{}' }] } }],
  }));
  const evaluate = createResumeEvaluator({ GEMINI_API_KEY: 'test-key', GEMINI_MODEL: 'test-model', GEMINI_TIMEOUT_MS: 5_000 });
  await assert.rejects(evaluate('Currículo fictício'), { statusCode: 502 });
});

test('preserva a nota e as duas seções exibidas em uma análise antiga', () => {
  const { tips, ...locked } = sections[2];
  const previous = { overallScore: 71, summary: 'Prévia antiga', sections: sections.slice(0, 2), lockedSections: [locked] };
  const report = completeReport(previous, JSON.stringify({ sections: [{ index: 0, tips }] }));
  assert.deepEqual(report, { overallScore: 71, summary: 'Prévia antiga', sections });
  assert.throws(() => completeReport(previous, JSON.stringify({ sections: [{ index: 1, tips }] })));
});

test('corrige caracteres indevidos na prévia, nas seções premium e em relatórios salvos', () => {
  const preview = validatePreview(JSON.stringify({
    summary: 'Valorizou a experiãncia em WordPress e na Mærsk.',
    sections: [
      { title: 'Experiæncia Profissional', score: 85, tips: ['Destaque suas EXPERIÆNCIAS em projetos pessoais.'] },
    ],
    lockedSections: [{ title: 'Competæncias', score: 80 }],
  }));
  assert.equal(preview.summary, 'Valorizou a experiência em WordPress e na Mærsk.');
  assert.equal(preview.sections[0].title, 'Experiência Profissional');
  assert.deepEqual(preview.sections[0].tips, ['Destaque suas EXPERIÊNCIAS em projetos pessoais.']);
  assert.equal(preview.lockedSections[0].title, 'Competências');

  const completed = completeReport(preview, JSON.stringify({
    sections: [{ index: 0, tips: ['Indique uma experiência sem esconder o exemplo de experiÃªncia na Mærsk.'] }],
  }));
  assert.deepEqual(completed.sections[1].tips, ['Indique uma experiência sem esconder o exemplo de experiência na Mærsk.']);

  const stored = readReport({
    overallScore: 85,
    summary: 'Sobre sua Experiãncia profissional.',
    sections: [{ title: 'Experiӕncia', score: 85, tips: ['Descreva sua experiência em WordPress.'] }],
    lockedSections: [{ title: 'Referæncias', score: 80 }],
  });
  assert.equal(stored.summary, 'Sobre sua Experiência profissional.');
  assert.equal(stored.sections[0].title, 'Experiência');
  assert.equal(stored.lockedSections[0].title, 'Referências');

  const expectedFilename = 'Experiência - CV.pdf';
  const response = reportResponse({ id: 'analysis', filename: 'Experiãncia - CV.pdf' }, stored, false, 0, null);
  assert.equal(response.analysis.filename, expectedFilename);
});
