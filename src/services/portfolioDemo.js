import { readFile } from 'node:fs/promises';
import { ApiError } from '../errors.js';

export const DEMO_PROVIDER = 'portfolio_demo';
export const DEMO_RESUME_FILENAME = 'curriculo-exemplo.pdf';

let sample;
export function readDemoResume() {
  sample ??= readFile(new URL('../../assets/curriculo-exemplo.pdf', import.meta.url));
  return sample;
}

export async function selectDemoUpload(upload) {
  const expected = await readDemoResume();
  if (!expected.equals(upload.bytes)) {
    throw new ApiError(422, 'Use o currículo fictício disponível nesta demonstração.');
  }
  return { ...upload, name: DEMO_RESUME_FILENAME };
}

export async function reserveDemoGeminiRequest(db, limit) {
  const rows = await db.$queryRaw`
    INSERT INTO "DemoGeminiUsage" ("day", "calls")
    VALUES ((CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date, 1)
    ON CONFLICT ("day") DO UPDATE SET "calls" = "DemoGeminiUsage"."calls" + 1
    WHERE "DemoGeminiUsage"."calls" < ${limit}
    RETURNING "calls"
  `;
  if (rows.length === 0) {
    throw new ApiError(429, 'O limite diário da demonstração foi atingido. Volte amanhã para tentar novamente.');
  }
}
