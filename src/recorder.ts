type RecordTransactionParams = {
  txSignature: string;
  apiId: string;
  consumerWallet?: string;
  amountUsdc?: number;
  platformApiKey: string;
  userAgent?: string;
  onError?: (scope: string, error: unknown) => void;
};

const DEFAULT_PLATFORM_URL = 'https://apwall-web.vercel.app';
const RETRYABLE = (status: number) => status === 429 || status >= 500;

/** Reports verified transfers without making API access depend on the dashboard. */
export async function recordTransaction(params: RecordTransactionParams): Promise<boolean> {
  const { platformApiKey, onError, ...event } = params;
  const { apiId, txSignature, amountUsdc, consumerWallet } = event;
  const failed = (reason: string): false => {
    const detail = { apiId, txSignature, reason };
    try {
      if (onError) onError('agentpaywall.recordTransaction', detail);
      else console.warn('[agentpaywall] Payment verified but not recorded:', detail);
    } catch {
      // A custom logger must not interrupt delivery of the paid response.
    }
    return false;
  };
  if (!consumerWallet || typeof amountUsdc !== 'number' || !Number.isFinite(amountUsdc) || amountUsdc <= 0) {
    return failed('missing verified payer or amount');
  }

  let endpoint: URL;
  try {
    const origin = new URL(process.env.AGENTPAYWALL_PLATFORM_URL ?? DEFAULT_PLATFORM_URL);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname);
    if (origin.username || origin.password || (origin.protocol !== 'https:' && !(loopback && origin.protocol === 'http:'))) {
      return failed('invalid platform URL');
    }
    endpoint = new URL('/api/transactions/record', origin);
  } catch {
    return failed('invalid platform URL');
  }

  let reason = 'request failed or timed out';
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          'X-Platform-Api-Key': platformApiKey,
        },
        body: JSON.stringify(event),
        signal: AbortSignal.timeout(2500),
      });
      if (response.status === 200 || response.status === 201) {
        const result: unknown = await response.json().catch(() => null);
        if (typeof result === 'object' && result !== null
            && 'success' in result && result.success === true
            && 'transactionId' in result && typeof result.transactionId === 'string') return true;
        return failed('unexpected recorder response');
      }
      reason = `HTTP ${response.status}`;
      if (!RETRYABLE(response.status)) return failed(reason);
    } catch {
      reason = 'request failed or timed out';
    }
  }
  return failed(reason);
}
