import { parentPort, workerData } from 'node:worker_threads';
import { createRequire } from 'node:module';
import { dirname, join, sep } from 'node:path';
import yauzl from 'yauzl';
import { SaxesParser } from 'saxes';

const MAX_TEXT_CHARS = 32_000;
const MAX_PDF_PAGES = 30;
const MAX_ZIP_ENTRIES = 1_000;
const MAX_XML_BYTES = 8 * 1024 * 1024;
const wordNamespaces = new Set([
  'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  'http://purl.oclc.org/ooxml/wordprocessingml/main',
]);

class ExtractionError extends Error {}

function append(state, text) {
  state.length += text.length;
  if (state.length > MAX_TEXT_CHARS) {
    throw new ExtractionError('O documento contém texto demais. Envie uma versão mais curta do currículo.');
  }
  state.parts.push(text);
}

async function extractPdf(bytes, state) {
  if (!Buffer.from(bytes.subarray(0, 1024)).includes('%PDF-')) throw new Error('Formato PDF inválido.');

  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const require = createRequire(import.meta.url);
  const pdfjs = dirname(require.resolve('pdfjs-dist/package.json'));
  const task = getDocument({
    data: bytes,
    isEvalSupported: false,
    disableFontFace: true,
    useSystemFonts: false,
    useWasm: false,
    standardFontDataUrl: join(pdfjs, 'standard_fonts') + sep,
    cMapUrl: join(pdfjs, 'cmaps') + sep,
    cMapPacked: true,
  });

  try {
    const pdf = await task.promise;
    if (pdf.numPages > MAX_PDF_PAGES) {
      throw new ExtractionError(`Envie um PDF com até ${MAX_PDF_PAGES} páginas.`);
    }

    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const reader = page.streamTextContent().getReader();
      try {
        for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
          for (const item of chunk.value.items) {
            if ('str' in item) append(state, item.str + (item.hasEOL ? '\n' : ' '));
          }
        }
      } finally {
        await reader.cancel();
        page.cleanup();
      }
      append(state, '\n');
    }
  } finally {
    await task.destroy();
  }
}

function openDocx(bytes) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(Buffer.from(bytes), { autoClose: false, lazyEntries: true }, (error, zip) => {
      if (error) reject(error);
      else resolve(zip);
    });
  });
}

function findDocument(zip) {
  return new Promise((resolve, reject) => {
    let document;
    zip.once('error', reject);
    zip.on('entry', (entry) => {
      if (entry.fileName === 'word/document.xml') {
        if (document || entry.uncompressedSize > MAX_XML_BYTES) {
          reject(new Error('Estrutura DOCX inválida.'));
          return;
        }
        document = entry;
      }
      zip.readEntry();
    });
    zip.once('end', () => {
      if (document) resolve(document);
      else reject(new Error('Documento ausente.'));
    });
    zip.readEntry();
  });
}

async function extractDocx(bytes, state) {
  const zip = await openDocx(bytes);
  try {
    if (zip.entryCount > MAX_ZIP_ENTRIES) throw new Error('DOCX excede o limite de arquivos internos.');
    const document = await findDocument(zip);
    const stream = await new Promise((resolve, reject) => {
      zip.openReadStream(document, (error, input) => error ? reject(error) : resolve(input));
    });
    const parser = new SaxesParser({ xmlns: true });
    let inText = false;
    parser.on('doctype', () => { throw new Error('Declarações DTD não são aceitas.'); });
    parser.on('opentag', (tag) => {
      if (!wordNamespaces.has(tag.uri)) return;
      if (tag.local === 't') inText = true;
      if (tag.local === 'br' || tag.local === 'tab') append(state, ' ');
    });
    parser.on('text', (value) => { if (inText) append(state, value); });
    parser.on('closetag', (tag) => {
      if (!wordNamespaces.has(tag.uri)) return;
      if (tag.local === 't') inText = false;
      if (tag.local === 'p') append(state, '\n');
    });
    let size = 0;
    const decoder = new TextDecoder('utf-8', { fatal: true });
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > MAX_XML_BYTES) throw new Error('Documento excede o limite descompactado.');
      parser.write(decoder.decode(chunk, { stream: true }));
    }
    parser.write(decoder.decode()).close();
  } finally {
    zip.close();
  }
}

try {
  const { bytes, extension } = workerData;
  const state = { length: 0, parts: [] };
  if (extension === 'pdf') await extractPdf(bytes, state);
  else await extractDocx(bytes, state);

  const text = state.parts.join('').replace(/\u0000/g, '').trim();
  if (!text) {
    throw new ExtractionError('O arquivo não tem texto legível. Envie um DOCX ou PDF com texto selecionável.');
  }
  parentPort.postMessage({ text });
} catch (error) {
  parentPort.postMessage({ message: error instanceof ExtractionError ? error.message : null });
}
