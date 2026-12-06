/**
 * Transaction executor. Signs the plan's transactions (one wallet approval per
 * batch when the wallet supports `signAllTransactions`), checks that the batch's
 * blockhash still has enough life left to land, sends every transaction of the
 * batch, then keeps them alive until each lands or the blockhash dies. Every
 * transaction pays its own share of the service fee out of the rent its own
 * closes return (see `builder.ts`), so no transaction depends on another having
 * landed, and one that fails charges nothing.
 */

import type { PublicKey, SignatureStatus, Transaction } from '@solana/web3.js';
import { chunk, delay, mapWithConcurrency } from '@/utils/async';
import { sumLamports } from '@/utils/lamports';
import { createLogger } from '@/utils/logger';
import type { DiscoveredAccount } from '@/core/types';
import { normalizeError } from '../errors';
import type { NormalizedError } from '../errors';
import type { RpcClient } from '../rpc/connection';
import type { BuiltTransaction, FeeTransferTarget } from './builder';

const log = createLogger('execute');

/**
 * Transactions are executed in **batches**, one wallet approval each. A batch's
 * blockhash is fetched right before the approval, and a blockhash lives about
 * 150 blocks (~60 s). The approval itself spends part of that life: the wallet
 * simulates every transaction before it shows the request, then waits for the
 * user. A batch whose approval outlives the blockhash can no longer land, and the
 * send path does not notice (sends skip preflight), so such a batch used to be
 * sent, silently dropped by the network, and leave no trace on chain: a whole
 * batch missing while a later, smaller one landed.
 *
 * So: batches stay small enough to approve well inside the window, a signed batch
 * is sent only while its blockhash has `MIN_BLOCKS_LEFT_TO_SEND` blocks to go, and
 * a batch that came back too late is signed again with a fresh blockhash (and
 * half the transactions) instead of being sent to die.
 */
const BATCH_SIZE = 20;
/** Max sends in flight at once (the first send and every re-send). Confirmation is not gated by this. */
const SEND_CONCURRENCY = 8;
/**
 * A signed batch is sent only if its blockhash has at least this many blocks
 * (~0.4 s each) left, enough to send the whole batch and re-send it through a
 * few dropped attempts. Below it the batch is signed again with a fresh blockhash.
 */
export const MIN_BLOCKS_LEFT_TO_SEND = 45;
/**
 * Per-transaction signing (wallets without a working `signAllTransactions`)
 * takes one approval per transaction. It stops asking once fewer than this many
 * blocks would be left after one more approval; what is signed is sent and the
 * rest goes into the next batch with a fresh blockhash.
 */
const NEXT_APPROVAL_BLOCKS = 25;
/** How many times one batch may be signed again after a too-slow approval before it is given up. */
const MAX_REAPPROVALS = 2;
/** `getSignatureStatuses` accepts at most 256 signatures per call. */
const STATUS_CHUNK = 256;
/** Status polls made after the blockhash expired, for a transaction that landed in its last valid block. */
const POLLS_AFTER_EXPIRY = 2;
/** How often pending transactions are re-sent and their statuses read. */
const DEFAULT_REBROADCAST_MS = 2000;
/**
 * The longest a batch is kept alive, counted from its first send. A blockhash dies
 * after ~60 s, but the executor learns that from `getBlockHeight`, and while that
 * read keeps failing the expiry cannot be seen, so without this cap a pending
 * transaction would be re-sent every tick without end. At the cap the batch is not
 * re-sent again: it gets one last status read and what is still pending is
 * reported as unconfirmed.
 */
export const MAX_BATCH_WAIT_MS = 120_000;

/** Minimal wallet contract — satisfied by `@solana/wallet-adapter-react`. */
export interface WalletSigner {
  publicKey: PublicKey | null;
  signTransaction?: (tx: Transaction) => Promise<Transaction>;
  signAllTransactions?: (txs: Transaction[]) => Promise<Transaction[]>;
}

export type ExecStatus = 'confirmed' | 'failed' | 'skipped';

export interface ExecutedTransaction {
  index: number;
  status: ExecStatus;
  signature: string | null;
  accounts: DiscoveredAccount[];
  feeTransfers: FeeTransferTarget[];
  error: NormalizedError | null;
}

export interface ExecutionReport {
  transactions: ExecutedTransaction[];
  confirmedCount: number;
  failedCount: number;
  /** Reclaimed rent from accounts in confirmed transactions (gross). */
  recoveredLamports: bigint;
  /** Service fee actually transferred in confirmed transactions. */
  feeLamports: bigint;
}

