import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { ApiError } from '../errors.js';

const ALGORITHM = 'aes-256-gcm';

export function protectPremiumSource(text, analysisId, key) {
  if (!key) throw new ApiError(503, 'O armazenamento temporário da análise está indisponível.');
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGORITHM, Buffer.from(key, 'hex'), iv);
  cipher.setAAD(Buffer.from(analysisId));
  const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
}

export function readPremiumSource(analysis, key) {
  if (!analysis.premiumSource && analysis.resumeText) return analysis.resumeText;
  if (key && analysis.premiumSource) {
    try {
      const data = Buffer.from(analysis.premiumSource, 'base64');
      const decipher = createDecipheriv(ALGORITHM, Buffer.from(key, 'hex'), data.subarray(0, 12));
      decipher.setAAD(Buffer.from(analysis.id));
      decipher.setAuthTag(data.subarray(12, 28));
      return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
    } catch {
      // The original draft is unusable after corruption or a key rotation.
    }
  }
  throw new ApiError(422, 'O texto desta análise não está disponível. Envie o currículo novamente.');
}
