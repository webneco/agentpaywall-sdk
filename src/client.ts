import {
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
} from '@solana/spl-token';
import {
  type Keypair,
  Connection,
  PublicKey,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from '@solana/web3.js';
import type { Payment402Response } from './types';

const DEVNET_USDC = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const MAINNET_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const USDC_DECIMALS = 6;
const MEMO_PROGRAM_ID = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');

export type PaymentDetails = Payment402Response['paymentDetails'];

/** Pays for one call and returns the Solana transaction signature. */
export type PayFn = (details: PaymentDetails) => Promise<string>;

export type PaymentErrorCode =
  | 'PRICE_EXCEEDS_MAX'
  | 'UNSUPPORTED_PAYMENT'
  | 'UNEXPECTED_MINT';

export class PaymentError extends Error {
  readonly code: PaymentErrorCode;
  readonly details?: PaymentDetails;

  constructor(code: PaymentErrorCode, message: string, details?: PaymentDetails) {
    super(message);
    this.name = 'PaymentError';
    this.code = code;
    this.details = details;
  }
}

export interface FetchWithPaymentOptions {
  /** Performs the payment. Use createKeypairPayer() or bring your own wallet. */
  pay: PayFn;
  /**
   * Hard ceiling per call, in USDC. A 402 asking for more throws
   * PaymentError('PRICE_EXCEEDS_MAX') without paying. Required so an agent
   * can never be talked into an arbitrary charge by the server it calls.
   */
  maxPriceUsdc: number;
  /** Custom fetch implementation (defaults to globalThis.fetch). */
  fetch?: typeof fetch;
  /** Called after a payment is sent, before the request is retried. */
  onPayment?: (payment: { signature: string; details: PaymentDetails }) => void;
}

function parsePaymentDetails(body: unknown): PaymentDetails | null {
  if (!body || typeof body !== 'object') return null;
  const details = (body as { paymentDetails?: unknown }).paymentDetails;
  if (!details || typeof details !== 'object') return null;

  const d = details as Record<string, unknown>;
  if (
    typeof d.amount !== 'number' ||
    typeof d.recipient !== 'string' ||
    typeof d.usdcMintAddress !== 'string' ||
    typeof d.rpcUrl !== 'string'
  ) {
    return null;
  }
  return details as PaymentDetails;
}

/**
 * fetch() that handles AgentPaywall 402 challenges: on a 402 it pays via
 * `options.pay`, then retries once with `X-Payment-Proof`. Non-402 responses
 * and 402s without AgentPaywall payment details are returned untouched.
 *
 * The request is sent twice when payment is needed, so `init.body` must be
 * replayable (string, Blob, ArrayBuffer, FormData, URLSearchParams) — not a
 * ReadableStream.
 */
export async function fetchWithPayment(
  input: string | URL | Request,
  init: RequestInit | undefined,
  options: FetchWithPaymentOptions,
): Promise<Response> {
  const doFetch = options.fetch ?? globalThis.fetch;
  const retryInput = input instanceof Request ? input.clone() : input;

  const first = await doFetch(input, init);
  if (first.status !== 402) return first;

  let body: unknown;
  try {
    body = await first.clone().json();
  } catch {
    return first;
  }

  const details = parsePaymentDetails(body);
  if (!details) return first;

  if (details.network !== 'solana' || details.currency !== 'USDC') {
    throw new PaymentError(
      'UNSUPPORTED_PAYMENT',
      `Unsupported payment request: ${String(details.currency)} on ${String(details.network)}`,
      details,
    );
  }

  if (!(details.amount > 0) || details.amount > options.maxPriceUsdc) {
    throw new PaymentError(
      'PRICE_EXCEEDS_MAX',
      `API asks ${details.amount} USDC per call; maxPriceUsdc is ${options.maxPriceUsdc}`,
      details,
    );
  }

  const signature = await options.pay(details);
  options.onPayment?.({ signature, details });

  const headers = new Headers(
    retryInput instanceof Request ? retryInput.headers : undefined,
  );
  new Headers(init?.headers).forEach((value, key) => headers.set(key, value));
  headers.set('X-Payment-Proof', signature);

  return doFetch(retryInput, { ...init, headers });
}

/** Returns a fetch-compatible function with payment handling baked in. */
export function createPaywallFetch(options: FetchWithPaymentOptions) {
  return (input: string | URL | Request, init?: RequestInit) =>
    fetchWithPayment(input, init, options);
}

export interface KeypairPayerOptions {
  /** Wallet that pays. Needs USDC plus a little SOL for fees. */
  keypair: Keypair;
  /**
   * Your own RPC endpoint. Defaults to the rpcUrl advertised in the 402,
   * which is controlled by the API you are calling.
   */
  rpcUrl?: string;
  /** Mints this payer will send. Defaults to devnet + mainnet USDC. */
  allowedMints?: string[];
  /**
   * Create the recipient's USDC token account if it doesn't exist. The payer
   * funds the rent (~0.002 SOL), so this is off by default.
   */
  createRecipientAccount?: boolean;
}

/**
 * A PayFn that signs a USDC transfer with a local Keypair — the simplest
 * setup for server-side agents. Waits for 'confirmed' commitment, which is
 * what the AgentPaywall middleware verifies against.
 */
export function createKeypairPayer(options: KeypairPayerOptions): PayFn {
  const allowedMints = options.allowedMints ?? [DEVNET_USDC, MAINNET_USDC];

  return async (details) => {
    if (!allowedMints.includes(details.usdcMintAddress)) {
      throw new PaymentError(
        'UNEXPECTED_MINT',
        `Refusing to pay with mint ${details.usdcMintAddress}`,
        details,
      );
    }

    const payer = options.keypair.publicKey;
    const mint = new PublicKey(details.usdcMintAddress);
    const recipient = new PublicKey(details.recipient);
    const source = getAssociatedTokenAddressSync(mint, payer);
    const destination = getAssociatedTokenAddressSync(mint, recipient, true);
    const amount = BigInt(Math.round(details.amount * 10 ** USDC_DECIMALS));

    const tx = new Transaction();
    if (options.createRecipientAccount) {
      tx.add(
        createAssociatedTokenAccountIdempotentInstruction(payer, destination, recipient, mint),
      );
    }
    tx.add(
      createTransferCheckedInstruction(source, mint, destination, payer, amount, USDC_DECIMALS),
    );
    if (details.memo) {
      tx.add(
        new TransactionInstruction({
          programId: MEMO_PROGRAM_ID,
          keys: [],
          data: Buffer.from(details.memo, 'utf8'),
        }),
      );
    }

    const connection = new Connection(options.rpcUrl ?? details.rpcUrl, 'confirmed');
    return sendAndConfirmTransaction(connection, tx, [options.keypair], {
      commitment: 'confirmed',
    });
  };
}
