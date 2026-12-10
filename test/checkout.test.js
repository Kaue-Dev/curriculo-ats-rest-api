import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMercadoPagoClient, matchesPayment } from '../src/payments/mercadopago.js';

const checkoutOrder = {
  id: '853f552a-dab4-40a9-9085-daa646824f75',
  amountCents: 790,
  currency: 'BRL',
  credits: 3,
  createdAt: new Date('2026-12-10T12:00:00Z'),
  expiresAt: new Date('2026-12-10T12:30:00Z'),
};

test('checkout identifica só o pedido e configura os três retornos', async () => {
  const config = {
    MP_ACCESS_TOKEN: 'token-de-teste',
    MP_ENVIRONMENT: 'sandbox',
    MP_WEBHOOK_URL: 'https://api.example.test/webhooks/mercadopago',
    FRONTEND_URL: 'https://ats.example.test',
  };
  const client = createMercadoPagoClient(config, async (url, options) => {
    assert.equal(url, 'https://api.mercadopago.com/checkout/preferences');
    const payload = JSON.parse(options.body);
    assert.equal(payload.external_reference, checkoutOrder.id);
    assert.equal(payload.items[0].unit_price, 7.90);
    assert.equal(payload.notification_url, config.MP_WEBHOOK_URL);
    for (const status of ['success', 'failure', 'pending']) {
      const backUrl = new URL(payload.back_urls[status]);
      assert.equal(backUrl.searchParams.get('checkout'), checkoutOrder.id);
      assert.equal(backUrl.searchParams.get('mp'), status);
    }
    return Response.json({ id: 'test-preference', sandbox_init_point: 'https://sandbox.mercadopago.com.br/checkout/test' });
  });

  assert.deepEqual(await client.createPreference(checkoutOrder), {
    preferenceId: 'test-preference', checkoutUrl: 'https://sandbox.mercadopago.com.br/checkout/test',
  });
});

test('confere identidade, moeda, valor e referência do pagamento consultado', () => {
  const config = { MP_ENVIRONMENT: 'production', MP_COLLECTOR_ID: '42' };
  const payment = {
    id: '901',
    transaction_amount: 7.9,
    currency_id: 'BRL',
    external_reference: checkoutOrder.id,
    metadata: { checkout_order_id: checkoutOrder.id },
    collector_id: 42,
    live_mode: true,
  };
  assert.ok(matchesPayment(checkoutOrder, payment, '901', config));
  assert.equal(matchesPayment(checkoutOrder, { ...payment, transaction_amount: 1 }, '901', config), false);
  assert.equal(matchesPayment(checkoutOrder, { ...payment, currency_id: 'USD' }, '901', config), false);
  assert.equal(matchesPayment(checkoutOrder, { ...payment, collector_id: 54 }, '901', config), false);
  assert.equal(matchesPayment(checkoutOrder, { ...payment, metadata: {} }, '901', config), false);
});
