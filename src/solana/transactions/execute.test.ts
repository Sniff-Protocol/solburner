import { afterEach, describe, expect, it, vi } from 'vitest';
import { PublicKey, Transaction } from '@solana/web3.js';
import type { DiscoveredAccount } from '@/core/types';
import type { BuiltTransaction } from './builder';
import { executePlan, MAX_BATCH_WAIT_MS, MIN_BLOCKS_LEFT_TO_SEND } from './execute';
import type { ExecuteOptions, WalletSigner } from './execute';

const OWNER = PublicKey.unique();

function acct(rent: bigint): DiscoveredAccount {
  const a = PublicKey.unique().toBase58();
  return {
    id: a, address: a, mint: '', program: 'token', kind: 'empty', action: 'close',
    rawAmount: 0n, decimals: 0, uiAmount: 0, rentLamports: rent, isFrozen: false,
  };
}

/**
 * A BuiltTransaction whose serialize() returns "<tag>@<blockhash>", so the mock
 * RPC can tell which transaction was sent and with which blockhash.
 */
function bt(tag: string, rent = 1_000n): BuiltTransaction {
  const t = new Transaction();
  (t as unknown as { serialize: () => Buffer }).serialize = () => Buffer.from(`${tag}@${t.recentBlockhash}`);
  return { transaction: t, accounts: [acct(rent)], feeTransfers: [] };
}

interface MockRpcOptions {
  /** sendRawTransaction throws for this tag. */
  sendFailTag?: string;
  /** Tags that never land (the network dropped every copy). */
  lostTags?: string[];
  /** Tag → number of status reads that report "not found" before the tx shows as landed. */
  landAfterPolls?: Record<string, number>;
  /** Tags whose signature status reports an on-chain error. */
  statusErrTags?: string[];
  /** A transaction lands only once this many distinct transactions have been sent. */
  landOnlyAfterSent?: number;
  /** Blocks the chain advances on every getBlockHeight read (time passing while the executor polls). */
  blocksPerRead?: number;
  /** getBlockHeight always throws (RPC trouble), so the blockhash's expiry cannot be read. */
  blockHeightFails?: boolean;
  /** Tag → milliseconds (on the fake clock, since the mock was made) before the tx shows as landed. */
  landAfterMs?: Record<string, number>;
}

/**
 * Mock RpcClient over a fake chain whose block height the wallet mock can push
 * forward (a slow approval). There is deliberately no `confirmTransaction`: the
 * executor must not depend on a WebSocket subscription.
 */
function makeRpc(options: MockRpcOptions = {}) {
  const {
    sendFailTag, lostTags = [], landAfterPolls = {}, statusErrTags = [], landOnlyAfterSent = 0, blocksPerRead = 0,
    blockHeightFails = false, landAfterMs = {},
  } = options;
  const chain = { height: 1_000 };
  const sends: Record<string, number> = {};
  const sentWith: string[] = []; // every raw payload sent, "<tag>@<blockhash>"
  const polls: Record<string, number> = {};
  const statusCalls: number[] = []; // signatures per getSignatureStatuses call
  const calls: string[] = []; // order of sends and status reads
  const sendTimes: number[] = []; // fake-clock ms of every send
  const statusTimes: number[] = []; // fake-clock ms of every status read
  const started = Date.now();
  let hashes = 0;
  const tagOf = (signature: string) => signature.replace('sig-', '').split('@')[0] as string;
  const conn = {
    getLatestBlockhash: async () => ({ blockhash: `bh${++hashes}`, lastValidBlockHeight: chain.height + 150 }),
    getBlockHeight: async () => {
      if (blockHeightFails) throw new Error('getBlockHeight: 503');
      const h = chain.height;
      chain.height += blocksPerRead;
      return h;
    },
    sendRawTransaction: async (raw: Buffer) => {
      const payload = raw.toString();
      const tag = payload.split('@')[0] as string;
      calls.push(`send:${tag}`);
      sendTimes.push(Date.now() - started);
      sends[tag] = (sends[tag] ?? 0) + 1;
      sentWith.push(payload);
      if (sendFailTag && tag === sendFailTag) throw new Error('send failed');
      return `sig-${payload}`;
    },
    getSignatureStatuses: async (sigs: string[]) => {
      calls.push(`status:${sigs.length}`);
      statusCalls.push(sigs.length);
      statusTimes.push(Date.now() - started);
      return {
        value: sigs.map((s) => {
          const tag = tagOf(s);
          polls[tag] = (polls[tag] ?? 0) + 1;
          if (statusErrTags.includes(tag)) return { slot: 1, confirmations: 1, err: { InstructionError: [2, 'Custom'] }, confirmationStatus: 'confirmed' };
          if (lostTags.includes(tag)) return null;
          if (Object.keys(sends).length < landOnlyAfterSent) return null;
          if (tag in landAfterPolls && polls[tag]! <= landAfterPolls[tag]!) return null;
          if (tag in landAfterMs && Date.now() - started < landAfterMs[tag]!) return null;
          return { slot: 1, confirmations: 1, err: null, confirmationStatus: 'confirmed' };
        }),
      };
    },
  };
  return {
    commitment: 'confirmed' as const,
    perform: <T>(_label: string, fn: (c: typeof conn) => Promise<T>) => fn(conn),
    chain, sends, sentWith, statusCalls, calls, sendTimes, statusTimes,
  };
}

