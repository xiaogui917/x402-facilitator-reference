import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Wallet } from 'ethers';
import { BASE_SEPOLIA_NETWORK, BASE_SEPOLIA_USDC, createFacilitatorServer } from '../facilitator.mjs';
import { createResourceServer } from '../resource-server.mjs';

async function withServer(server, run) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  try {
    return await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('GET /supported advertises exact on Base Sepolia', async () => {
  const core = { verify() {}, settle() {} };
  const server = createFacilitatorServer(core);
  await withServer(server, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/supported`);
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.ok(body.kinds.some((kind) => kind.scheme === 'exact' && kind.network === BASE_SEPOLIA_NETWORK));
  });
});

test('GET /paid returns 402 requirements and PAYMENT-REQUIRED', async () => {
  const server = createResourceServer({
    payTo: Wallet.createRandom().address,
    amount: '1000',
    facilitatorUrl: 'http://127.0.0.1:9',
  });
  await withServer(server, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/paid`);
    const body = await response.json();
    const required = JSON.parse(Buffer.from(response.headers.get('payment-required'), 'base64').toString('utf8'));
    assert.equal(response.status, 402);
    assert.equal(body.accepts[0].asset, BASE_SEPOLIA_USDC);
    assert.equal(required.accepts[0].maxAmountRequired, '1000');
  });
});

for (const [name, settlement] of [
  ['failed settlement', { success: false, errorReason: 'invalid_transaction_state', transaction: '', network: 'base-sepolia' }],
  ['pending settlement', { success: false, errorReason: 'settlement_pending', transaction: `0x${'12'.repeat(32)}`, network: 'base-sepolia' }],
  ['malformed success response', { success: true, transaction: 'not-a-hash', network: 'base-sepolia', payer: Wallet.createRandom().address }],
]) {
  test(`GET /paid fails closed on HTTP-200 ${name}`, async () => {
    const payer = Wallet.createRandom().address;
    const facilitator = createServer(async (request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(request.url === '/verify'
        ? { isValid: true, payer }
        : { ...settlement, payer }));
    });
    await withServer(facilitator, async (facilitatorUrl) => {
      const resource = createResourceServer({
        payTo: Wallet.createRandom().address,
        facilitatorUrl,
      });
      await withServer(resource, async (resourceUrl) => {
        const paymentPayload = { x402Version: 1, scheme: 'exact', network: 'base-sepolia', payload: {} };
        const response = await fetch(`${resourceUrl}/paid`, {
          headers: { 'x-payment': Buffer.from(JSON.stringify(paymentPayload)).toString('base64') },
        });
        const body = await response.json();
        assert.equal(response.status, 502);
        assert.equal(body.error, settlement.errorReason ?? 'invalid_settlement_response');
        assert.notEqual(body.data, 'paid resource');
        assert.equal(response.headers.get('payment-response'), null);
      });
    });
  });
}
