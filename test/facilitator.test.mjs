import test from 'node:test';
import assert from 'node:assert/strict';
import { Interface, Wallet, hexlify, randomBytes } from 'ethers';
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
  signingToken,
  getReceipt = async () => null,
  simulate = async () => '0x',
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
  const simulations = [];
  const provider = {
    getNetwork: async () => ({ chainId: providerChainId }),
    getTransactionReceipt: getReceipt,
    call: async (transaction) => {
      simulations.push(transaction);
      return simulate(transaction);
    },
  };
  const core = new FacilitatorCore({
    provider,
    signer: facilitator,
    token,
    signingToken,
    chainId,
    now: () => 1_000,
  });
  return { core, paymentPayload, requirements, token, provider, simulations };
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

test('simulates the signed transfer from the facilitator context', async () => {
  const { core, paymentPayload, requirements, simulations } = await fixture();
  await core.verify(paymentPayload, requirements);
  assert.equal(simulations.length, 1);
  assert.equal(simulations[0].to, BASE_SEPOLIA_USDC);
  assert.equal(simulations[0].from, core.signer.address);
  const transfer = new Interface([
    'function transferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce,uint8 v,bytes32 r,bytes32 s)',
  ]).parseTransaction({ data: simulations[0].data });
  assert.equal(transfer.name, 'transferWithAuthorization');
  assert.equal(transfer.args.from, paymentPayload.payload.authorization.from);
  assert.equal(transfer.args.to, paymentPayload.payload.authorization.to);
  assert.equal(transfer.args.value, 1000n);
  assert.equal(transfer.args.nonce, paymentPayload.payload.authorization.nonce);
});

test('rejects verification when transfer simulation reverts', async () => {
  const { core, paymentPayload, requirements, simulations } = await fixture({
    simulate: async () => { throw new Error('execution reverted: blacklisted'); },
  });
  await assert.rejects(core.verify(paymentPayload, requirements), { code: 'simulation_failed' });
  assert.equal(simulations.length, 1);
});

test('keeps a timed-out broadcast pending and reconciles its receipt without rebroadcasting', async () => {
  const transaction = `0x${'12'.repeat(32)}`;
  let receipt = null;
  let broadcasts = 0;
  const signingToken = {
    transferWithAuthorization: async () => {
      broadcasts += 1;
      return {
        hash: transaction,
        wait: async () => {
          const error = new Error('wait for transaction timeout');
          error.code = 'TIMEOUT';
          throw error;
        },
      };
    },
  };
  const { core, paymentPayload, requirements, provider } = await fixture({
    signingToken,
    getReceipt: async (hash) => {
      assert.equal(hash, transaction);
      return receipt;
    },
  });

  const first = await core.settle(paymentPayload, requirements);
  assert.deepEqual(
    { success: first.success, errorReason: first.errorReason, transaction: first.transaction },
    { success: false, errorReason: 'settlement_pending', transaction },
  );
  assert.equal(broadcasts, 1);
  assert.equal((await core.settle(paymentPayload, requirements)).errorReason, 'settlement_pending');
  assert.equal(broadcasts, 1);

  receipt = { status: 1 };
  const reconciled = await core.settle(paymentPayload, requirements);
  assert.equal(reconciled.success, true);
  assert.equal(reconciled.transaction, transaction);
  assert.equal(broadcasts, 1);
  await assert.rejects(core.settle(paymentPayload, requirements), { code: 'replayed_nonce' });
  assert.equal(typeof provider.getTransactionReceipt, 'function');
});

test('keeps a broadcast pending when receipt lookup fails and never retries the transfer', async () => {
  const transaction = `0x${'34'.repeat(32)}`;
  let broadcasts = 0;
  const signingToken = {
    transferWithAuthorization: async () => {
      broadcasts += 1;
      return {
        hash: transaction,
        wait: async () => { throw new Error('RPC connection lost while waiting'); },
      };
    },
  };
  const { core, paymentPayload, requirements } = await fixture({
    signingToken,
    getReceipt: async () => { throw new Error('receipt RPC unavailable'); },
  });

  const result = await core.settle(paymentPayload, requirements);
  assert.equal(result.errorReason, 'settlement_pending');
  const retry = await core.settle(paymentPayload, requirements);
  assert.equal(retry.transaction, transaction);
  assert.equal(retry.errorReason, 'settlement_pending');
  assert.equal(broadcasts, 1);
});