/** A wallet that signs everything; `approvalBlocks(call)` says how many blocks pass while the user approves. */
function makeWallet(chain?: { height: number }, approvalBlocks: (call: number) => number = () => 0) {
  let call = 0;
  const signAllTransactions = vi.fn(async (txs: Transaction[]) => {
    if (chain) chain.height += approvalBlocks(call++);
    return txs;
  });
  return { wallet: { publicKey: OWNER, signAllTransactions }, signAllTransactions };
}

/* eslint-disable @typescript-eslint/no-explicit-any */
const run = (rpc: ReturnType<typeof makeRpc>, wallet: WalletSigner | Record<string, unknown>, built: BuiltTransaction[], options: ExecuteOptions = {}) =>
  executePlan(rpc as any, wallet as any, built, { rebroadcastMs: 1, ...options });

describe('executePlan', () => {
  it('confirms all transactions and sums recovered rent', async () => {
    const rpc = makeRpc();
    const { wallet } = makeWallet();
    const report = await run(rpc, wallet, [bt('a', 1000n), bt('b', 2000n), bt('c', 3000n)]);
    expect(report.confirmedCount).toBe(3);
    expect(report.failedCount).toBe(0);
    expect(report.recoveredLamports).toBe(6000n);
  });

  it('signs in batches of 20 (one wallet approval per batch)', async () => {
    const rpc = makeRpc();
    const { wallet, signAllTransactions } = makeWallet();
    await run(rpc, wallet, Array.from({ length: 45 }, (_, i) => bt(`t${i}`)));
    // 45 txs => three batches (20 + 20 + 5) => three sign calls
    expect(signAllTransactions).toHaveBeenCalledTimes(3);
    expect(signAllTransactions.mock.calls.map(([txs]) => txs.length)).toEqual([20, 20, 5]);
  });

  it('does not abort siblings when one transaction fails', async () => {
    const rpc = makeRpc({ sendFailTag: 'b' }); // the tx tagged "b" fails to send
    const { wallet } = makeWallet();
    const report = await run(rpc, wallet, [bt('a', 1000n), bt('b', 2000n), bt('c', 3000n)]);
    expect(report.confirmedCount).toBe(2);
    expect(report.failedCount).toBe(1);
    // No transaction is marked "skipped" — failures are independent.
    expect(report.transactions.some((t) => t.status === 'skipped')).toBe(false);
    // Only the two successful accounts' rent counts toward recovery.
    expect(report.recoveredLamports).toBe(4000n);
  });

  it('counts the service fee of confirmed transactions only (each one carries its own)', async () => {
    // Regression 2026-11-03 (a mainnet cleanup): the fee used to ride on the plan's
    // last transaction, so a wallet whose earlier transactions never landed paid for
    // all of them. Each transaction now carries its own fee; one that fails takes
    // its fee with it, and the report shows only what was really charged.
    const rpc = makeRpc({ sendFailTag: 'a' });
    const { wallet } = makeWallet();
    const withFee = (tag: string, rent: bigint, fee: bigint): BuiltTransaction => ({
      ...bt(tag, rent),
      feeTransfers: [{ recipient: PublicKey.unique(), lamports: fee, kind: 'platform' }],
    });
    const built = [withFee('a', 100_000n, 870n), withFee('b', 200_000n, 1_740n), withFee('c', 300_000n, 2_610n)];
    const report = await run(rpc, wallet, built);
    expect(report.failedCount).toBe(1);
    expect(report.recoveredLamports).toBe(500_000n);
    expect(report.feeLamports).toBe(4_350n);
  });

  it('sends every transaction of a batch before waiting on any of them', async () => {
    // Regression: each of 8 workers used to send one transaction and wait for it
    // to confirm before sending the next, so the tail of a batch went out late
    // and a slow confirmation could push it past the blockhash's life. Here a
    // transaction can only land once the whole batch has been sent: the old
    // executor never got there and failed all of them at expiry.
    const rpc = makeRpc({ landOnlyAfterSent: 20, blocksPerRead: 10 });
    const { wallet } = makeWallet();
    const report = await run(rpc, wallet, Array.from({ length: 20 }, (_, i) => bt(`t${i}`)));
    expect(report.confirmedCount).toBe(20);
    const firstStatus = rpc.calls.findIndex((c) => c.startsWith('status'));
    expect(rpc.calls.slice(0, firstStatus).filter((c) => c.startsWith('send')).length).toBe(20);
  });

  it('reads the whole batch with one status call per tick', async () => {
    const rpc = makeRpc({ landAfterPolls: Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`t${i}`, 1])) });
    const { wallet } = makeWallet();
    const report = await run(rpc, wallet, Array.from({ length: 20 }, (_, i) => bt(`t${i}`)));
    expect(report.confirmedCount).toBe(20);
    expect(rpc.statusCalls).toEqual([20, 20]);
  });

  it('confirms from the signature status alone (the /rpc proxy refuses WebSocket subscriptions)', async () => {
    // The mock has no confirmTransaction at all; landing is read over plain HTTP.
    const rpc = makeRpc({ landAfterPolls: { a: 1 } });
    const { wallet } = makeWallet();
    const report = await run(rpc, wallet, [bt('a', 1000n)]);
    expect(report.confirmedCount).toBe(1);
    expect(report.recoveredLamports).toBe(1000n);
  });

  it('re-sends the same signed bytes while a transaction is pending', async () => {
    // Solana has no mempool: a dropped tx is gone unless the client re-sends it.
    const rpc = makeRpc({ landAfterPolls: { a: 3 } });
    const { wallet } = makeWallet();
    const report = await run(rpc, wallet, [bt('a')]);
    expect(report.confirmedCount).toBe(1);
    expect(rpc.sends['a']).toBeGreaterThan(1);
    expect(new Set(rpc.sentWith).size).toBe(1); // the same bytes every time
  });

  it('reports failure when the chain records an on-chain error', async () => {
    const rpc = makeRpc({ statusErrTags: ['a'] });
    const { wallet } = makeWallet();
    const report = await run(rpc, wallet, [bt('a')]);
    expect(report.confirmedCount).toBe(0);
    expect(report.failedCount).toBe(1);
  });

  it('fails a transaction that never lands once its blockhash has expired, and stops re-sending it', async () => {
    const rpc = makeRpc({ lostTags: ['b'], blocksPerRead: 20 });
    const { wallet } = makeWallet();
    const report = await run(rpc, wallet, [bt('a', 1000n), bt('b', 2000n), bt('c', 3000n)]);
    expect(report.confirmedCount).toBe(2);
    expect(report.failedCount).toBe(1);
    const failed = report.transactions.find((t) => t.status === 'failed');
    expect(failed?.signature).toBeNull();
    expect(failed?.error?.code).toBe('blockhash-expired');
    // 150 blocks at 20 a read: re-sent while valid, then no more once expired.
    expect(rpc.sends['b']).toBeLessThanOrEqual(9);
  });

  it('still confirms a transaction that landed in the last valid block', async () => {
    // The first read after sending already shows the blockhash expired; the tx
    // shows as landed one poll later. It must count as confirmed, not re-sent.
    const rpc = makeRpc({ landAfterPolls: { a: 1 }, blocksPerRead: 200 });
    const { wallet } = makeWallet();
    const report = await run(rpc, wallet, [bt('a')]);
    expect(report.confirmedCount).toBe(1);
    expect(rpc.sends['a']).toBe(1);
  });

  it('does not send a batch whose approval outlived the blockhash; asks again with a fresh blockhash and half the batch', async () => {
    // The approval of the first request takes 120 of the blockhash's 150 blocks
    // (the wallet simulating 20 transactions, then the user). Before this fix the
    // batch was sent anyway, dropped by the network, and left no trace on chain.
    const rpc = makeRpc();
    const { wallet, signAllTransactions } = makeWallet(rpc.chain, (call) => (call === 0 ? 120 : 5));
    const onReapprove = vi.fn();
    const report = await run(rpc, wallet, Array.from({ length: 20 }, (_, i) => bt(`t${i}`)), { onReapprove });
    expect(rpc.sentWith.some((p) => p.endsWith('@bh1'))).toBe(false); // the stale batch was never sent
    expect(onReapprove).toHaveBeenCalledTimes(1);
    expect(onReapprove).toHaveBeenCalledWith({ blocksLeft: 150 - 120, transactions: 10 });
    expect(signAllTransactions.mock.calls.map(([txs]) => txs.length)).toEqual([20, 10, 10]);
    expect(report.confirmedCount).toBe(20);
  });

  it('gives up on a batch after repeated too-slow approvals: nothing sent, nothing charged', async () => {
    const rpc = makeRpc();
    const { wallet, signAllTransactions } = makeWallet(rpc.chain, () => 150 - MIN_BLOCKS_LEFT_TO_SEND + 1);
    const withFee = (tag: string): BuiltTransaction => ({
      ...bt(tag, 100_000n),
      feeTransfers: [{ recipient: PublicKey.unique(), lamports: 870n, kind: 'platform' }],
    });
    const report = await run(rpc, wallet, [withFee('a')]);
    expect(signAllTransactions).toHaveBeenCalledTimes(3); // the first approval + two more
    expect(rpc.sentWith).toEqual([]);
    expect(report.failedCount).toBe(1);
    expect(report.feeLamports).toBe(0n);
    expect(report.transactions[0]?.error?.code).toBe('blockhash-expired');
    expect(report.transactions[0]?.error?.message).toMatch(/not sent and nothing was charged/);
  });

  it('per-transaction signing stops asking near the blockhash edge and re-batches the rest', async () => {
    // A wallet without signAllTransactions: one approval per transaction, 30 blocks each.
    const rpc = makeRpc();
    const signTransaction = vi.fn(async (tx: Transaction) => {
      rpc.chain.height += 30;
      tx.signatures = [{ publicKey: OWNER, signature: Buffer.alloc(64, 1) }];
      return tx;
    });
    const report = await run(rpc, { publicKey: OWNER, signTransaction }, Array.from({ length: 5 }, (_, i) => bt(`t${i}`)));
    expect(signTransaction).toHaveBeenCalledTimes(5); // no approval wasted
    expect(report.confirmedCount).toBe(5);
    // Three fit in the first blockhash's life (60 blocks left after the third), the other two get a new one.
    expect(rpc.sentWith.filter((p) => p.endsWith('@bh1')).length).toBe(3);
    expect(rpc.sentWith.filter((p) => p.endsWith('@bh2')).length).toBe(2);
  });

  it('falls back to per-transaction signing when signAllTransactions returns unsigned transactions', async () => {
    // Regression test for the desktop-extension failure mode: the wallet
    // resolves signAllTransactions but leaves the required signature slot null
    // (extension conflicts, hardware/seedless accounts). The executor must
    // detect this and retry via signTransaction instead of failing later at
    // serialize() with "Missing signature for public key …".
    const rpc = makeRpc();
    const signAllTransactions = vi.fn(async (txs: Transaction[]) =>
      txs.map((tx) => {
        tx.signatures = [{ publicKey: OWNER, signature: null }];
        return tx;
      }),
    );
    const signTransaction = vi.fn(async (tx: Transaction) => {
      tx.signatures = [{ publicKey: OWNER, signature: Buffer.alloc(64, 1) }];
      return tx;
    });
    const wallet = { publicKey: OWNER, signAllTransactions, signTransaction };
    const report = await run(rpc, wallet, [bt('a', 1000n), bt('b', 2000n)]);
    expect(signTransaction).toHaveBeenCalledTimes(2);
    expect(report.confirmedCount).toBe(2);
    expect(report.failedCount).toBe(0);
  });

  it('throws a descriptive error when the wallet cannot produce a signature at all', async () => {
    const rpc = makeRpc();
    const unsign = (tx: Transaction) => {
      tx.signatures = [{ publicKey: OWNER, signature: null }];
      return tx;
    };
    const wallet = {
      publicKey: OWNER,
      signAllTransactions: async (txs: Transaction[]) => txs.map(unsign),
      signTransaction: async (tx: Transaction) => unsign(tx),
    };
    await expect(run(rpc, wallet, [bt('a', 1000n)])).rejects.toThrow(/without signing/);
  });

  it('returns an empty report for an empty plan', async () => {
    const rpc = makeRpc();
    const { wallet } = makeWallet();
    const report = await run(rpc, wallet, []);
    expect(report).toEqual({ transactions: [], confirmedCount: 0, failedCount: 0, recoveredLamports: 0n, feeLamports: 0n });
  });
});

