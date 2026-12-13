import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaymentVerificationResult } from '../src/types';

const verifyMock = vi.fn<(...args: unknown[]) => Promise<PaymentVerificationResult>>();
const recordMock = vi.fn();

vi.mock('../src/verify', () => ({
  verifyUSDCPayment: (...args: unknown[]) => verifyMock(...args),
}));
vi.mock('../src/recorder', () => ({
  recordTransaction: (...args: unknown[]) => recordMock(...args),
}));

import { agentPaywall } from '../src/express';
import { agentPaywallFastify } from '../src/fastify';
import { withAgentPaywall } from '../src/nextjs';
import { createInMemoryReplayStore } from '../src/replay-store';
import type { AgentPaywallConfig } from '../src/types';

const SENDER = 'SenderWallet22222222222222222222222222222222';

function config(overrides: Partial<AgentPaywallConfig> = {}): AgentPaywallConfig {
  return {
    priceUsdc: 0.001,
    recipientWallet: 'RecipientWallet1111111111111111111111111',
    apiId: 'api_test',
    // Fresh store per test so signatures don't leak between cases.
    replayStore: createInMemoryReplayStore(),
    ...overrides,
  };
}

const VALID: PaymentVerificationResult = {
  valid: true,
  actualAmountUsdc: 0.001,
  senderWallet: SENDER,
};

// ── Adapter harnesses ─────────────────────────────────────────────────────
// Each harness runs one request through an adapter and normalises the
// outcome to { status, body, passed } so the same cases cover all three.

type Outcome = { status: number; body: unknown; passed: boolean; payment?: unknown };
type Harness = (cfg: AgentPaywallConfig, headers: Record<string, string>) => Promise<Outcome>;

const express: Harness = async (cfg, headers) => {
  const req = { headers } as Record<string, unknown>;
  let status = 200;
  let body: unknown;
  let passed = false;
  const res = {
    status(code: number) {
      status = code;
      return res;
    },
    json(payload: unknown) {
      body = payload;
      return res;
    },
  };
  await agentPaywall(cfg)(req as never, res as never, () => {
    passed = true;
  });
  return { status, body, passed, payment: req.payment };
};

const nextjs: Harness = async (cfg, headers) => {
  let passed = false;
  const handler = withAgentPaywall(cfg, async () => {
    passed = true;
    return Response.json({ ok: true });
  });
  const res = await handler(new Request('https://api.test/data', { headers }));
  return { status: res.status, body: await res.json(), passed };
};

const fastify: Harness = async (cfg, headers) => {
  let status = 200;
  let body: unknown;
  let sent = false;
  const reply = {
    code(code: number) {
      status = code;
      return reply;
    },
    header() {
      return reply;
    },
    send(payload: unknown) {
      sent = true;
      body = payload;
    },
  };
  await agentPaywallFastify(cfg)({ headers }, reply);
  return { status, body, passed: !sent };
};

const ADAPTERS: Array<[string, Harness]> = [
  ['express', express],
  ['nextjs', nextjs],
  ['fastify', fastify],
];

beforeEach(() => {
  verifyMock.mockReset();
  recordMock.mockReset();
});

