import { createServer } from 'node:http';
import {
  Contract,
  Interface,
  JsonRpcProvider,
  Signature,
  Wallet,
  getAddress,
  isAddress,
  isHexString,
  keccak256,
  verifyTypedData,
} from 'ethers';

export const BASE_SEPOLIA_CHAIN_ID = 84532n;
export const BASE_SEPOLIA_NETWORK = 'eip155:84532';
export const LEGACY_BASE_SEPOLIA_NETWORK = 'base-sepolia';
export const BASE_SEPOLIA_USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
export const USDC_DOMAIN = Object.freeze({ name: 'USDC', version: '2' });

const TOKEN_ABI = [
  'function authorizationState(address authorizer, bytes32 nonce) view returns (bool)',
  'function balanceOf(address account) view returns (uint256)',
  'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)',
];
const tokenInterface = new Interface(TOKEN_ABI);
const DOMAIN_ABI = [
  'function name() view returns (string)',
  'function version() view returns (string)',
];

const AUTHORIZATION_TYPES = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
};

export class PaymentError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PaymentError';
    this.code = code;
  }
}

export function assertSupportedChainId(chainId) {
  let normalized;
  try {
    normalized = BigInt(chainId);
  } catch {
    throw new PaymentError('unsupported_network', 'Only Base Sepolia (chain ID 84532) is supported.');
  }
  if (normalized !== BASE_SEPOLIA_CHAIN_ID) {
    throw new PaymentError('unsupported_network', 'Only Base Sepolia (chain ID 84532) is supported.');
  }
}

function fail(code, message) {
  throw new PaymentError(code, message);
}

function asAmount(value, label) {
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'bigint') {
    fail('invalid_payment', `${label} must be an integer amount.`);
  }
  if (typeof value === 'number' && !Number.isSafeInteger(value)) {
    fail('invalid_payment', `${label} must be a safe integer or a decimal string.`);
  }
  if (!/^[0-9]+$/.test(String(value))) {
    fail('invalid_payment', `${label} must be a non-negative integer amount.`);
  }
  return BigInt(value);
}

function normalizeRequirements(requirements, domain = USDC_DOMAIN) {
  if (!requirements || typeof requirements !== 'object') {
    fail('invalid_requirements', 'paymentRequirements must be an object.');
  }
  if (requirements.scheme !== 'exact') {
    fail('unsupported_scheme', 'Only the exact payment scheme is supported.');
  }
  if (requirements.network !== LEGACY_BASE_SEPOLIA_NETWORK) {
    fail('unsupported_network', 'The v1 facilitator supports only base-sepolia.');
  }
  if (!isAddress(requirements.asset)) {
    fail('invalid_requirements', 'paymentRequirements.asset is required.');
  }
  if (getAddress(requirements.asset) !== getAddress(BASE_SEPOLIA_USDC)) {
    fail('unsupported_asset', 'Only Circle USDC on Base Sepolia is supported.');
  }

  const payTo = requirements.payTo;
  if (!isAddress(payTo)) {
    fail('invalid_requirements', 'paymentRequirements.payTo must be an EVM address.');
  }

  if (typeof requirements.resource !== 'string' || requirements.resource.length === 0) {
    fail('invalid_requirements', 'paymentRequirements.resource is required.');
  }
  if (typeof requirements.description !== 'string' || requirements.description.length === 0) {
    fail('invalid_requirements', 'paymentRequirements.description is required.');
  }
  if (!Number.isSafeInteger(requirements.maxTimeoutSeconds) || requirements.maxTimeoutSeconds <= 0) {
    fail('invalid_requirements', 'paymentRequirements.maxTimeoutSeconds must be a positive integer.');
  }

  const requiredAmount = requirements.maxAmountRequired;
  if (requiredAmount === undefined) {
    fail('invalid_requirements', 'paymentRequirements.maxAmountRequired is required for v1.');
  }
  const amount = asAmount(requiredAmount, 'required amount');
  if (amount <= 0n) {
    fail('invalid_requirements', 'required amount must be greater than zero.');
  }

  const name = requirements.extra?.name;
  const version = requirements.extra?.version;
  if (name !== domain.name || version !== domain.version) {
    fail('unsupported_domain', `Base Sepolia USDC uses the EIP-712 domain ${domain.name} version ${domain.version}.`);
  }
  if (requirements.extra?.assetTransferMethod !== undefined && requirements.extra.assetTransferMethod !== 'eip3009') {
    fail('unsupported_transfer_method', 'Only the eip3009 transferWithAuthorization method is supported.');
  }

  return {
    amount,
    payTo: getAddress(payTo),
    asset: getAddress(requirements.asset),
    network: requirements.network,
    domain: {
      ...domain,
      chainId: Number(BASE_SEPOLIA_CHAIN_ID),
      verifyingContract: getAddress(requirements.asset),
    },
  };
}