export interface ExecuteOptions {
  onProgress?: (update: { index: number; total: number; status: ExecStatus; signature?: string }) => void;
  /**
   * A signed batch came back after its blockhash was too old to land. Nothing
   * was sent or charged; the wallet is about to be asked again for
   * `transactions` transactions with a fresh blockhash.
   */
  onReapprove?: (info: { blocksLeft: number; transactions: number }) => void;
  /** Re-send + status-poll interval for pending transactions. Default 2000ms; tests shorten it. */
  rebroadcastMs?: number;
}

/**
 * True when every required signature slot is filled. web3.js marks unsigned
 * slots as `null` (all-zero wire signatures are normalized to null by
 * `Transaction.from`), so a wallet that returns a transaction without actually
 * signing it — a known failure mode with conflicting wallet extensions and
 * hardware/seedless accounts — is caught here, instead of surfacing later as
 * serialize()'s cryptic "Missing signature for public key" error.
 */
function isFullySigned(tx: Transaction): boolean {
  return tx.signatures.every((pair) => pair.signature !== null);
}

const SIGN_FAILED_MESSAGE =
  'Your wallet returned the transaction without signing it. This usually means another wallet ' +
  'extension is intercepting requests — disable other wallet/crypto extensions and retry. ' +
  'Hardware (Ledger) and social-login accounts can also fail batch signing.';

/**
 * Sign a batch. With `signAllTransactions` that is one approval for all of it.
 * Per-transaction signing asks once per transaction and stops early when
 * `roomForAnother` says the blockhash would be too old after one more approval;
 * the caller sends the signed prefix and re-batches the rest. Always returns at
 * least one transaction.
 */
async function signAll(
  wallet: WalletSigner,
  transactions: Transaction[],
  roomForAnother: () => Promise<boolean>,
): Promise<Transaction[]> {
  if (wallet.signAllTransactions) {
    const signed = await wallet.signAllTransactions(transactions);
    if (signed.every(isFullySigned)) return signed;
    if (!wallet.signTransaction) throw new Error(SIGN_FAILED_MESSAGE);
    log.warn('signAllTransactions returned unsigned transaction(s) — falling back to per-transaction signing');
  }
  if (!wallet.signTransaction) throw new Error('Wallet cannot sign transactions');

  const signed: Transaction[] = [];
  for (const tx of transactions) {
    if (signed.length > 0 && !(await roomForAnother())) break;
    const s = await wallet.signTransaction(tx);
    if (!isFullySigned(s)) throw new Error(SIGN_FAILED_MESSAGE);
    signed.push(s);
  }
  return signed;
}

/** Blocks the blockhash has left, or null when the height cannot be read (then the caller does not block on it). */
async function blocksLeft(rpc: RpcClient, lastValidBlockHeight: number): Promise<number | null> {
  try {
    const height = await rpc.perform('getBlockHeight', (connection) => connection.getBlockHeight(rpc.commitment));
    return lastValidBlockHeight - height;
  } catch {
    return null;
  }
}

/**
 * Sends skip preflight: the plan was simulated before signing, and a per-send
 * preflight only adds latency to every attempt. `maxRetries: 0` because this
 * executor re-sends by itself. The cost of skipping preflight is that the node
 * accepts a transaction whose blockhash is already too old and drops it without
 * an error, which is why the executor checks the blockhash's age before sending.
 */
function sendRaw(rpc: RpcClient, raw: Buffer): Promise<string> {
  return rpc.perform('sendRawTransaction', (connection) =>
    connection.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }),
  );
}

/** One `getSignatureStatuses` call per 256 signatures; null on an RPC error (the next tick tries again). */
async function readStatuses(rpc: RpcClient, signatures: string[]): Promise<(SignatureStatus | null)[] | null> {
  try {
    const out: (SignatureStatus | null)[] = [];
    for (const part of chunk(signatures, STATUS_CHUNK)) {
      const { value } = await rpc.perform('getSignatureStatuses', (connection) => connection.getSignatureStatuses(part));
      out.push(...value);
    }
    return out;
  } catch {
    return null;
  }
}

function landed(status: SignatureStatus | null | undefined): boolean {
  return Boolean(status && (status.confirmationStatus === 'confirmed' || status.confirmationStatus === 'finalized'));
}

/**
 * A transaction still pending at `MAX_BATCH_WAIT_MS`. It was sent and its blockhash may still be valid, so it
 * may yet land: the message sends the user to their wallet before they retry. Not `retryable`, for that reason.
 */
const UNCONFIRMED: NormalizedError = {
  code: 'unconfirmed',
  message: 'Could not confirm this transaction in time. It may still land, so check your wallet before retrying.',
  retryable: false,
};

