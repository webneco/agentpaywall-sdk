import {
  build402Response,
  resolveRpcUrl,
  resolveUsdcMintAddress,
} from './payment-response';
import { recordTransaction } from './recorder';
import {
  createInMemoryReplayStore,
  maybeWarnAboutMultiInstanceReplay,
} from './replay-store';
import type { AgentPaywallConfig, ReplayStore } from './types';
import { verifyUSDCPayment } from './verify';

type NextHandler = (request: Request) => Promise<Response>;

// Vercel / serverless note: this default store is per-lambda-instance. On
// Vercel you MUST pass config.replayStore — a warning is logged at
// middleware construction if the Vercel env is detected without a store.
const defaultReplayStore: ReplayStore = createInMemoryReplayStore();

/**
 * Wraps a Next.js App Router route handler with AgentPaywall payment enforcement.
 */
export function withAgentPaywall(
  config: AgentPaywallConfig,
  handler: NextHandler,
) {
  if (config.network === 'mainnet-beta' && (!config.replayStore || config.allowReplay === true)) {
    throw new Error('Mainnet requires a shared atomic replayStore and replay protection enabled.');
  }
  const replayStore = config.replayStore ?? defaultReplayStore;
  if (!config.replayStore) maybeWarnAboutMultiInstanceReplay();

  return async (request: Request): Promise<Response> => {
    const paymentProof = request.headers.get('x-payment-proof') ?? undefined;

    if (!paymentProof) {
      return Response.json(build402Response(config), { status: 402 });
    }

    if (
      config.allowReplay !== true &&
      (await replayStore.seen(paymentProof))
    ) {
      return Response.json(
        {
          error: 'Forbidden',
          code: 'REPLAY_DETECTED',
          message: 'Transaction signature has already been used',
        },
        { status: 403 },
      );
    }

    const result = await verifyUSDCPayment({
      txSignature: paymentProof,
      expectedRecipient: config.recipientWallet,
      expectedAmountUsdc: config.priceUsdc,
      rpcUrl: resolveRpcUrl(config),
      usdcMintAddress: resolveUsdcMintAddress(config),
      timeoutMs: config.verifyTimeout,
      maxTxAgeSeconds: config.maxTxAgeSeconds,
      onError: config.onError,
    });

    if (!result.valid) {
      return Response.json(
        {
          ...build402Response(config),
          verificationError: result.error,
          verificationErrorCode: result.errorCode,
        },
        { status: 402 },
      );
    }

    if (config.onPaymentVerified) {
      config.onPaymentVerified({
        signature: paymentProof,
        amountUsdc: result.actualAmountUsdc ?? config.priceUsdc,
        senderWallet: result.senderWallet,
      });
    }

    if (config.platformApiKey) {
      await recordTransaction({
        txSignature: paymentProof,
        apiId: config.apiId,
        consumerWallet: result.senderWallet,
        amountUsdc: result.actualAmountUsdc,
        platformApiKey: config.platformApiKey,
        onError: config.onError,
        userAgent: request.headers.get('user-agent') ?? undefined,
      });
    }

    return handler(request);
  };
}

export type { NextHandler };