function normalizePayload(paymentPayload) {
  if (!paymentPayload || typeof paymentPayload !== 'object' || Array.isArray(paymentPayload)) {
    fail('invalid_payment', 'paymentPayload must be an object.');
  }
  if (paymentPayload.x402Version !== 1) {
    fail('unsupported_version', 'Only x402 version 1 is supported.');
  }
  if (paymentPayload.scheme !== 'exact') {
    fail('unsupported_scheme', 'The v1 payment payload must use the exact scheme.');
  }
  if (paymentPayload.network !== LEGACY_BASE_SEPOLIA_NETWORK) {
    fail('unsupported_network', 'The v1 payment payload must target base-sepolia.');
  }
  const body = paymentPayload.payload;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    fail('invalid_payment', 'paymentPayload.payload is required for v1.');
  }
  const authorization = body.authorization;
  const signature = body.signature;
  if (!authorization || typeof authorization !== 'object') {
    fail('invalid_payment', 'paymentPayload.authorization is required.');
  }
  if (typeof signature !== 'string' || !isHexString(signature, 65)) {
    fail('invalid_signature', 'paymentPayload.signature must be a 65-byte ECDSA signature.');
  }

  const { from, to, value, validAfter, validBefore, nonce } = authorization;
  if (!isAddress(from) || !isAddress(to)) {
    fail('invalid_payment', 'authorization.from and authorization.to must be EVM addresses.');
  }
  if (typeof nonce !== 'string' || !isHexString(nonce, 32)) {
    fail('invalid_payment', 'authorization.nonce must be 32 bytes.');
  }
  const normalized = {
    from: getAddress(from),
    to: getAddress(to),
    value: asAmount(value, 'authorization.value'),
    validAfter: asAmount(validAfter, 'authorization.validAfter'),
    validBefore: asAmount(validBefore, 'authorization.validBefore'),
    nonce,
  };
  if (normalized.value <= 0n) {
    fail('invalid_payment', 'authorization.value must be greater than zero.');
  }
  return { authorization: normalized, signature };
}

function paymentDigest(authorization, signature, requirements) {
  return keccak256(
    new TextEncoder().encode(
      JSON.stringify({
        authorization: {
          ...authorization,
          value: authorization.value.toString(),
          validAfter: authorization.validAfter.toString(),
          validBefore: authorization.validBefore.toString(),
        },
        signature,
        payTo: requirements.payTo,
        amount: requirements.amount.toString(),
      }),
    ),
  );
}

export class FacilitatorCore {
  constructor({ provider, signer, token, signingToken, domain = USDC_DOMAIN, chainId = BASE_SEPOLIA_CHAIN_ID, now = () => Math.floor(Date.now() / 1000) }) {
    assertSupportedChainId(chainId);
    if (!provider || !signer) {
      throw new TypeError('provider and signer are required');
    }
    this.provider = provider;
    this.signer = signer;
    this.chainId = BigInt(chainId);
    this.domain = domain;
    this.token = token ?? new Contract(BASE_SEPOLIA_USDC, TOKEN_ABI, provider);
    this.signingToken = signingToken ?? new Contract(BASE_SEPOLIA_USDC, TOKEN_ABI, signer);
    this.now = now;
    this.reservations = new Map();
    this.usedNonces = new Set();
  }

