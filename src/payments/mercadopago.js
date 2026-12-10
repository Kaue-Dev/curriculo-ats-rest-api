import { createHmac, timingSafeEqual } from 'node:crypto';
import { ApiError } from '../errors.js';

const PAYMENT_ID = /^\d{1,24}$/;
const MAX_TIMESTAMP_AGE_MS = 24 * 60 * 60_000;

export function getPaymentId(value) {
  if (typeof value !== 'string' && !Number.isSafeInteger(value)) return null;
  const id = String(value);
  return PAYMENT_ID.test(id) ? id : null;
}

export function verifyWebhook({ signature, requestId, paymentId, secret, now = Date.now() }) {
  if (!secret || typeof signature !== 'string' || typeof requestId !== 'string' ||
      !/^[\w-]{1,128}$/.test(requestId) || !getPaymentId(paymentId)) return false;

  const fields = new Map();
  for (const part of signature.split(',')) {
    const match = /^(ts|v1)=(\w+)$/.exec(part.trim());
    if (!match) continue;
    if (fields.has(match[1])) return false;
    fields.set(match[1], match[2]);
  }
  const timestamp = fields.get('ts') ?? '';
  const digest = fields.get('v1') ?? '';
  if (!/^\d{10}(?:\d{3})?$/.test(timestamp) || !/^[0-9a-f]{64}$/i.test(digest)) return false;
  const time = Number(timestamp) * (timestamp.length === 10 ? 1_000 : 1);
  if (time > now + 5 * 60_000 || now - time > MAX_TIMESTAMP_AGE_MS) return false;

  const manifest = `id:${paymentId};request-id:${requestId};ts:${timestamp};`;
  const expected = createHmac('sha256', secret).update(manifest).digest();
  return timingSafeEqual(expected, Buffer.from(digest, 'hex'));
}

function validCheckoutUrl(value) {
  if (typeof value !== 'string') return false;
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
    /(^|\.)mercadopago\.com(\.br)?$/.test(url.hostname);
}

export function createMercadoPagoClient(config, fetchPaymentApi = globalThis.fetch) {
  if (!config.MP_ACCESS_TOKEN) return null;

  async function request(path, body) {
    try {
      const response = await fetchPaymentApi(`https://api.mercadopago.com${path}`, {
        method: body ? 'POST' : 'GET',
        headers: {
          Authorization: `Bearer ${config.MP_ACCESS_TOKEN}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(8_000),
        redirect: 'error',
      });
      if (!response.ok) throw new Error('Falha do provedor de pagamento.');
      return await response.json();
    } catch {
      throw new ApiError(503, 'O serviço de pagamento está indisponível. Tente novamente.');
    }
  }

  function returnUrl(status, orderId) {
    const url = new URL('/', config.FRONTEND_URL);
    url.searchParams.set('mp', status);
    url.searchParams.set('checkout', orderId);
    url.hash = 'input-cv';
    return url.href;
  }

  return {
    async createPreference(order) {
      const data = await request('/checkout/preferences', {
        items: [{
          id: 'ats-credits',
          title: `Análise de currículo ATS (${order.credits} créditos)`,
          quantity: 1,
          currency_id: order.currency,
          unit_price: order.amountCents / 100,
        }],
        external_reference: order.id,
        metadata: { checkout_order_id: order.id },
        back_urls: {
          success: returnUrl('success', order.id),
          pending: returnUrl('pending', order.id),
          failure: returnUrl('failure', order.id),
        },
        auto_return: 'approved',
        notification_url: config.MP_WEBHOOK_URL,
        expires: true,
        expiration_date_from: order.createdAt.toISOString(),
        expiration_date_to: order.expiresAt.toISOString(),
        payment_methods: {
          excluded_payment_types: ['ticket', 'atm', 'debit_card', 'prepaid_card'].map((id) => ({ id })),
          installments: 1,
        },
        statement_descriptor: 'Curriculo ATS',
      });
      const url = config.MP_ENVIRONMENT === 'sandbox' ? data?.sandbox_init_point : data?.init_point;
      if (typeof data?.id !== 'string' || data.id.length > 128 || !validCheckoutUrl(url)) {
        throw new ApiError(502, 'O checkout retornou dados inválidos.');
      }
      return { preferenceId: data.id, checkoutUrl: url };
    },
    fetchPayment(paymentId) {
      return request(`/v1/payments/${paymentId}`);
    },
  };
}

export function matchesPayment(order, providerPayment, paymentId, config) {
  const amount = providerPayment?.transaction_amount;
  if ((typeof amount !== 'number' && typeof amount !== 'string') ||
      !/^\d{1,5}(\.\d{1,2})?$/.test(String(amount))) return false;
  return getPaymentId(providerPayment.id) === paymentId &&
    providerPayment.external_reference === order.id &&
    providerPayment.metadata?.checkout_order_id === order.id &&
    providerPayment.currency_id === order.currency &&
    Math.round(Number(amount) * 100) === order.amountCents &&
    (config.MP_ENVIRONMENT !== 'production' || providerPayment.live_mode === true) &&
    (!config.MP_COLLECTOR_ID || String(providerPayment.collector_id) === config.MP_COLLECTOR_ID);
}
