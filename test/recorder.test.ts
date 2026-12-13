import { afterEach, describe, expect, it, vi } from 'vitest';
import { recordTransaction } from '../src/recorder';

const payment = {
  txSignature: 'confirmed-payment',
  apiId: 'api-one',
  consumerWallet: 'wallet-one',
  amountUsdc: 0.001,
  platformApiKey: 'server-key',
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('dashboard recording', () => {
  it('retries a temporary error and sends the key only as a header without following redirects', async () => {
    vi.stubEnv('AGENTPAYWALL_PLATFORM_URL', 'https://example.com');
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ success: true, transactionId: 'receipt-one' }, { status: 201 }));
    vi.stubGlobal('fetch', fetcher);
    expect(await recordTransaction(payment)).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(2);
    const [url, init] = fetcher.mock.calls[0];
    expect(String(url)).toBe('https://example.com/api/transactions/record');
    expect(init.redirect).toBe('error');
    expect(init.headers['X-Platform-Api-Key']).toBe(payment.platformApiKey);
    expect(JSON.parse(init.body)).not.toHaveProperty('platformApiKey');
  });

  it('does not retry a bad key or let a logger break fulfillment', async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 401 }));
    vi.stubGlobal('fetch', fetcher);
    const onError = vi.fn(() => { throw new Error('test logger'); });
    expect(await recordTransaction({ ...payment, onError })).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith('agentpaywall.recordTransaction', {
      apiId: 'api-one', txSignature: 'confirmed-payment', reason: 'HTTP 401',
    });
  });

  it('does not attribute a payment when the verified payer is missing', async () => {
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    expect(await recordTransaction({ ...payment, consumerWallet: undefined, onError: vi.fn() })).toBe(false);
    expect(fetcher).not.toHaveBeenCalled();
  });
});
