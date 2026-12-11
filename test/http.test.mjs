import test from 'node:test';
import assert from 'node:assert/strict';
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