/**
 * Send every transaction of a signed batch, then keep the batch alive until each
 * transaction lands, fails on chain, or the blockhash dies. Never throws.
 *
 *  - All sends go out first. Previously each of 8 workers sent one transaction
 *    and waited for it to confirm before sending the next, so in a
 *    40-transaction batch the 9th to 40th were first sent seconds to a minute
 *    into the blockhash's life, and every slow confirmation pushed the tail
 *    closer to expiry.
 *  - Solana has no mempool: a dropped transaction is gone unless the client
 *    re-sends it, so pending ones are re-sent every tick (same signed bytes,
 *    deduplicated by signature on chain).
 *  - Landing is read with one `getSignatureStatuses` per tick for the whole
 *    batch, over plain HTTP. `confirmTransaction` is not used: it waits on a
 *    WebSocket subscription, and the `/rpc` proxy refuses WebSocket upgrades
 *    (`403`, read 2026-12-06), so it could only ever time out; and it polls the
 *    block height once a second per transaction. Expiry is one block-height read
 *    per tick for the whole batch.
 *  - Expiry is only known while `getBlockHeight` answers. So the batch is also
 *    capped in wall-clock time (`MAX_BATCH_WAIT_MS` from its first send): at the
 *    cap the status read of that tick is the last one, nothing is re-sent or
 *    signed again, and what is still pending is reported as unconfirmed.
 */
async function sendBatch(
  rpc: RpcClient,
  batch: BuiltTransaction[],
  signed: Transaction[],
  firstIndex: number,
  total: number,
  lastValidBlockHeight: number,
  onProgress: ExecuteOptions['onProgress'],
  rebroadcastMs: number,
): Promise<ExecutedTransaction[]> {
  const results = new Array<ExecutedTransaction>(batch.length);
  const settle = (i: number, signature: string | null, error: unknown) => {
    const meta = batch[i] as BuiltTransaction;
    const index = firstIndex + i;
    if (error === null) {
      results[i] = { index, status: 'confirmed', signature, accounts: meta.accounts, feeTransfers: meta.feeTransfers, error: null };
      onProgress?.({ index, total, status: 'confirmed', signature: signature ?? undefined });
      log.info('transaction confirmed', { index, signature });
      return;
    }
    const normalized = error === UNCONFIRMED ? UNCONFIRMED : normalizeError(error);
    results[i] = { index, status: 'failed', signature: null, accounts: meta.accounts, feeTransfers: meta.feeTransfers, error: normalized };
    onProgress?.({ index, total, status: 'failed' });
    log.error('transaction failed', { index, code: normalized.code, message: normalized.message, signature });
  };

  // 1. Send all of them now. A hard error on the first send (malformed tx, RPC down after retries) fails that one only.
  const deadline = Date.now() + MAX_BATCH_WAIT_MS;
  const pending = new Map<number, { signature: string; raw: Buffer }>();
  await mapWithConcurrency(signed, SEND_CONCURRENCY, async (tx, i) => {
    try {
      const raw = tx.serialize();
      pending.set(i, { signature: await sendRaw(rpc, raw), raw });
    } catch (error) {
      settle(i, null, error);
    }
  });

  // 2. Keep the batch alive.
  let pollsAfterExpiry = -1; // -1 while the blockhash is still valid
  while (pending.size > 0) {
    // Never wait past the cap: the tick that reaches it ends this pass, and the status read below is the last one.
    await delay(Math.max(0, Math.min(rebroadcastMs, deadline - Date.now())));
    const entries = [...pending.entries()];
    const statuses = await readStatuses(rpc, entries.map(([, p]) => p.signature));
    if (statuses) {
      entries.forEach(([i, p], k) => {
        const status = statuses[k];
        if (status?.err) {
          pending.delete(i);
          settle(i, null, new Error(`Transaction failed: ${JSON.stringify(status.err)}`));
        } else if (landed(status)) {
          pending.delete(i);
          settle(i, p.signature, null);
        }
      });
    }
    if (pending.size === 0) break;

    if (Date.now() >= deadline) {
      // The expiry could not be read (or the batch took this long to land): stop here. Nothing is re-sent or
      // signed again. What is still pending may yet land, so it is reported as unconfirmed, not as expired.
      log.error('batch not confirmed within the cap; giving up on it without re-sending', {
        pending: pending.size,
        capMs: MAX_BATCH_WAIT_MS,
      });
      for (const i of pending.keys()) settle(i, null, UNCONFIRMED);
      pending.clear();
      break;
    }

    if (pollsAfterExpiry < 0) {
      const left = await blocksLeft(rpc, lastValidBlockHeight);
      if (left !== null && left < 0) pollsAfterExpiry = 0;
    }
    if (pollsAfterExpiry >= 0) {
      // Nothing can land any more, but one that landed in the last valid block may still be on its way to
      // "confirmed": poll a little longer, without re-sending.
      if (pollsAfterExpiry++ >= POLLS_AFTER_EXPIRY) {
        for (const i of pending.keys()) settle(i, null, new Error('Transaction expired: block height exceeded before it landed'));
        pending.clear();
      }
      continue;
    }

    await mapWithConcurrency([...pending.values()], SEND_CONCURRENCY, (p) => sendRaw(rpc, p.raw).catch(() => undefined));
  }
  return results;
}

