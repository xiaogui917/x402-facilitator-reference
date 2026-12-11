import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, request as httpRequest } from 'node:http';
import { Wallet } from 'ethers';
import { BASE_SEPOLIA_USDC, PaymentError, createFacilitatorServer } from '../facilitator.mjs';
import { createPaymentRequirements, createResourceServer } from '../resource-server.mjs';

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

async function readBody(request) {
  let input = '';
  request.setEncoding('utf8');
  for await (const chunk of request) input += chunk;
  return JSON.parse(input);
}

function rawGet(port, hostHeader) {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: '127.0.0.1',
      port,
      path: '/paid',
      headers: { host: hostHeader },
      agent: false,
    }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(body) }));
    });
    request.on('error', reject);
    request.end();
  });
}

test('GET /supported advertises only the implemented v1 exact Base Sepolia kind', async () => {
  const core = { verify() {}, settle() {} };
  const server = createFacilitatorServer(core);
  await withServer(server, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/supported`);
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.deepEqual(body.kinds, [{ x402Version: 1, scheme: 'exact', network: 'base-sepolia' }]);
    assert.equal('networks' in body, false);
    assert.equal('extensions' in body, false);
    assert.equal('signers' in body, false);
  });
});

test('malformed Host returns 400 and the resource-server process serves a subsequent request', async () => {
  const resourceServerUrl = new URL('../resource-server.mjs', import.meta.url).href;
  const source = `
    import { createResourceServer } from ${JSON.stringify(resourceServerUrl)};
    const server = createResourceServer({ payTo: '0x0000000000000000000000000000000000000001' });
    server.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ port: server.address().port })));
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', source], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });

  try {
    const { port } = await new Promise((resolve, reject) => {
      child.stdout.on('data', () => {
        const line = stdout.split('\n')[0];
        try {
          resolve(JSON.parse(line));
        } catch {}
      });
      child.once('error', reject);
      child.once('exit', (code) => reject(new Error(`resource-server child exited ${code}: ${stderr}`)));
    });

    const malformed = await rawGet(port, '[');
    assert.equal(malformed.status, 400);
    assert.deepEqual(malformed.body, {
      error: 'invalid_request_url',
      message: 'Request URL or Host header is invalid.',
    });
    assert.equal(child.exitCode, null);

    const normal = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(normal.status, 200);
    assert.deepEqual(await normal.json(), { ok: true });
    assert.equal(child.exitCode, null);
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
    }
  }
});