describe.each(ADAPTERS)('%s adapter', (_name, run) => {
  it('requires a replay store and does not permit opting out in mainnet mode', async () => {
    await expect(run(config({ network: 'mainnet-beta', replayStore: undefined }), {})).rejects.toThrow('Mainnet requires');
    await expect(run(config({ network: 'mainnet-beta', allowReplay: true }), {})).rejects.toThrow('Mainnet requires');
  });

  it('returns a 402 challenge when X-Payment-Proof is missing', async () => {
    const out = await run(config(), {});

    expect(out.status).toBe(402);
    expect(out.passed).toBe(false);
    expect(out.body).toMatchObject({
      code: 'PAYMENT_REQUIRED',
      paymentDetails: { amount: 0.001, memo: 'api_test' },
    });
    expect(verifyMock).not.toHaveBeenCalled();
  });

  it('passes through when the payment verifies', async () => {
    verifyMock.mockResolvedValue(VALID);

    const out = await run(config(), { 'x-payment-proof': 'sig-ok' });

    expect(out.passed).toBe(true);
    expect(verifyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        txSignature: 'sig-ok',
        expectedRecipient: 'RecipientWallet1111111111111111111111111',
        expectedAmountUsdc: 0.001,
      }),
    );
  });

  it('returns 402 with the verification error when the payment is invalid', async () => {
    verifyMock.mockResolvedValue({
      valid: false,
      error: 'Insufficient USDC amount transferred to recipient',
      errorCode: 'INSUFFICIENT_AMOUNT',
    });

    const out = await run(config(), { 'x-payment-proof': 'sig-short' });

    expect(out.status).toBe(402);
    expect(out.passed).toBe(false);
    expect(out.body).toMatchObject({ verificationErrorCode: 'INSUFFICIENT_AMOUNT' });
  });

  it('rejects a reused signature with 403 without re-verifying', async () => {
    verifyMock.mockResolvedValue(VALID);
    const cfg = config();

    await run(cfg, { 'x-payment-proof': 'sig-once' });
    const replay = await run(cfg, { 'x-payment-proof': 'sig-once' });

    expect(replay.status).toBe(403);
    expect(replay.passed).toBe(false);
    expect(replay.body).toMatchObject({ code: 'REPLAY_DETECTED' });
    expect(verifyMock).toHaveBeenCalledTimes(1);
  });

  it('keeps a signature consumed even when verification fails', async () => {
    verifyMock.mockResolvedValueOnce({ valid: false, errorCode: 'RPC_UNAVAILABLE' });
    verifyMock.mockResolvedValueOnce(VALID);
    const cfg = config();

    await run(cfg, { 'x-payment-proof': 'sig-flaky' });
    const retry = await run(cfg, { 'x-payment-proof': 'sig-flaky' });

    expect(retry.status).toBe(403);
  });

  it('allows reuse when allowReplay is true', async () => {
    verifyMock.mockResolvedValue(VALID);
    const cfg = config({ allowReplay: true });

    await run(cfg, { 'x-payment-proof': 'sig-reuse' });
    const again = await run(cfg, { 'x-payment-proof': 'sig-reuse' });

    expect(again.passed).toBe(true);
  });

  it('records the payment with the on-chain sender when platformApiKey is set', async () => {
    verifyMock.mockResolvedValue(VALID);

    await run(config({ platformApiKey: 'pk_test' }), {
      'x-payment-proof': 'sig-record',
      'user-agent': 'agent/1.0',
    });

    expect(recordMock).toHaveBeenCalledWith(
      expect.objectContaining({
        txSignature: 'sig-record',
        apiId: 'api_test',
        consumerWallet: SENDER,
        platformApiKey: 'pk_test',
        userAgent: 'agent/1.0',
      }),
    );
  });

  it('does not record anything without platformApiKey', async () => {
    verifyMock.mockResolvedValue(VALID);

    await run(config(), { 'x-payment-proof': 'sig-norecord' });

    expect(recordMock).not.toHaveBeenCalled();
  });

  it('calls onPaymentVerified with the verified payment', async () => {
    verifyMock.mockResolvedValue(VALID);
    const onPaymentVerified = vi.fn();

    await run(config({ onPaymentVerified }), { 'x-payment-proof': 'sig-cb' });

    expect(onPaymentVerified).toHaveBeenCalledWith({
      signature: 'sig-cb',
      amountUsdc: 0.001,
      senderWallet: SENDER,
    });
  });
});

describe('express adapter specifics', () => {
  it('attaches payment info to req.payment', async () => {
    verifyMock.mockResolvedValue(VALID);

    const out = await express(config(), { 'x-payment-proof': 'sig-req' });

    expect(out.payment).toEqual({
      txSignature: 'sig-req',
      amountUsdc: 0.001,
      senderWallet: SENDER,
    });
  });
});
