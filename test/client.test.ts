import { Keypair, PublicKey, type Transaction } from '@solana/web3.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const sendMock = vi.fn<(...args: unknown[]) => Promise<string>>();

vi.mock('@solana/web3.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@solana/web3.js')>();
  return {
    ...actual,
    sendAndConfirmTransaction: (...args: unknown[]) => sendMock(...args),
  };
});

import {
  PaymentError,
  createKeypairPayer,
  createPaywallFetch,
  fetchWithPayment,
  type PaymentDetails,
} from '../src/client';

const DEVNET_USDC = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const RECIPIENT = Keypair.generate().publicKey.toBase58();

const DETAILS: PaymentDetails = {
  network: 'solana',
  currency: 'USDC',
  amount: 0.001,
  recipient: RECIPIENT,
  memo: 'api_test',
  usdcMintAddress: DEVNET_USDC,
  rpcUrl: 'https://api.devnet.solana.com',
};

function challenge(details: Partial<PaymentDetails> = {}): Response {
  return Response.json(
    { error: 'Payment Required', code: 'PAYMENT_REQUIRED', paymentDetails: { ...DETAILS, ...details } },
    { status: 402 },
  );
}

beforeEach(() => {
  sendMock.mockReset();
});

describe('fetchWithPayment', () => {
  it('returns non-402 responses without paying', async () => {
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    const pay = vi.fn();

    const res = await fetchWithPayment('https://api.test/data', undefined, {
      pay,
      maxPriceUsdc: 1,
      fetch: fetchMock,
    });

    expect(res.status).toBe(200);
    expect(pay).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('pays the 402 and retries with X-Payment-Proof, keeping caller headers', async () => {
    const fetchMock = vi
      .fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(challenge())
      .mockResolvedValueOnce(Response.json({ data: 'paid' }));
    const pay = vi.fn(async () => 'sig-123');
    const onPayment = vi.fn();

    const res = await fetchWithPayment(
      'https://api.test/data',
      { method: 'POST', body: '{"q":1}', headers: { 'x-trace': 'abc' } },
      { pay, maxPriceUsdc: 0.01, fetch: fetchMock, onPayment },
    );

    expect(await res.json()).toEqual({ data: 'paid' });
    expect(pay).toHaveBeenCalledWith(DETAILS);
    expect(onPayment).toHaveBeenCalledWith({ signature: 'sig-123', details: DETAILS });

    const retryInit = fetchMock.mock.calls[1]?.[1];
    const retryHeaders = new Headers(retryInit?.headers);
    expect(retryHeaders.get('x-payment-proof')).toBe('sig-123');
    expect(retryHeaders.get('x-trace')).toBe('abc');
    expect(retryInit?.method).toBe('POST');
    expect(retryInit?.body).toBe('{"q":1}');
  });

  it('retries a Request input with its original headers', async () => {
    const fetchMock = vi
      .fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(challenge())
      .mockResolvedValueOnce(Response.json({ ok: true }));

    await fetchWithPayment(
      new Request('https://api.test/data', { headers: { authorization: 'Bearer t' } }),
      undefined,
      { pay: async () => 'sig-req', maxPriceUsdc: 1, fetch: fetchMock },
    );

    const retryHeaders = new Headers(fetchMock.mock.calls[1]?.[1]?.headers);
    expect(retryHeaders.get('authorization')).toBe('Bearer t');
    expect(retryHeaders.get('x-payment-proof')).toBe('sig-req');
  });

  it('refuses to pay above maxPriceUsdc', async () => {
    const pay = vi.fn();

    const attempt = fetchWithPayment('https://api.test/data', undefined, {
      pay,
      maxPriceUsdc: 0.0005,
      fetch: async () => challenge(),
    });

    await expect(attempt).rejects.toMatchObject({ code: 'PRICE_EXCEEDS_MAX' });
    expect(pay).not.toHaveBeenCalled();
  });

  it('refuses non-positive amounts', async () => {
    const attempt = fetchWithPayment('https://api.test/data', undefined, {
      pay: vi.fn(),
      maxPriceUsdc: 1,
      fetch: async () => challenge({ amount: 0 }),
    });

    await expect(attempt).rejects.toBeInstanceOf(PaymentError);
  });

  it('returns 402s that are not AgentPaywall challenges untouched', async () => {
    const pay = vi.fn();

    const res = await fetchWithPayment('https://api.test/data', undefined, {
      pay,
      maxPriceUsdc: 1,
      fetch: async () => new Response('pay up', { status: 402 }),
    });

    expect(res.status).toBe(402);
    expect(await res.text()).toBe('pay up');
    expect(pay).not.toHaveBeenCalled();
  });

  it('createPaywallFetch binds the options', async () => {
    const fetchMock = vi
      .fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(challenge())
      .mockResolvedValueOnce(Response.json({ ok: true }));
    const paidFetch = createPaywallFetch({ pay: async () => 'sig', maxPriceUsdc: 1, fetch: fetchMock });

    const res = await paidFetch('https://api.test/data');

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('createKeypairPayer', () => {
  it('sends a checked USDC transfer for the exact amount, plus the memo', async () => {
    sendMock.mockResolvedValue('sig-onchain');
    const keypair = Keypair.generate();

    const signature = await createKeypairPayer({ keypair })(DETAILS);

    expect(signature).toBe('sig-onchain');
    const [, tx, signers] = sendMock.mock.calls[0] as [unknown, Transaction, Keypair[]];
    expect(signers).toEqual([keypair]);
    expect(tx.instructions).toHaveLength(2);

    const [transfer, memo] = tx.instructions;
    // TransferChecked layout: [12, amount u64 LE, decimals u8]
    expect(transfer?.data[0]).toBe(12);
    expect(transfer?.data.readBigUInt64LE(1)).toBe(1_000n);
    expect(transfer?.data[9]).toBe(6);
    expect(memo?.programId.equals(new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'))).toBe(true);
    expect(memo?.data.toString('utf8')).toBe('api_test');
  });

  it('adds an idempotent ATA create only when createRecipientAccount is set', async () => {
    sendMock.mockResolvedValue('sig');

    await createKeypairPayer({ keypair: Keypair.generate(), createRecipientAccount: true })(DETAILS);

    const tx = sendMock.mock.calls[0]?.[1] as Transaction;
    expect(tx.instructions).toHaveLength(3);
  });

  it('refuses mints outside the allowlist', async () => {
    const pay = createKeypairPayer({ keypair: Keypair.generate() });

    await expect(
      pay({ ...DETAILS, usdcMintAddress: Keypair.generate().publicKey.toBase58() }),
    ).rejects.toMatchObject({ code: 'UNEXPECTED_MINT' });
    expect(sendMock).not.toHaveBeenCalled();
  });
});