test('POST /verify rejects missing or inconsistent facilitator version envelopes', async () => {
  let calls = 0;
  const server = createFacilitatorServer({
    verify: async () => { calls += 1; return { isValid: true }; },
    settle: async () => ({ success: true }),
  });
  await withServer(server, async (baseUrl) => {
    for (const body of [
      { paymentPayload: { x402Version: 1 }, paymentRequirements: {} },
      { x402Version: 2, paymentPayload: { x402Version: 1 }, paymentRequirements: {} },
    ]) {
      const response = await fetch(`${baseUrl}/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const result = await response.json();
      assert.equal(response.status, 400);
      assert.deepEqual(result, {
        isValid: false,
        invalidReason: 'unsupported_version',
        invalidMessage: 'The request and payment payload must both use x402 version 1.',
        payer: '',
      });
    }
  });
  assert.equal(calls, 0);
});

test('POST /verify rejects a null outer JSON envelope as a client error', async () => {
  const server = createFacilitatorServer({ verify: async () => assert.fail('verify must not run') });
  await withServer(server, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'null',
    });
    const result = await response.json();
    assert.equal(response.status, 400);
    assert.deepEqual(result, {
      isValid: false,
      invalidReason: 'invalid_payment',
      invalidMessage: 'Request envelope must be a JSON object.',
      payer: '',
    });
  });
});

test('POST /verify returns payer in the complete v1 failure shape when identifiable', async () => {
  const payer = Wallet.createRandom().address;
  const server = createFacilitatorServer({
    verify: async () => { throw new PaymentError('invalid_signature', 'Signature is invalid.'); },
  });
  await withServer(server, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        x402Version: 1,
        paymentPayload: {
          x402Version: 1,
          payload: { authorization: { from: payer } },
        },
        paymentRequirements: {},
      }),
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      isValid: false,
      invalidReason: 'invalid_signature',
      invalidMessage: 'Signature is invalid.',
      payer,
    });
  });
});

test('POST /settle returns the complete v1 failure shape with an empty payer when none is identifiable', async () => {
  const server = createFacilitatorServer({
    verify: async () => ({ isValid: false }),
    settle: async () => { throw new PaymentError('replayed_nonce', 'Nonce already used.'); },
  });
  await withServer(server, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/settle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        x402Version: 1,
        paymentPayload: { x402Version: 1 },
        paymentRequirements: {},
      }),
    });
    const result = await response.json();
    assert.equal(response.status, 400);
    assert.deepEqual(result, {
      success: false,
      errorReason: 'replayed_nonce',
      errorMessage: 'Nonce already used.',
      transaction: '',
      network: 'base-sepolia',
      payer: '',
    });
  });
});

test('POST /settle returns the complete v1 success shape', async () => {
  const payer = Wallet.createRandom().address;
  const transaction = `0x${'78'.repeat(32)}`;
  const server = createFacilitatorServer({
    verify: async () => ({ isValid: true, payer }),
    settle: async () => ({
      success: true,
      transaction,
      network: 'base-sepolia',
      payer,
      amount: '1000',
    }),
  });
  await withServer(server, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/settle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        x402Version: 1,
        paymentPayload: {
          x402Version: 1,
          payload: { authorization: { from: payer } },
        },
        paymentRequirements: {},
      }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      success: true,
      transaction,
      network: 'base-sepolia',
      payer,
      amount: '1000',
    });
  });
});

test('POST /settle includes the valid authorization payer on a settlement failure', async () => {
  const payer = Wallet.createRandom().address;
  const server = createFacilitatorServer({
    verify: async () => ({ isValid: true, payer }),
    settle: async () => { throw new PaymentError('replayed_nonce', 'Nonce already used.'); },
  });
  await withServer(server, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/settle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        x402Version: 1,
        paymentPayload: {
          x402Version: 1,
          payload: { authorization: { from: payer } },
        },
        paymentRequirements: {},
      }),
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      success: false,
      errorReason: 'replayed_nonce',
      errorMessage: 'Nonce already used.',
      transaction: '',
      network: 'base-sepolia',
      payer,
    });
  });
});

test('resource server refuses to advertise x402 v2 without implementing it', () => {
  assert.throws(() => createPaymentRequirements({ payTo: Wallet.createRandom().address, x402Version: 2 }));
});

test('resource server forwards matching v1 requirements and returns X-PAYMENT-RESPONSE', async () => {
  const payer = Wallet.createRandom().address;
  const transaction = `0x${'56'.repeat(32)}`;
  const calls = [];
  const facilitator = createServer(async (request, response) => {
    calls.push({ path: request.url, body: await readBody(request) });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(request.url === '/verify'
      ? { isValid: true, payer }
      : { success: true, transaction, network: 'base-sepolia', payer }));
  });

  await withServer(facilitator, async (facilitatorUrl) => {
    const resource = createResourceServer({ payTo: Wallet.createRandom().address, facilitatorUrl });
    await withServer(resource, async (resourceUrl) => {
      const paymentPayload = { x402Version: 1, scheme: 'exact', network: 'base-sepolia', payload: {} };
      const response = await fetch(`${resourceUrl}/paid`, {
        headers: { 'X-PAYMENT': Buffer.from(JSON.stringify(paymentPayload)).toString('base64') },
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { data: 'paid resource', payer });
      const settlementHeader = response.headers.get('X-PAYMENT-RESPONSE');
      assert.ok(settlementHeader);
      assert.deepEqual(JSON.parse(Buffer.from(settlementHeader, 'base64').toString('utf8')), {
        success: true, transaction, network: 'base-sepolia', payer,
      });
      assert.deepEqual(calls.map(({ path }) => path), ['/verify', '/settle']);
      for (const { body } of calls) {
        assert.equal(body.x402Version, 1);
        assert.equal(body.paymentRequirements.resource, `${resourceUrl}/paid`);
      }
    });
  });
});

test('resource server returns v1 402 and X-PAYMENT-RESPONSE for a settlement failure', async () => {
  const payer = Wallet.createRandom().address;
  const failure = {
    success: false,
    errorReason: 'replayed_nonce',
    errorMessage: 'Nonce already used.',
    transaction: '',
    network: 'base-sepolia',
    payer,
  };
  const facilitator = createServer(async (request, response) => {
    response.writeHead(request.url === '/settle' ? 400 : 200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(request.url === '/verify'
      ? { isValid: true, payer }
      : failure));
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
      assert.equal(response.status, 402);
      const body = await response.json();
      assert.equal(body.x402Version, 1);
      assert.equal(body.error, 'Nonce already used.');
      assert.equal(body.accepts.length, 1);
      assert.equal(body.accepts[0].resource, `${resourceUrl}/paid`);
      assert.deepEqual(JSON.parse(Buffer.from(response.headers.get('X-PAYMENT-RESPONSE'), 'base64').toString('utf8')), {
        success: false,
        errorReason: 'replayed_nonce',
        transaction: '',
        network: 'base-sepolia',
        payer,
      });
    });
  });
});

test('GET /paid returns complete v1 402 requirements in the response body', async () => {
  const server = createResourceServer({
    payTo: Wallet.createRandom().address,
    amount: '1000',
    facilitatorUrl: 'http://127.0.0.1:9',
  });
  await withServer(server, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/paid`);
    const body = await response.json();
    assert.equal(response.status, 402);
    assert.equal(typeof body.error, 'string');
    assert.equal(body.x402Version, 1);
    assert.equal(body.accepts[0].resource, `${baseUrl}/paid`);
    assert.equal(typeof body.accepts[0].resource, 'string');
    assert.equal(typeof body.accepts[0].description, 'string');
    assert.equal(body.accepts[0].mimeType, 'application/json');
    assert.equal(body.accepts[0].outputSchema, null);
    assert.equal(body.accepts[0].asset, BASE_SEPOLIA_USDC);
    assert.equal(body.accepts[0].maxAmountRequired, '1000');
    assert.equal(body.accepts[0].maxTimeoutSeconds, 60);
    assert.deepEqual(body.accepts[0].extra, { name: 'USDC', version: '2' });
    assert.equal(response.headers.get('PAYMENT-REQUIRED'), null);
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
        assert.equal(response.headers.get('X-PAYMENT-RESPONSE'), null);
      });
    });
  });
}
