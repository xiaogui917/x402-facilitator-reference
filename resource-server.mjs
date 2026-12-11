import { createServer } from 'node:http';
import { BASE_SEPOLIA_NETWORK, BASE_SEPOLIA_USDC } from './facilitator.mjs';

const LEGACY_NETWORK = 'base-sepolia';

export function createPaymentRequirements({ payTo, amount = '1000', x402Version = 1 }) {
  if (!payTo) throw new Error('PAY_TO is required.');
  if (!/^[0-9]+$/.test(String(amount)) || BigInt(amount) <= 0n) {
    throw new Error('PAID_AMOUNT must be a positive integer in USDC atomic units.');
  }
  if (x402Version === 2) {
    return {
      scheme: 'exact',
      network: BASE_SEPOLIA_NETWORK,
      amount: String(amount),
      asset: BASE_SEPOLIA_USDC,
      payTo,
      maxTimeoutSeconds: 60,
      extra: { assetTransferMethod: 'eip3009', name: 'USDC', version: '2' },
    };
  }
  return {
    scheme: 'exact',
    network: LEGACY_NETWORK,
    maxAmountRequired: String(amount),
    asset: BASE_SEPOLIA_USDC,
    payTo,
    maxTimeoutSeconds: 60,
    extra: { name: 'USDC', version: '2' },
  };
}

function decodePaymentHeader(value) {
  if (!value) return null;
  try {
    return JSON.parse(Buffer.from(value, 'base64').toString('utf8'));
  } catch {
    throw new Error('X-PAYMENT must be base64-encoded JSON.');
  }
}

function encodeHeader(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64');
}

function sendJson(response, status, body, headers = {}) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  response.end(JSON.stringify(body));
}

async function postJson(url, body) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(95_000),
  });
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(result.message ?? `Facilitator returned HTTP ${response.status}.`);
    error.status = response.status;
    error.body = result;
    throw error;
  }
  return result;
}

export function createResourceServer({
  payTo,
  amount = process.env.PAID_AMOUNT ?? '1000',
  facilitatorUrl = process.env.FACILITATOR_URL ?? 'http://127.0.0.1:4020',
  x402Version = 1,
  onPaymentStep,
} = {}) {
  const paymentRequirements = createPaymentRequirements({ payTo, amount, x402Version });

  return createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    if (request.method === 'GET' && url.pathname === '/paid') {
      let paymentPayload;
      try {
        paymentPayload = decodePaymentHeader(request.headers['x-payment']);
      } catch (error) {
        return sendJson(response, 400, { error: 'invalid_payment_header', message: error.message });
      }

      if (!paymentPayload) {
        return sendJson(response, 402, {
          x402Version,
          accepts: [paymentRequirements],
        }, {
          'payment-required': encodeHeader({ x402Version, accepts: [paymentRequirements] }),
        });
      }

      const facilitatorBody = { paymentPayload, paymentRequirements };
      try {
        const verification = await postJson(`${facilitatorUrl}/verify`, facilitatorBody);
        if (!verification.isValid) {
          return sendJson(response, 402, { error: 'payment_invalid', verification });
        }
        onPaymentStep?.({ step: 'verify', result: verification });
        const settlement = await postJson(`${facilitatorUrl}/settle`, facilitatorBody);
        onPaymentStep?.({ step: 'settle', result: settlement });
        return sendJson(response, 200, { data: 'paid resource', payer: settlement.payer }, {
          'payment-response': encodeHeader(settlement),
        });
      } catch (error) {
        const status = error.status === 400 ? 402 : 502;
        return sendJson(response, status, {
          error: error.body?.error ?? 'facilitator_error',
          message: error.body?.message ?? error.message,
        });
      }
    }
    if (request.method === 'GET' && url.pathname === '/health') {
      return sendJson(response, 200, { ok: true });
    }
    return sendJson(response, 404, { error: 'not_found' });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const payTo = process.env.PAY_TO;
    const server = createResourceServer({
      payTo,
      amount: process.env.PAID_AMOUNT ?? '1000',
      facilitatorUrl: process.env.FACILITATOR_URL ?? 'http://127.0.0.1:4020',
    });
    const port = Number(process.env.PORT ?? 4021);
    const host = process.env.HOST ?? '127.0.0.1';
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, resolve);
    });
    const address = server.address();
    console.log(`resource server listening on http://${address.address}:${address.port}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
