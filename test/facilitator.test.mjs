import test from 'node:test';
import assert from 'node:assert/strict';
import { Interface, Signature, Wallet, hexlify, randomBytes } from 'ethers';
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

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function fixture({
  used = false,
  balance = 1_000_000n,
  value = '1000',
  maxAmountRequired = '1000',
  validAfter = 900,
  validBefore = 2_000,
  now = 1_000,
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
    maxAmountRequired,
    asset: BASE_SEPOLIA_USDC,
    payTo: to ?? payTo,
    resource: 'https://example.test/paid',
    description: 'Test paid resource',
    maxTimeoutSeconds: 3_600,
    extra: { name: 'USDC', version: '2' },
  };
  const authorization = {
    from: payer.address,
    to: payTo,
    value: String(value),
    validAfter: String(validAfter),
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
  const paymentPayload = {
    x402Version: 1,
    scheme: 'exact',
    network: 'base-sepolia',
    payload: { authorization, signature },
  };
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
    now: () => now,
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

test('rejects a not-yet-valid authorization window', async () => {
  const { core, paymentPayload, requirements } = await fixture({ validAfter: 1_001 });
  await assert.rejects(core.verify(paymentPayload, requirements), { code: 'authorization_expired' });
});

test('rejects an authorization below the required amount', async () => {
  const { core, paymentPayload, requirements } = await fixture({ value: '999' });
  await assert.rejects(core.verify(paymentPayload, requirements), { code: 'insufficient_amount' });
});

test('rejects an authorization for a different recipient', async () => {
  const { core, paymentPayload, requirements } = await fixture({ to: Wallet.createRandom().address });
  await assert.rejects(core.verify(paymentPayload, requirements), { code: 'wrong_recipient' });
});

test('rejects a nonce already used by the USDC contract', async () => {
  const { core, paymentPayload, requirements } = await fixture({ used: true });
  await assert.rejects(core.verify(paymentPayload, requirements), { code: 'replayed_nonce' });
});

test('rejects a payment payload missing required v1 envelope fields', async () => {
  const { core, paymentPayload, requirements } = await fixture();
  const malformed = { ...paymentPayload };
  delete malformed.x402Version;
  delete malformed.scheme;
  delete malformed.network;
  await assert.rejects(core.verify(malformed, requirements), { code: 'unsupported_version' });
});

test('rejects a malformed v1 payload without authorization or signature', async () => {
  const { core, paymentPayload, requirements } = await fixture();
  await assert.rejects(
    core.verify({ ...paymentPayload, payload: { authorization: {} } }, requirements),
    { code: 'invalid_signature' },
  );
  await assert.rejects(
    core.verify({ ...paymentPayload, payload: { signature: paymentPayload.payload.signature } }, requirements),
    { code: 'invalid_payment' },
  );
});

test('rejects v2-shaped payloads because this facilitator supports only v1', async () => {
  const { core, paymentPayload, requirements } = await fixture();
  const v2Payload = {
    x402Version: 2,
    accepted: {
      scheme: 'exact', network: 'eip155:84532', amount: '1000', asset: BASE_SEPOLIA_USDC,
      payTo: requirements.payTo, extra: { assetTransferMethod: 'unsupported' },
    },
    payload: paymentPayload.payload,
  };
  await assert.rejects(core.verify(v2Payload, requirements), { code: 'unsupported_version' });
});

test('rejects a payload whose network does not match the v1 requirement network', async () => {
  const { core, paymentPayload, requirements } = await fixture();
  await assert.rejects(
    core.verify({ ...paymentPayload, network: 'eip155:84532' }, requirements),
    { code: 'unsupported_network' },
  );
});

test('rejects requirements with an unsupported network or incomplete v1 fields', async () => {
  const { core, paymentPayload, requirements } = await fixture();
  await assert.rejects(
    core.verify(paymentPayload, { ...requirements, network: 'eip155:84532' }),
    { code: 'unsupported_network' },
  );
  const incomplete = { ...requirements };
  delete incomplete.resource;
  await assert.rejects(core.verify(paymentPayload, incomplete), { code: 'invalid_requirements' });
});

test('rejects an explicitly unsupported asset transfer method', async () => {
  const { core, paymentPayload, requirements } = await fixture();
  await assert.rejects(
    core.verify(paymentPayload, {
      ...requirements,
      extra: { ...requirements.extra, assetTransferMethod: 'permit2' },
    }),
    { code: 'unsupported_transfer_method' },
  );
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

test('refuses settlement on a non-testnet RPC before broadcasting', async () => {
  let broadcasts = 0;
  const { core, paymentPayload, requirements } = await fixture({
    providerChainId: 8_453n,
    signingToken: {
      transferWithAuthorization: async () => { broadcasts += 1; throw new Error('must not broadcast'); },
    },
  });
  await assert.rejects(core.settle(paymentPayload, requirements), { code: 'unsupported_network' });
  assert.equal(broadcasts, 0);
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

test('rechecks nonce and balance after verification and before settlement', async () => {
  for (const [field, value, expectedError] of [
    ['used', true, 'replayed_nonce'],
    ['balance', 0n, 'insufficient_balance'],
  ]) {
    let broadcasts = 0;
    const { core, paymentPayload, requirements, token } = await fixture({
      signingToken: {
        transferWithAuthorization: async () => {
          broadcasts += 1;
          return { hash: `0x${'ef'.repeat(32)}`, wait: async () => ({ status: 1 }) };
        },
      },
    });
    await core.verify(paymentPayload, requirements);
    token.state[field] = value;
    await assert.rejects(core.settle(paymentPayload, requirements), { code: expectedError });
    assert.equal(token.state.stateReads, 2);
    assert.equal(token.state.balanceReads, 2);
    assert.equal(broadcasts, 0);
  }
});

test('settlement maps the authorization fields and waits for one successful confirmation', async () => {
  const transaction = `0x${'78'.repeat(32)}`;
  let args;
  let waitArgs;
  const signingToken = {
    transferWithAuthorization: async (...transferArgs) => {
      args = transferArgs;
      return {
        hash: transaction,
        wait: async (...confirmationArgs) => {
          waitArgs = confirmationArgs;
          return { status: 1 };
        },
      };
    },
  };
  const { core, paymentPayload, requirements } = await fixture({ signingToken });
  const authorization = paymentPayload.payload.authorization;
  const expectedSignature = Signature.from(paymentPayload.payload.signature);
  const result = await core.settle(paymentPayload, requirements);
  assert.equal(result.success, true);
  assert.equal(result.transaction, transaction);
  assert.deepEqual(args, [
    authorization.from,
    authorization.to,
    1_000n,
    900n,
    2_000n,
    authorization.nonce,
    expectedSignature.v,
    expectedSignature.r,
    expectedSignature.s,
  ]);
  assert.deepEqual(waitArgs, [1, 90_000]);
});

test('does not rebroadcast a successfully settled nonce on a sequential retry', async () => {
  let broadcasts = 0;
  const signingToken = {
    transferWithAuthorization: async () => {
      broadcasts += 1;
      return { hash: `0x${'9a'.repeat(32)}`, wait: async () => ({ status: 1 }) };
    },
  };
  const { core, paymentPayload, requirements } = await fixture({ signingToken });
  await core.settle(paymentPayload, requirements);
  await assert.rejects(core.settle(paymentPayload, requirements), { code: 'replayed_nonce' });
  assert.equal(broadcasts, 1);
});

test('concurrent settlement requests broadcast at most once', async () => {
  let broadcasts = 0;
  let markWaitStarted;
  let finishReceipt;
  const waitStarted = new Promise((resolve) => { markWaitStarted = resolve; });
  const receiptPending = new Promise((resolve) => { finishReceipt = resolve; });
  const signingToken = {
    transferWithAuthorization: async () => {
      broadcasts += 1;
      return {
        hash: `0x${'ab'.repeat(32)}`,
        wait: async () => {
          markWaitStarted();
          return receiptPending;
        },
      };
    },
  };
  const { core, paymentPayload, requirements } = await fixture({ signingToken });
  const firstSettlement = core.settle(paymentPayload, requirements);
  await waitStarted;
  const concurrentSettlement = await core.settle(paymentPayload, requirements);
  assert.equal(concurrentSettlement.success, false);
  assert.equal(concurrentSettlement.errorReason, 'settlement_pending');
  assert.equal(broadcasts, 1);
  finishReceipt({ status: 1 });
  assert.equal((await firstSettlement).success, true);
  assert.equal(broadcasts, 1);
});

test('concurrent settlement before the broadcast hash is available cannot start a second broadcast', async () => {
  let broadcasts = 0;
  let markSigningStarted;
  let releaseTransactionResponse;
  let markWaitStarted;
  let finishReceipt;
  const signingStarted = new Promise((resolve) => { markSigningStarted = resolve; });
  const transactionResponsePending = new Promise((resolve) => { releaseTransactionResponse = resolve; });
  const waitStarted = new Promise((resolve) => { markWaitStarted = resolve; });
  const receiptPending = new Promise((resolve) => { finishReceipt = resolve; });
  const signingToken = {
    transferWithAuthorization: async () => {
      broadcasts += 1;
      markSigningStarted();
      await transactionResponsePending;
      return {
        hash: `0x${'cd'.repeat(32)}`,
        wait: async () => {
          markWaitStarted();
          return receiptPending;
        },
      };
    },
  };
  const { core, paymentPayload, requirements } = await fixture({ signingToken });
  const firstSettlement = core.settle(paymentPayload, requirements);
  await signingStarted;
  await assert.rejects(core.settle(paymentPayload, requirements), { code: 'settlement_in_progress' });
  assert.equal(broadcasts, 1);
  releaseTransactionResponse();
  await waitStarted;
  finishReceipt({ status: 1 });
  assert.equal((await firstSettlement).success, true);
  assert.equal(broadcasts, 1);
});

test('a delayed verification failure cannot release settlement ownership before the hash is available', async () => {
  const firstSimulationStarted = deferred();
  const firstSimulation = deferred();
  const signingStarted = deferred();
  const transactionResponse = deferred();
  const transaction = `0x${'de'.repeat(32)}`;
  let simulationCount = 0;
  let broadcasts = 0;
  const signingToken = {
    transferWithAuthorization: async () => {
      broadcasts += 1;
      signingStarted.resolve();
      await transactionResponse.promise;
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
  const { core, paymentPayload, requirements } = await fixture({
    simulate: async () => {
      simulationCount += 1;
      if (simulationCount === 1) {
        firstSimulationStarted.resolve();
        return firstSimulation.promise;
      }
      return '0x';
    },
    signingToken,
  });

  const delayedVerification = core.verify(paymentPayload, requirements);
  await firstSimulationStarted.promise;
  const settlement = core.settle(paymentPayload, requirements);
  await signingStarted.promise;

  firstSimulation.reject(new Error('delayed verification RPC failure'));
  await assert.rejects(delayedVerification, { code: 'simulation_failed' });
  assert.equal(core.reservations.size, 1);
  assert.equal([...core.reservations.values()][0].settling, true);
  await assert.rejects(core.settle(paymentPayload, requirements), { code: 'settlement_in_progress' });
  assert.equal(broadcasts, 1);

  transactionResponse.resolve();
  const pending = await settlement;
  assert.equal(pending.errorReason, 'settlement_pending');
  assert.equal(pending.transaction, transaction);
  const retry = await core.settle(paymentPayload, requirements);
  assert.equal(retry.errorReason, 'settlement_pending');
  assert.equal(retry.transaction, transaction);
  assert.equal(broadcasts, 1);
});

test('a delayed verification failure preserves and reconciles the pending broadcast hash', async () => {
  const firstSimulationStarted = deferred();
  const firstSimulation = deferred();
  const transaction = `0x${'ef'.repeat(32)}`;
  let simulationCount = 0;
  let broadcasts = 0;
  let receipt = null;
  const receiptHashes = [];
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
  const { core, paymentPayload, requirements } = await fixture({
    simulate: async () => {
      simulationCount += 1;
      if (simulationCount === 1) {
        firstSimulationStarted.resolve();
        return firstSimulation.promise;
      }
      return '0x';
    },
    signingToken,
    getReceipt: async (hash) => {
      receiptHashes.push(hash);
      return receipt;
    },
  });

  const delayedVerification = core.verify(paymentPayload, requirements);
  await firstSimulationStarted.promise;
  const pending = await core.settle(paymentPayload, requirements);
  assert.equal(pending.errorReason, 'settlement_pending');
  assert.equal(pending.transaction, transaction);

  firstSimulation.reject(new Error('delayed verification RPC failure'));
  await assert.rejects(delayedVerification, { code: 'simulation_failed' });
  const reservation = [...core.reservations.values()][0];
  assert.equal(reservation.pendingTransaction, transaction);
  assert.equal(core.reservations.size, 1);

  const unresolved = await core.settle(paymentPayload, requirements);
  assert.equal(unresolved.errorReason, 'settlement_pending');
  assert.equal(unresolved.transaction, transaction);
  receipt = { status: 1 };
  const reconciled = await core.settle(paymentPayload, requirements);
  assert.equal(reconciled.success, true);
  assert.equal(reconciled.transaction, transaction);
  assert.deepEqual(receiptHashes, [transaction, transaction]);
  assert.equal(broadcasts, 1);
});

test('a delayed successful verification reconciles an interleaved pending hash without rebroadcasting', async () => {
  const firstSimulationStarted = deferred();
  const firstSimulation = deferred();
  const transaction = `0x${'fa'.repeat(32)}`;
  let simulationCount = 0;
  let broadcasts = 0;
  let receipt = null;
  const receiptHashes = [];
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
  const { core, paymentPayload, requirements } = await fixture({
    simulate: async () => {
      simulationCount += 1;
      if (simulationCount === 1) {
        firstSimulationStarted.resolve();
        return firstSimulation.promise;
      }
      return '0x';
    },
    signingToken,
    getReceipt: async (hash) => {
      receiptHashes.push(hash);
      return receipt;
    },
  });

  const delayedSettlement = core.settle(paymentPayload, requirements);
  await firstSimulationStarted.promise;
  const interleavedSettlement = await core.settle(paymentPayload, requirements);
  assert.equal(interleavedSettlement.errorReason, 'settlement_pending');
  assert.equal(interleavedSettlement.transaction, transaction);
  assert.equal(broadcasts, 1);

  firstSimulation.resolve('0x');
  const resumedSettlement = await delayedSettlement;
  assert.equal(resumedSettlement.errorReason, 'settlement_pending');
  assert.equal(resumedSettlement.transaction, transaction);
  assert.deepEqual(receiptHashes, [transaction]);
  assert.equal(broadcasts, 1);

  receipt = { status: 1 };
  const reconciled = await core.settle(paymentPayload, requirements);
  assert.equal(reconciled.success, true);
  assert.equal(reconciled.transaction, transaction);
  assert.deepEqual(receiptHashes, [transaction, transaction]);
  assert.equal(broadcasts, 1);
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