  async verify(paymentPayload, paymentRequirements) {
    const network = await this.provider.getNetwork();
    assertSupportedChainId(network.chainId);
    const requirements = normalizeRequirements(paymentRequirements, this.domain);
    const { authorization, signature } = normalizePayload(paymentPayload);
    const nonceKey = `${authorization.from.toLowerCase()}:${authorization.nonce.toLowerCase()}`;

    if (authorization.to !== requirements.payTo) {
      fail('wrong_recipient', 'authorization.to does not match paymentRequirements.payTo.');
    }
    if (authorization.value < requirements.amount) {
      fail('insufficient_amount', 'authorization.value is below the required amount.');
    }

    const now = BigInt(this.now());
    if (authorization.validAfter >= now || authorization.validBefore <= now) {
      fail('authorization_expired', 'The EIP-3009 authorization is outside its validity window.');
    }
    if (paymentRequirements.maxTimeoutSeconds !== undefined) {
      const maxTimeout = asAmount(paymentRequirements.maxTimeoutSeconds, 'maxTimeoutSeconds');
      if (authorization.validBefore - now > maxTimeout) {
        fail('authorization_timeout_too_long', 'authorization.validBefore exceeds maxTimeoutSeconds.');
      }
    }

    let recovered;
    try {
      recovered = getAddress(
        verifyTypedData(requirements.domain, AUTHORIZATION_TYPES, authorization, signature),
      );
    } catch {
      fail('invalid_signature', 'The EIP-712 signature is invalid.');
    }
    if (recovered !== authorization.from) {
      fail('invalid_signature', 'The signature does not recover to authorization.from.');
    }

    if (this.usedNonces.has(nonceKey)) {
      fail('replayed_nonce', 'This authorization nonce has already been settled by this process.');
    }

    const digest = paymentDigest(authorization, signature, requirements);
    const existing = this.reservations.get(nonceKey);
    if (existing) {
      if (existing.digest !== digest) {
        fail('replayed_nonce', 'This authorization nonce is already reserved for another payment.');
      }
    }

    const reservation = existing ?? { digest, settling: false };
    if (!existing) this.reservations.set(nonceKey, reservation);

    try {
      const [alreadyUsed, balance] = await Promise.all([
        this.token.authorizationState(authorization.from, authorization.nonce),
        this.token.balanceOf(authorization.from),
      ]);
      if (alreadyUsed) {
        fail('replayed_nonce', 'The USDC contract reports that this authorization nonce was used.');
      }
      if (BigInt(balance) < authorization.value) {
        fail('insufficient_balance', 'The payer does not hold enough USDC for this authorization.');
      }
      const { v, r, s } = Signature.from(signature);
      const facilitatorAddress = getAddress(
        typeof this.signer.getAddress === 'function' ? await this.signer.getAddress() : this.signer.address,
      );
      await this.provider.call({
        to: requirements.asset,
        from: facilitatorAddress,
        data: tokenInterface.encodeFunctionData('transferWithAuthorization', [
          authorization.from,
          authorization.to,
          authorization.value,
          authorization.validAfter,
          authorization.validBefore,
          authorization.nonce,
          v,
          r,
          s,
        ]),
      });
    } catch (error) {
      if (!existing
        && this.reservations.get(nonceKey) === reservation
        && !reservation.settling
        && !reservation.pendingTransaction) {
        this.reservations.delete(nonceKey);
      }
      if (error instanceof PaymentError) throw error;
      fail('simulation_failed', 'The USDC transferWithAuthorization simulation reverted or failed.');
    }

    return { isValid: true, payer: authorization.from, amount: authorization.value.toString() };
  }

