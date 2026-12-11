import { chmod, readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { Contract, JsonRpcProvider, Wallet, hexlify, randomBytes } from 'ethers';
import {
  BASE_SEPOLIA_CHAIN_ID,
  BASE_SEPOLIA_NETWORK,
  BASE_SEPOLIA_USDC,
  FacilitatorCore,
  assertSupportedChainId,
  createFacilitatorServer,
} from './facilitator.mjs';
import { createResourceServer } from './resource-server.mjs';

const KEY_FILE = new URL('./.demo-keys.json', import.meta.url);
const MIN_FACILITATOR_GAS_WEI = 1_000_000_000_000n;
const USDC_ABI = [
  'function name() view returns (string)',
  'function version() view returns (string)',
  'function balanceOf(address account) view returns (uint256)',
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

async function loadOrCreateDemoWallets() {
  if (process.env.DEMO_PAYER_PRIVATE_KEY && process.env.DEMO_FACILITATOR_PRIVATE_KEY) {
    return {
      payer: new Wallet(process.env.DEMO_PAYER_PRIVATE_KEY),
      facilitator: new Wallet(process.env.DEMO_FACILITATOR_PRIVATE_KEY),
    };
  }

  try {
    const data = JSON.parse(await readFile(KEY_FILE, 'utf8'));
    return {
      payer: new Wallet(data.payerPrivateKey),
      facilitator: new Wallet(data.facilitatorPrivateKey),
    };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const payer = Wallet.createRandom();
  const facilitator = Wallet.createRandom();
  const data = JSON.stringify({ payerPrivateKey: payer.privateKey, facilitatorPrivateKey: facilitator.privateKey }, null, 2);
  await writeFile(KEY_FILE, data, { mode: 0o600, flag: 'wx' });
  await chmod(KEY_FILE, 0o600);
  return { payer, facilitator };
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  return `http://127.0.0.1:${address.port}`;
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

function jsonFromHeader(value) {
  return JSON.parse(Buffer.from(value, 'base64').toString('utf8'));
}

async function requestPaidResource(resourceUrl, paymentPayload) {
  return fetch(`${resourceUrl}/paid`, {
    headers: paymentPayload
      ? { 'X-PAYMENT': Buffer.from(JSON.stringify(paymentPayload)).toString('base64') }
      : {},
  });
}

async function runDemo() {
  const rpcUrl = process.env.BASE_SEPOLIA_RPC_URL ?? 'https://sepolia.base.org';
  const provider = new JsonRpcProvider(rpcUrl, Number(BASE_SEPOLIA_CHAIN_ID));
  const network = await provider.getNetwork();
  assertSupportedChainId(network.chainId);

  const { payer: payerWallet, facilitator: facilitatorWallet } = await loadOrCreateDemoWallets();
  const payer = payerWallet.connect(provider);
  const facilitator = facilitatorWallet.connect(provider);
  const usdc = new Contract(BASE_SEPOLIA_USDC, USDC_ABI, provider);
  const [payerEth, facilitatorEth, payerUsdc] = await Promise.all([
    provider.getBalance(payer.address),
    provider.getBalance(facilitator.address),
    usdc.balanceOf(payer.address),
  ]);
  const [domainName, domainVersion] = await Promise.all([usdc.name(), usdc.version()]);
  if (domainName !== 'USDC' || domainVersion !== '2') {
    throw new Error(`Unexpected Base Sepolia USDC EIP-712 domain: ${domainName} / ${domainVersion}.`);
  }

  console.log(`network: ${BASE_SEPOLIA_NETWORK} (chain ID ${network.chainId})`);
  console.log(`payer: ${payer.address}`);
  console.log(`facilitator: ${facilitator.address}`);
  console.log(`payer ETH: ${payerEth.toString()} wei`);
  console.log(`facilitator ETH: ${facilitatorEth.toString()} wei`);
  console.log(`payer USDC: ${payerUsdc.toString()} atomic units`);

  if (facilitatorEth < MIN_FACILITATOR_GAS_WEI || payerUsdc < 1000n) {
    console.log('FUNDING_REQUIRED');
    console.log('Fund the facilitator address with Base Sepolia ETH and the payer address with Circle Base Sepolia USDC.');
    console.log('Private keys are stored only in ignored .demo-keys.json (mode 0600) so this run can resume after funding.');
    const fundingRecord = [
      'Base Sepolia live demo funding preflight',
      'Status: blocked before the signed-payment flow; no payment or settlement transaction was sent.',
      `Network: ${BASE_SEPOLIA_NETWORK} (chain ID ${network.chainId})`,
      `Payer: ${payer.address}`,
      `Facilitator: ${facilitator.address}`,
      `Payer ETH (not required; signing is off-chain): ${payerEth} wei`,
      `Facilitator ETH: ${facilitatorEth} wei`,
      `Payer USDC: ${payerUsdc} atomic units`,
      'Required: Base Sepolia ETH for the facilitator to submit settlement and at least 1,000 atomic units of Base Sepolia USDC for the payer.',
      'Transaction hashes: none; no on-chain transaction was attempted.',
      '',
    ].join('\n');
    await writeFile(new URL('./demo_transcript.txt', import.meta.url), fundingRecord, { mode: 0o644 });
    return 2;
  }

  const payTo = Wallet.createRandom().address;
  const facilitatorServer = createFacilitatorServer(new FacilitatorCore({ provider, signer: facilitator }));
  const facilitatorUrl = await listen(facilitatorServer);
  const steps = [];
  const resourceServer = createResourceServer({
    payTo,
    amount: '1000',
    facilitatorUrl,
    onPaymentStep: (step) => steps.push(step),
  });
  const resourceUrl = await listen(resourceServer);

  try {
    const transcript = [];
    const first = await requestPaidResource(resourceUrl);
    const required = (await first.json()).accepts[0];
    transcript.push(`GET /paid -> ${first.status} Payment Required`);
    transcript.push(`PaymentRequirements: ${JSON.stringify(required)}`);

    const timestamp = Math.floor(Date.now() / 1000);
    const authorization = {
      from: payer.address,
      to: required.payTo,
      value: required.maxAmountRequired,
      validAfter: String(timestamp - 5),
      validBefore: String(timestamp + 60),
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
    const paymentPayload = { x402Version: 1, scheme: 'exact', network: LEGACY_NETWORK, payload: { signature, authorization } };
    transcript.push(`EIP-712 authorization signed: from=${payer.address}, to=${required.payTo}, value=${authorization.value} atomic USDC, nonce=${authorization.nonce}`);

    const paid = await requestPaidResource(resourceUrl, paymentPayload);
    const body = await paid.json();
    transcript.push(`POST /verify -> isValid=${steps[0]?.result.isValid} payer=${steps[0]?.result.payer} amount=${steps[0]?.result.amount}`);
    transcript.push(`POST /settle -> success=${steps[1]?.result.success} network=${steps[1]?.result.network} transaction=${steps[1]?.result.transaction}`);
    transcript.push(`GET /paid with X-PAYMENT -> ${paid.status}`);
    transcript.push(`Response: ${JSON.stringify(body)}`);
    if (!paid.ok) throw new Error(`Paid resource returned HTTP ${paid.status}: ${JSON.stringify(body)}`);
    const settlement = jsonFromHeader(paid.headers.get('X-PAYMENT-RESPONSE'));
    transcript.push(`PAYMENT-RESPONSE: ${JSON.stringify(settlement)}`);
    const output = `${transcript.join('\n')}\n`;
    console.log('\n--- demo transcript ---');
    console.log(output);
    await writeFile(new URL('./demo_transcript.txt', import.meta.url), output, { mode: 0o644 });
    return 0;
  } finally {
    await close(facilitatorServer);
    await close(resourceServer);
  }
}

const LEGACY_NETWORK = 'base-sepolia';

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = await runDemo();
  } catch (error) {
    console.error(`demo failed: ${error.message}`);
    process.exitCode = 1;
  }
}
