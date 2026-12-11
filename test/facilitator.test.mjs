import test from 'node:test';
import assert from 'node:assert/strict';
import { Wallet, hexlify, randomBytes } from 'ethers';
import {
  BASE_SEPOLIA_CHAIN_ID,
  BASE_SEPOLIA_USDC,
  FacilitatorCore,
  assertSupportedChainId,
} from '../facilitator.mjs';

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

async function fixture({
  used = false,
  balance = 1_000_000n,
  validBefore = 2_000,
  to,
  chainId = BASE_SEPOLIA_CHAIN_ID,
  providerChainId = BASE_SEPOLIA_CHAIN_ID,
} = {}) {
  const payer = Wallet.createRandom();
  const payTo = Wallet.createRandom().address;
  const facilitator = Wallet.createRandom();
  const requirements = {
    scheme: 'exact',
    network: 'base-sepolia',
    maxAmountRequired: '1000',
    asset: BASE_SEPOLIA_USDC,
    payTo: to ?? payTo,
    extra: { name: 'USDC', version: '2' },
  };
  const authorization = {
    from: payer.address,
    to: payTo,
    value: '1000',
    validAfter: '900',
    validBefore: String(validBefore),
    nonce: hexlify(randomBytes(32)),
  };
  const signature = await payer.signTypedData(
    {
      name: 'USDC',
      version: '2',
      chainId: Number(BASE_SEPOLIA_CHAIN_ID),
      verifyingContract: BASE_SEPOLIA_USDC,
    },
    AUTHORIZATION_TYPES,
    authorization,
  );
  const paymentPayload = { payload: { authorization, signature } };
  const token = {
    state: { used, balance, stateReads: 0, balanceReads: 0 },
    authorizationState: async () => {
      token.state.stateReads += 1;
      return token.state.used;
    },
    balanceOf: async () => {
      token.state.balanceReads += 1;
      return token.state.balance;
    },
  };
  const core = new FacilitatorCore({
    provider: { getNetwork: async () => ({ chainId: providerChainId }) },
    signer: facilitator,
    token,
    chainId,
    now: () => 1_000,
  });
  return { core, paymentPayload, requirements, token };
}

test('rejects a bad EIP-712 signature', async () => {
  const { core, paymentPayload, requirements } = await fixture();
  const signature = paymentPayload.payload.signature;
  paymentPayload.payload.signature = `${signature.slice(0, -1)}${signature.endsWith('0') ? '1' : '0'}`;
  await assert.rejects(core.verify(paymentPayload, requirements), { code: 'invalid_signature' });
});

test('rejects an expired authorization window', async () => {
  const { core, paymentPayload, requirements } = await fixture({ validBefore: 999 });
  await assert.rejects(core.verify(paymentPayload, requirements), { code: 'authorization_expired' });
});

test('rejects an authorization for a different recipient', async () => {
  const { core, paymentPayload, requirements } = await fixture({ to: Wallet.createRandom().address });
  await assert.rejects(core.verify(paymentPayload, requirements), { code: 'wrong_recipient' });
});

test('rejects a nonce already used by the USDC contract', async () => {
  const { core, paymentPayload, requirements } = await fixture({ used: true });
  await assert.rejects(core.verify(paymentPayload, requirements), { code: 'replayed_nonce' });
});

test('rejects a locally reserved nonce when reused for another payment', async () => {
  const { core, paymentPayload, requirements } = await fixture();
  await core.verify(paymentPayload, requirements);
  await assert.rejects(
    core.verify(paymentPayload, { ...requirements, maxAmountRequired: '999' }),
    { code: 'replayed_nonce' },
  );
});

test('refuses a mainnet chain ID at the network guard', () => {
  assert.throws(() => assertSupportedChainId(1n), { code: 'unsupported_network' });
  assert.throws(() => new FacilitatorCore({
    provider: {},
    signer: Wallet.createRandom(),
    token: {},
    chainId: 1n,
  }), { code: 'unsupported_network' });
});

test('refuses verification when the connected RPC reports mainnet', async () => {
  const { core, paymentPayload, requirements } = await fixture({ providerChainId: 1n });
  await assert.rejects(core.verify(paymentPayload, requirements), { code: 'unsupported_network' });
});

test('accepts a valid Base Sepolia authorization', async () => {
  const { core, paymentPayload, requirements } = await fixture();
  const result = await core.verify(paymentPayload, requirements);
  assert.equal(result.isValid, true);
  assert.equal(result.amount, '1000');
});

test('rechecks chain nonce state after an initial successful verification', async () => {
  const { core, paymentPayload, requirements, token } = await fixture();
  await core.verify(paymentPayload, requirements);
  token.state.used = true;
  await assert.rejects(core.verify(paymentPayload, requirements), { code: 'replayed_nonce' });
  assert.equal(token.state.stateReads, 2);
});

test('rechecks payer balance after an initial successful verification', async () => {
  const { core, paymentPayload, requirements, token } = await fixture();
  await core.verify(paymentPayload, requirements);
  token.state.balance = 0n;
  await assert.rejects(core.verify(paymentPayload, requirements), { code: 'insufficient_balance' });
  assert.equal(token.state.balanceReads, 2);
});