  async settle(paymentPayload, paymentRequirements) {
    const requirements = normalizeRequirements(paymentRequirements);
    const { authorization, signature } = normalizePayload(paymentPayload);
    const nonceKey = `${authorization.from.toLowerCase()}:${authorization.nonce.toLowerCase()}`;
    const digest = paymentDigest(authorization, signature, requirements);
    let reservation = this.reservations.get(nonceKey);

    if (reservation && reservation.digest !== digest) {
      fail('replayed_nonce', 'This authorization nonce is already reserved for another payment.');
    }
    if (reservation?.pendingTransaction) {
      if (reservation.settling) {
        return this.pendingSettlement(authorization, reservation.pendingTransaction);
      }
      return this.reconcilePendingSettlement(nonceKey, authorization, requirements, reservation);
    }

    const verification = await this.verify(paymentPayload, paymentRequirements);
    reservation = this.reservations.get(nonceKey);
    if (!reservation) {
      fail('settlement_in_progress', 'This authorization is already being settled.');
    }
    if (reservation.pendingTransaction) {
      return this.reconcilePendingSettlement(nonceKey, authorization, requirements, reservation);
    }
    if (reservation.settling) {
      fail('settlement_in_progress', 'This authorization is already being settled.');
    }
    reservation.settling = true;

    let tx;
    try {
      const { v, r, s } = Signature.from(signature);
      tx = await this.signingToken.transferWithAuthorization(
        authorization.from,
        authorization.to,
        authorization.value,
        authorization.validAfter,
        authorization.validBefore,
        authorization.nonce,
        v,
        r,
        s,
      );
      reservation.pendingTransaction = tx.hash;
      const receipt = await tx.wait(1, 90_000);
      if (!receipt) {
        return this.pendingSettlement(authorization, tx.hash);
      }
      if (receipt.status !== 1) {
        this.reservations.delete(nonceKey);
        fail('settlement_failed', 'The transferWithAuthorization transaction did not confirm successfully.');
      }
      this.usedNonces.add(nonceKey);
      this.reservations.delete(nonceKey);
      return {
        success: true,
        transaction: tx.hash,
        network: requirements.network,
        payer: verification.payer,
        amount: authorization.value.toString(),
      };
    } catch (error) {
      if (error?.code === 'settlement_failed') throw error;
      const transactionHash = tx?.hash ?? error?.transactionHash;
      if (transactionHash) {
        reservation.pendingTransaction = transactionHash;
        return this.pendingSettlement(authorization, transactionHash);
      }
      this.reservations.delete(nonceKey);
      throw error;
    } finally {
      if (this.reservations.get(nonceKey) === reservation) reservation.settling = false;
    }
  }

  pendingSettlement(authorization, transaction) {
    return {
      success: false,
      errorReason: 'settlement_pending',
      errorMessage: `Transaction ${transaction} was broadcast but is not confirmed yet.`,
      transaction,
      network: LEGACY_BASE_SEPOLIA_NETWORK,
      payer: authorization.from,
      amount: authorization.value.toString(),
    };
  }

  async reconcilePendingSettlement(nonceKey, authorization, requirements, reservation) {
    if (reservation.settling) {
      return this.pendingSettlement(authorization, reservation.pendingTransaction);
    }
    reservation.settling = true;
    try {
      let receipt;
      try {
        receipt = await this.provider.getTransactionReceipt(reservation.pendingTransaction);
      } catch {
        return this.pendingSettlement(authorization, reservation.pendingTransaction);
      }
      if (!receipt) {
        return this.pendingSettlement(authorization, reservation.pendingTransaction);
      }
      if (receipt.status !== 1) {
        this.reservations.delete(nonceKey);
        fail('settlement_failed', 'The transferWithAuthorization transaction did not confirm successfully.');
      }
      this.usedNonces.add(nonceKey);
      this.reservations.delete(nonceKey);
      return {
        success: true,
        transaction: reservation.pendingTransaction,
        network: requirements.network,
        payer: authorization.from,
        amount: authorization.value.toString(),
      };
    } finally {
      if (this.reservations.get(nonceKey) === reservation) reservation.settling = false;
    }
  }
}

