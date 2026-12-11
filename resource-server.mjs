import { createServer } from 'node:http';
import { getAddress, isAddress } from 'ethers';
import { BASE_SEPOLIA_USDC } from './facilitator.mjs';

const LEGACY_NETWORK = 'base-sepolia';

export function createPaymentRequirements({ payTo, amount = '1000', x402Version = 1 }) {
  if (!payTo) throw new Error('PAY_TO is required.');
  if (x402Version !== 1) throw new Error('Only the x402 v1 resource-server flow is supported.');
  if (!/^[0-9]+$/.test(String(amount)) || BigInt(amount) <= 0n) {
    throw new Error('PAID_AMOUNT must be a positive integer in USDC atomic units.');
  }
  return {
    scheme: 'exact',
    network: LEGACY_NETWORK,
    maxAmountRequired: String(amount),
    asset: BASE_SEPOLIA_USDC,
    payTo,
    resource: 'http://localhost/paid',
    description: 'Paid resource',
    mimeType: 'application/json',
    outputSchema: null,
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
    const error = new Error(result.message ?? result.errorMessage ?? result.invalidMessage ?? `Facilitator returned HTTP ${response.status}.`);
    error.status = response.status;
    error.body = result;
    throw error;
  }
  return result;
}

function assertSuccessfulSettlement(settlement, verification, requirements) {
  const invalid = (message, code = 'invalid_settlement_response') => {
    const error = new Error(message);
    error.status = 502;
    error.body = { error: settlement?.errorReason ?? code, message };
    throw error;
  };

  if (!settlement || settlement.success !== true) {
    invalid(settlement?.errorMessage ?? 'Facilitator did not confirm settlement.', settlement?.errorReason);
  }
  if (typeof settlement.transaction !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(settlement.transaction)) {
    invalid('Facilitator settlement response has no valid transaction hash.');
  }
  if (settlement.network !== requirements.network) {
    invalid('Facilitator settlement network does not match the payment requirements.');
  }
  if (!isAddress(settlement.payer) || !isAddress(verification.payer)
    || getAddress(settlement.payer) !== getAddress(verification.payer)) {
    invalid('Facilitator settlement payer does not match the verified payer.');
  }
}

export function createResourceServer({
  payTo,
  amount = process.env.PAID_AMOUNT ?? '1000',
  facilitatorUrl = process.env.FACILITATOR_URL ?? 'http://127.0.0.1:4020',
  x402Version = 1,
  onPaymentStep,
} = {}) {
  const basePaymentRequirements = createPaymentRequirements({ payTo, amount, x402Version });

  return createServer(async (request, response) => {
    let url;
    let resourceUrl;
    try {
      url = new URL(request.url, 'http://localhost');
      resourceUrl = new URL(request.url, `http://${request.headers.host ?? 'localhost'}`).href;
    } catch {
      return sendJson(response, 400, {
        error: 'invalid_request_url',
        message: 'Request URL or Host header is invalid.',
      });
    }

    if (request.method === 'GET' && url.pathname === '/paid') {
      let paymentPayload;
      let verifiedPayer = '';
      let paymentRequirements;
      try {
        paymentPayload = decodePaymentHeader(request.headers['x-payment']);
      } catch (error) {
        return sendJson(response, 400, { error: 'invalid_payment_header', message: error.message });
      }

      paymentRequirements = {
        ...basePaymentRequirements,
        resource: resourceUrl,
      };

      if (!paymentPayload) {
        return sendJson(response, 402, {
          x402Version,
          error: 'Payment is required to access this resource.',
          accepts: [paymentRequirements],
        });
      }

      const facilitatorBody = { x402Version, paymentPayload, paymentRequirements };
      try {
        const verification = await postJson(`${facilitatorUrl}/verify`, facilitatorBody);
        if (!verification.isValid) {
          return sendJson(response, 402, {
            x402Version,
            error: verification.invalidMessage ?? 'Payment verification failed.',
            accepts: [basePaymentRequirements],
          });
        }
        verifiedPayer = isAddress(verification.payer) ? getAddress(verification.payer) : '';
        onPaymentStep?.({ step: 'verify', result: verification });
        const settlement = await postJson(`${facilitatorUrl}/settle`, facilitatorBody);
        onPaymentStep?.({ step: 'settle', result: settlement });
        assertSuccessfulSettlement(settlement, verification, paymentRequirements);
        return sendJson(response, 200, { data: 'paid resource', payer: settlement.payer }, {
          'X-PAYMENT-RESPONSE': encodeHeader(settlement),
        });
      } catch (error) {
        const status = error.status === 400 ? 402 : 502;
        if (status === 402) {
          const settlement = error.body?.transaction !== undefined
            ? {
              success: false,
              errorReason: error.body.errorReason ?? error.body.error ?? 'settlement_failed',
              transaction: typeof error.body.transaction === 'string' ? error.body.transaction : '',
              network: error.body.network ?? basePaymentRequirements.network,
              payer: isAddress(error.body.payer)
                ? getAddress(error.body.payer)
                : verifiedPayer,
            }
            : null;
          return sendJson(response, status, {
            x402Version,
            error: error.body?.errorMessage ?? error.body?.invalidMessage ?? error.body?.message ?? error.message,
            accepts: [paymentRequirements ?? basePaymentRequirements],
          }, settlement ? { 'X-PAYMENT-RESPONSE': encodeHeader(settlement) } : {});
        }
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
