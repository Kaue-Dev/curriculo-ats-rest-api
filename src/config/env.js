import { z } from 'zod';

const optional = (schema) => z.preprocess((value) => value === '' ? undefined : value, schema.optional());
const integer = (min, max, fallback) => z.coerce.number().int().min(min).max(max).default(fallback);
const httpUrl = z.url({ protocol: /^https?$/ }).refine((value) => {
  const url = new URL(value);
  return !url.username && !url.password;
});
const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: integer(1, 65535, 3001),
  DATABASE_URL: z.url({ protocol: /^postgres(?:ql)?$/ }),
  INTERNAL_API_TOKEN: optional(z.string().min(32)),
  ADMIN_TOKEN: optional(z.string().min(32)),
  FRONTEND_URL: httpUrl.default('http://localhost:3000'),
  SESSION_COOKIE_NAME: z.string().regex(/^[a-zA-Z0-9_-]+$/).default('cv_session'),
  GEMINI_API_KEY: optional(z.string().min(1)),
  PREMIUM_SOURCE_KEY: optional(z.string().regex(/^[0-9a-f]{64}$/i)),
  GEMINI_MODEL: z.string().regex(/^[a-zA-Z0-9_.-]+$/).default('gemini-3.5-flash-lite'),
  GEMINI_TIMEOUT_MS: integer(1000, 60000, 45000),
  PORTFOLIO_DEMO: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  DEMO_DAILY_GEMINI_LIMIT: integer(2, 1_000, 20),
  EVALUATIONS_PER_MINUTE: integer(1, 120, 20),
  MAX_CONCURRENT_EVALUATIONS: integer(1, 16, 4),
  MP_ACCESS_TOKEN: optional(z.string().min(1)),
  MP_WEBHOOK_SECRET: optional(z.string().min(1)),
  MP_WEBHOOK_URL: optional(httpUrl),
  MP_COLLECTOR_ID: optional(z.string().regex(/^\d+$/)),
  MP_ENVIRONMENT: z.enum(['sandbox', 'production']).default('sandbox'),
  PRICE_BRL: z.string().regex(/^\d{1,5}(\.\d{1,2})?$/).refine((value) => Number(value) > 0).default('7.90'),
  CREDITS_PER_PURCHASE: integer(1, 100, 3),
}).superRefine((env, ctx) => {
  function requireField(name, condition) {
    if (!condition) ctx.addIssue({ code: 'custom', path: [name], message: 'Configuração obrigatória ou inválida para este ambiente.' });
  }

  if (env.GEMINI_API_KEY) requireField('PREMIUM_SOURCE_KEY', env.PREMIUM_SOURCE_KEY);

  if (env.NODE_ENV === 'production') {
    requireField('INTERNAL_API_TOKEN', env.INTERNAL_API_TOKEN);
    requireField('GEMINI_API_KEY', env.GEMINI_API_KEY);
    requireField('FRONTEND_URL', env.FRONTEND_URL.startsWith('https://'));
  }
  if (env.PORTFOLIO_DEMO) {
    requireField('INTERNAL_API_TOKEN', env.INTERNAL_API_TOKEN);
    if (env.MP_ACCESS_TOKEN || env.MP_WEBHOOK_SECRET || env.MP_WEBHOOK_URL || env.MP_COLLECTOR_ID) {
      ctx.addIssue({ code: 'custom', path: ['PORTFOLIO_DEMO'], message: 'Use a demonstração separadamente das credenciais Mercado Pago.' });
    }
  }
  if (env.MP_ACCESS_TOKEN || env.MP_WEBHOOK_SECRET || env.MP_WEBHOOK_URL) {
    requireField('MP_ACCESS_TOKEN', env.MP_ACCESS_TOKEN);
    requireField('MP_WEBHOOK_SECRET', env.MP_WEBHOOK_SECRET);
    requireField('MP_WEBHOOK_URL', env.MP_WEBHOOK_URL?.startsWith('https://'));
    requireField('FRONTEND_URL', env.FRONTEND_URL.startsWith('https://'));
    if (env.MP_ENVIRONMENT === 'production') {
      requireField('MP_COLLECTOR_ID', env.MP_COLLECTOR_ID);
    }
  }
});

export function readConfig(env = process.env) {
  const result = schema.safeParse(env);
  if (!result.success) {
    const fields = [...new Set(result.error.issues.map((issue) => issue.path.join('.')))];
    throw new Error(`Revise a configuração: ${fields.join(', ')}.`);
  }
  return Object.freeze({
    ...result.data,
    SESSION_COOKIE_NAME: result.data.PORTFOLIO_DEMO ? 'cv_demo_session' : result.data.SESSION_COOKIE_NAME,
    production: result.data.NODE_ENV === 'production',
    priceCents: Math.round(Number(result.data.PRICE_BRL) * 100),
  });
}