async function readJson(request, maxBytes = 1_000_000) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) {
      throw new PaymentError('request_too_large', 'Request body exceeds 1 MB.');
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new PaymentError('invalid_json', 'Request body must contain valid JSON.');
  }
}

function sendJson(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

function requestPayer(body) {
  const payer = body?.paymentPayload?.payload?.authorization?.from;
  if (typeof payer !== 'string' || !isAddress(payer)) return '';
  return getAddress(payer);
}

export function createFacilitatorServer(core) {
  return createServer(async (request, response) => {
    let endpoint;
    let body;
    try {
      const url = new URL(request.url, 'http://localhost');
      endpoint = url.pathname;
      if (request.method === 'GET' && url.pathname === '/supported') {
        return sendJson(response, 200, {
          kinds: [
            { x402Version: 1, scheme: 'exact', network: LEGACY_BASE_SEPOLIA_NETWORK },
          ],
        });
      }

      if (request.method === 'POST' && ['/verify', '/settle'].includes(url.pathname)) {
        body = await readJson(request);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new PaymentError('invalid_payment', 'Request envelope must be a JSON object.');
        }
        if (body.x402Version !== 1 || body.paymentPayload?.x402Version !== body.x402Version) {
          throw new PaymentError('unsupported_version', 'The request and payment payload must both use x402 version 1.');
        }
        if (url.pathname === '/verify') {
          const result = await core.verify(body.paymentPayload, body.paymentRequirements);
          return sendJson(response, 200, result);
        }
        const result = await core.settle(body.paymentPayload, body.paymentRequirements);
        return sendJson(response, 200, result);
      }

      return sendJson(response, 404, { error: 'not_found' });
    } catch (error) {
      const status = error instanceof PaymentError ? 400 : 500;
      if (endpoint === '/verify') {
        return sendJson(response, status, {
          isValid: false,
          invalidReason: error.code ?? 'unexpected_verify_error',
          invalidMessage: error.message,
          payer: requestPayer(body),
        });
      }
      return sendJson(response, status, {
        success: false,
        errorReason: error.code ?? 'unexpected_settle_error',
        errorMessage: error.message,
        transaction: '',
        network: LEGACY_BASE_SEPOLIA_NETWORK,
        payer: requestPayer(body),
      });
    }
  });
}

export async function startFacilitator({ host = '127.0.0.1', port = 4020 } = {}) {
  const rpcUrl = process.env.BASE_SEPOLIA_RPC_URL ?? 'https://sepolia.base.org';
  const privateKey = process.env.FACILITATOR_PRIVATE_KEY;
  if (!privateKey) {
    throw new Error('Set FACILITATOR_PRIVATE_KEY to a throwaway Base Sepolia facilitator key.');
  }

  const provider = new JsonRpcProvider(rpcUrl, Number(BASE_SEPOLIA_CHAIN_ID));
  const network = await provider.getNetwork();
  assertSupportedChainId(network.chainId);
  const domainContract = new Contract(BASE_SEPOLIA_USDC, DOMAIN_ABI, provider);
  const [name, version] = await Promise.all([domainContract.name(), domainContract.version()]);
  if (name !== USDC_DOMAIN.name || version !== USDC_DOMAIN.version) {
    throw new Error(`Unexpected Base Sepolia USDC EIP-712 domain: ${name} / ${version}.`);
  }
  const signer = new Wallet(privateKey, provider);
  const server = createFacilitatorServer(new FacilitatorCore({ provider, signer, domain: { name, version } }));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  return { server, provider, signer };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const { server, signer } = await startFacilitator({
      host: process.env.HOST ?? '127.0.0.1',
      port: Number(process.env.PORT ?? 4020),
    });
    const address = server.address();
    console.log(`facilitator listening on http://${address.address}:${address.port}`);
    console.log(`facilitator address: ${signer.address}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