describe('executePlan: wall-clock cap while the blockhash expiry cannot be read', () => {
  afterEach(() => vi.useRealTimers());

  /** Whether `promise` has settled yet (fake timers: the test decides when time passes). */
  const watch = (promise: Promise<unknown>) => {
    const state = { done: false };
    const finish = () => {
      state.done = true;
    };
    promise.then(finish, finish);
    return state;
  };

  it('stops re-sending at the cap, reads once more, counts what landed and reports the rest as unconfirmed', async () => {
    // getBlockHeight keeps failing, so the blockhash's expiry is invisible and, without
    // the cap, 'a' would be re-sent every 2 s for as long as the page stays open.
    // 'a' never lands, 'b' lands at once, 'c' shows up on chain only at the cap itself,
    // so only the final read can see it.
    vi.useFakeTimers();
    const rpc = makeRpc({ blockHeightFails: true, lostTags: ['a'], landAfterMs: { c: MAX_BATCH_WAIT_MS } });
    const { wallet, signAllTransactions } = makeWallet();
    const withFee = (tag: string, rent: bigint, fee: bigint): BuiltTransaction => ({
      ...bt(tag, rent),
      feeTransfers: [{ recipient: PublicKey.unique(), lamports: fee, kind: 'platform' }],
    });
    const result = run(rpc, wallet, [withFee('a', 1_000n, 9n), withFee('b', 2_000n, 17n), withFee('c', 3_000n, 26n)], {
      rebroadcastMs: 2_000,
    });
    const state = watch(result);

    await vi.advanceTimersByTimeAsync(MAX_BATCH_WAIT_MS);
    expect(state.done).toBe(true); // the loop ended at the cap instead of running on
    const report = await result;

    // What landed is counted, including the one only the last read could see.
    expect(report.confirmedCount).toBe(2);
    expect(report.failedCount).toBe(1);
    expect(report.recoveredLamports).toBe(5_000n);
    expect(report.feeLamports).toBe(43n); // 'a' did not land, so its fee was not charged

    const a = report.transactions.find((t) => t.index === 0);
    expect(a?.status).toBe('failed');
    expect(a?.signature).toBeNull();
    expect(a?.error?.code).toBe('unconfirmed');
    expect(a?.error?.message).toMatch(/could not confirm/i);
    expect(a?.error?.message).toMatch(/check your wallet/i);

    // The last status read is the one at the cap, and nothing was sent at or after it.
    expect(rpc.statusTimes[rpc.statusTimes.length - 1]).toBe(MAX_BATCH_WAIT_MS);
    expect(Math.max(...rpc.sendTimes)).toBeLessThan(MAX_BATCH_WAIT_MS);
    expect(rpc.sends['a']).toBeGreaterThan(1); // it was re-sent while the cap had not been reached
    expect(rpc.sends['a']).toBeLessThanOrEqual(MAX_BATCH_WAIT_MS / 2_000);
    // Never signed again.
    expect(signAllTransactions).toHaveBeenCalledTimes(1);

    // And nothing happens afterwards.
    const sentBefore = rpc.sentWith.length;
    const readsBefore = rpc.statusCalls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(rpc.sentWith.length).toBe(sentBefore);
    expect(rpc.statusCalls.length).toBe(readsBefore);
  });

  it('does not wait for the cap when everything lands', async () => {
    vi.useFakeTimers();
    const rpc = makeRpc({ blockHeightFails: true, landAfterPolls: { a: 3, b: 1 } });
    const { wallet } = makeWallet();
    const result = run(rpc, wallet, [bt('a', 1_000n), bt('b', 2_000n)], { rebroadcastMs: 2_000 });
    const state = watch(result);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(state.done).toBe(true);
    const report = await result;
    expect(report.confirmedCount).toBe(2);
    expect(report.failedCount).toBe(0);
    expect(rpc.statusTimes[rpc.statusTimes.length - 1]).toBeLessThan(MAX_BATCH_WAIT_MS);
  });

  it('counts the cap from each batch\'s first send, not from the start of the plan', async () => {
    // Two batches (20 + 1). The first takes 100 s to land: the cap must not already be
    // used up when the second batch is sent.
    vi.useFakeTimers();
    const first = Array.from({ length: 20 }, (_, i) => `t${i}`);
    const rpc = makeRpc({ blockHeightFails: true, landAfterMs: { ...Object.fromEntries(first.map((t) => [t, 100_000])), last: 150_000 } });
    const { wallet } = makeWallet();
    const result = run(rpc, wallet, [...first.map((t) => bt(t)), bt('last')], { rebroadcastMs: 2_000 });
    const state = watch(result);

    await vi.advanceTimersByTimeAsync(150_000);
    expect(state.done).toBe(true);
    const report = await result;
    expect(report.confirmedCount).toBe(21);
  });
});