/** A batch given up on before anything was sent: it charged nothing. */
const APPROVAL_TOO_SLOW: NormalizedError = {
  code: 'blockhash-expired',
  message:
    'The wallet approval took longer than the network accepts, so this transaction was not sent and nothing was charged. Please retry.',
  retryable: true,
};

/**
 * Execute a built plan in blockhash-fresh batches. Independent close/burn
 * transactions do not abort each other — one bad account never blocks the rest.
 * Each transaction carries the fee for its own accounts, so the report's
 * `feeLamports` (confirmed transactions only) is exactly what was charged.
 */
export async function executePlan(
  rpc: RpcClient,
  wallet: WalletSigner,
  built: BuiltTransaction[],
  options: ExecuteOptions = {},
): Promise<ExecutionReport> {
  if (!wallet.publicKey) throw new Error('Wallet not connected');
  if (built.length === 0) {
    return { transactions: [], confirmedCount: 0, failedCount: 0, recoveredLamports: 0n, feeLamports: 0n };
  }

  const owner = wallet.publicKey;
  const total = built.length;
  const rebroadcastMs = options.rebroadcastMs ?? DEFAULT_REBROADCAST_MS;
  const results: ExecutedTransaction[] = [];
  let batchSize = BATCH_SIZE;
  let next = 0; // first transaction not yet sent or given up
  let reapprovals = 0; // times the current batch was signed again

  while (next < total) {
    const batch = built.slice(next, next + batchSize);
    // Fresh blockhash per approval — bounds every tx's lifetime to this batch.
    const { blockhash, lastValidBlockHeight } = await rpc.perform('getLatestBlockhash', (connection) =>
      connection.getLatestBlockhash(rpc.commitment),
    );
    for (const b of batch) {
      b.transaction.recentBlockhash = blockhash;
      b.transaction.feePayer = owner;
    }

    const signed = await signAll(
      wallet,
      batch.map((b) => b.transaction),
      async () => {
        const left = await blocksLeft(rpc, lastValidBlockHeight);
        return left === null || left >= MIN_BLOCKS_LEFT_TO_SEND + NEXT_APPROVAL_BLOCKS;
      },
    );
    const sending = batch.slice(0, signed.length);

    const left = await blocksLeft(rpc, lastValidBlockHeight);
    if (left !== null && left < MIN_BLOCKS_LEFT_TO_SEND) {
      if (reapprovals < MAX_REAPPROVALS) {
        reapprovals += 1;
        batchSize = Math.max(1, Math.ceil(sending.length / 2));
        log.warn('approval outlived the blockhash; not sent, asking again with a fresh blockhash', {
          blocksLeft: left,
          signed: sending.length,
          next: batchSize,
        });
        options.onReapprove?.({ blocksLeft: left, transactions: Math.min(batchSize, total - next) });
        continue;
      }
      log.error('approval outlived the blockhash again; batch given up, nothing sent', { blocksLeft: left, count: sending.length });
      sending.forEach((meta, i) => {
        results.push({
          index: next + i,
          status: 'failed',
          signature: null,
          accounts: meta.accounts,
          feeTransfers: meta.feeTransfers,
          error: APPROVAL_TOO_SLOW,
        });
        options.onProgress?.({ index: next + i, total, status: 'failed' });
      });
      next += sending.length;
      reapprovals = 0;
      continue;
    }

    reapprovals = 0;
    results.push(
      ...(await sendBatch(rpc, sending, signed, next, total, lastValidBlockHeight, options.onProgress, rebroadcastMs)),
    );
    next += sending.length;
  }

  results.sort((a, b) => a.index - b.index);
  const confirmed = results.filter((r) => r.status === 'confirmed');
  const recoveredLamports = sumLamports(
    confirmed.flatMap((r) => r.accounts.map((a) => a.rentLamports)),
  );
  const feeLamports = sumLamports(
    confirmed.flatMap((r) => r.feeTransfers.map((t) => t.lamports)),
  );

  return {
    transactions: results,
    confirmedCount: confirmed.length,
    failedCount: results.filter((r) => r.status === 'failed').length,
    recoveredLamports,
    feeLamports,
  };
}
