import { Worker } from 'node:worker_threads';
import { ApiError } from '../errors.js';

export const MAX_FILE_BYTES = 5 * 1024 * 1024;
const EXTRACT_TIMEOUT_MS = 12_000;

export function extractResume(bytes, filename) {
  const extension = filename.toLowerCase().split('.').pop();
  if (extension !== 'pdf' && extension !== 'docx') {
    throw new ApiError(415, 'Envie um arquivo PDF ou DOCX.');
  }

  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./extractWorker.js', import.meta.url), {
      workerData: { bytes, extension },
      resourceLimits: { maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 16 },
    });
    const invalid = () => new ApiError(422, 'Não foi possível ler o arquivo. Verifique se ele abre e se o texto é selecionável.');
    const timer = setTimeout(() => {
      reject(new ApiError(422, 'O arquivo demorou demais para ser lido.'));
      void worker.terminate();
    }, EXTRACT_TIMEOUT_MS);

    worker.once('message', ({ text, message }) => {
      clearTimeout(timer);
      if (typeof text === 'string') resolve(text);
      else reject(message ? new ApiError(422, message) : invalid());
      void worker.terminate();
    });
    worker.once('error', () => {
      clearTimeout(timer);
      reject(invalid());
    });
    worker.once('exit', () => {
      clearTimeout(timer);
      reject(invalid());
    });
  });
}
