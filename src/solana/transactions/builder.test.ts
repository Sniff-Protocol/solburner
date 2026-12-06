import { describe, expect, it } from 'vitest';
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram } from '@solana/web3.js';
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import type { FeeConfig } from '@/config/types';
import type { DiscoveredAccount } from '@/core/types';
import { LIGHTHOUSE_RESERVE_BYTES, MAX_TRANSACTION_BYTES, buildCleanupPlan } from '@/core/plan/plan';
import { buildCleanupTransactions } from './builder';

// On-curve owner (a real wallet key) — required for ATA derivation in the pump path.
const OWNER = Keypair.generate().publicKey;
const FEE_RECIPIENT = PublicKey.unique().toBase58();

const feeConfig: FeeConfig = {
  rate: 0.01,
  minLamports: 0n,
  maxLamports: 0n,
  recipient: FEE_RECIPIENT,
  benchmarkRate: 0.02,
  referral: { share: 0, recipient: null },
};

function account(overrides: Partial<DiscoveredAccount>): DiscoveredAccount {
  const addr = PublicKey.unique().toBase58();
  return {
    id: addr,
    address: addr,
    mint: PublicKey.unique().toBase58(),
    program: 'token',
    kind: 'empty',
    action: 'close',
    rawAmount: 0n,
    decimals: 0,
    uiAmount: 0,
    rentLamports: 2_039_280n,
    isFrozen: false,
    ...overrides,
  };
}

function plan(accounts: DiscoveredAccount[]) {
  return buildCleanupPlan({ accounts, feeConfig });
}

function programIds(instructions: { programId: PublicKey }[]): string[] {
  return instructions.map((ix) => ix.programId.toBase58());
}

/** The service fee one built transaction charges. */
const feeOf = (b: { feeTransfers: { lamports: bigint }[] }): bigint => b.feeTransfers.reduce((sum, t) => sum + t.lamports, 0n);
/** The rent one built transaction returns to the owner. */
const rentOf = (b: { accounts: DiscoveredAccount[] }): bigint => b.accounts.reduce((sum, a) => sum + a.rentLamports, 0n);

describe('buildCleanupTransactions', () => {
  it('returns nothing for an empty plan', () => {
    expect(buildCleanupTransactions({ owner: OWNER, plan: plan([]), feeRecipient: FEE_RECIPIENT, referralRecipient: null })).toEqual([]);
  });

  it('prepends compute-budget instructions and closes each account', () => {
    const acc = account({});
    const [tx] = buildCleanupTransactions({ owner: OWNER, plan: plan([acc]), feeRecipient: FEE_RECIPIENT, referralRecipient: null });
    const ids = programIds(tx!.transaction.instructions);
    // setComputeUnitLimit, setComputeUnitPrice, close, fee transfer
    expect(ids[0]).toBe(ComputeBudgetProgram.programId.toBase58());
    expect(ids[1]).toBe(ComputeBudgetProgram.programId.toBase58());
    expect(ids).toContain(TOKEN_PROGRAM_ID.toBase58());
    expect(ids).toContain(SystemProgram.programId.toBase58()); // the fee transfer
  });

  it('burns before closing for burn-and-close accounts', () => {
    const acc = account({ kind: 'token', action: 'burn-and-close', rawAmount: 1000n, decimals: 6 });
    const [tx] = buildCleanupTransactions({ owner: OWNER, plan: plan([acc]), feeRecipient: FEE_RECIPIENT, referralRecipient: null });
    const tokenIxs = tx!.transaction.instructions.filter((ix) => ix.programId.equals(TOKEN_PROGRAM_ID));
    // two token-program ixs: burn then close, in that order
    expect(tokenIxs).toHaveLength(2);
  });

  it('inserts a harvest before close for Token-2022 accounts with withheld fees', () => {
    const acc = account({ program: 'token-2022', kind: 'token', action: 'burn-and-close', rawAmount: 1000n, decimals: 6, withheldAmount: 500n });
    const [tx] = buildCleanupTransactions({ owner: OWNER, plan: plan([acc]), feeRecipient: FEE_RECIPIENT, referralRecipient: null });
    const t22 = tx!.transaction.instructions.filter((ix) => ix.programId.equals(TOKEN_2022_PROGRAM_ID));
    // burn + harvest + close = 3 Token-2022 instructions
    expect(t22).toHaveLength(3);
  });

  it('does NOT harvest when there are no withheld fees', () => {
    const acc = account({ program: 'token-2022', kind: 'token', action: 'burn-and-close', rawAmount: 1000n, decimals: 6, withheldAmount: 0n });
    const [tx] = buildCleanupTransactions({ owner: OWNER, plan: plan([acc]), feeRecipient: FEE_RECIPIENT, referralRecipient: null });
    const t22 = tx!.transaction.instructions.filter((ix) => ix.programId.equals(TOKEN_2022_PROGRAM_ID));
    expect(t22).toHaveLength(2); // burn + close only
  });

  it('charges every transaction the fee for its OWN accounts, and the shares add up to the plan fee', () => {
    // Enough accounts to force multiple transactions (byte-budgeted packing), with
    // uneven rents so a per-transaction share is not just "plan fee / n".
    const accounts = Array.from({ length: 30 }, (_, i) => account({ rentLamports: 2_039_280n + BigInt(i * 1_000) }));
    const p = plan(accounts);
    const built = buildCleanupTransactions({ owner: OWNER, plan: p, feeRecipient: FEE_RECIPIENT, referralRecipient: null });
    expect(built.length).toBeGreaterThan(1);
    for (const b of built) {
      const transfers = b.transaction.instructions.filter((ix) => ix.programId.equals(SystemProgram.programId));
      expect(transfers).toHaveLength(1);
      expect(b.feeTransfers).toHaveLength(1);
      // Never more than the rent this transaction itself returns...
      expect(feeOf(b)).toBeLessThanOrEqual(rentOf(b));
      // ...and 1% of it (feeConfig.rate), give or take the lamports exact allocation moves.
      const drift = feeOf(b) - rentOf(b) / 100n;
      expect(drift >= -2n && drift <= 2n).toBe(true);
    }
    expect(built.reduce((sum, b) => sum + feeOf(b), 0n)).toBe(p.fee.feeLamports);
  });

  it('regression 2026-11-03: the last transaction of a big burn pays only for its own accounts', () => {
    // Modelled on a mainnet cleanup of 2026-11-03: about 447
    // burn-and-close accounts of 1,488,440 lamports at 0.87%. Burns pack 5 to a
    // transaction, so 90 transactions, the last holding 2 accounts. The old builder
    // put the WHOLE plan's fee on that last transaction: on chain it paid 5,789,278
    // lamports while reclaiming 2,976,880, and because the first 80 transactions never
    // landed the wallet paid 8.3% of what it got back instead of 0.87%.
    const accounts = Array.from({ length: 447 }, () =>
      account({ kind: 'token', action: 'burn-and-close', rawAmount: 1000n, decimals: 6, rentLamports: 1_488_440n }),
    );
    const p = buildCleanupPlan({ accounts, feeConfig: { ...feeConfig, rate: 0.0087 } });
    const built = buildCleanupTransactions({ owner: OWNER, plan: p, feeRecipient: FEE_RECIPIENT, referralRecipient: null });
    expect(built).toHaveLength(90);

    const last = built[built.length - 1]!;
    expect(last.accounts).toHaveLength(2);
    expect(rentOf(last)).toBe(2_976_880n);
    // 0.87% of 2,976,880 is 25,898.9 lamports — not the plan's 5.79M.
    expect(feeOf(last)).toBeGreaterThanOrEqual(25_897n);
    expect(feeOf(last)).toBeLessThanOrEqual(25_900n);

    // Only the last batch's 10 transactions land, as on chain: the wallet pays
    // 0.87% of what actually landed.
    const landed = built.slice(-10);
    const paid = landed.reduce((sum, b) => sum + feeOf(b), 0n);
    const reclaimed = landed.reduce((sum, b) => sum + rentOf(b), 0n);
    expect(reclaimed).toBe(69_956_680n);
    expect(Number(paid) / Number(reclaimed)).toBeCloseTo(0.0087, 4);

    // And when everything lands the total is exactly the previewed fee.
    expect(built.reduce((sum, b) => sum + feeOf(b), 0n)).toBe(p.fee.feeLamports);
  });

  it('splits each transaction fee between platform and referrer, summing to the plan split', () => {
    const referral = PublicKey.unique().toBase58();
    const accounts = Array.from({ length: 30 }, (_, i) => account({ rentLamports: 2_039_280n + BigInt(i * 777) }));
    const p = buildCleanupPlan({ accounts, feeConfig: { ...feeConfig, referral: { share: 0.3, recipient: referral } } });
    const built = buildCleanupTransactions({ owner: OWNER, plan: p, feeRecipient: FEE_RECIPIENT, referralRecipient: referral });
    expect(built.length).toBeGreaterThan(1);
    const total = (kind: 'platform' | 'referral') =>
      built.flatMap((b) => b.feeTransfers).filter((t) => t.kind === kind).reduce((sum, t) => sum + t.lamports, 0n);
    expect(total('platform')).toBe(p.fee.platformLamports);
    expect(total('referral')).toBe(p.fee.referralLamports);
    for (const b of built) {
      expect(b.feeTransfers).toHaveLength(2);
      expect(feeOf(b)).toBeLessThanOrEqual(rentOf(b));
    }
  });

  it('keeps a transaction self-funding even when the fee is the whole rent', () => {
    // The worst case for "a transaction pays out of its own closes": a fee equal to
    // the gross. Each transaction's share is then exactly the rent it returns, never more.
    const accounts = Array.from({ length: 30 }, (_, i) => account({ rentLamports: 2_039_280n + BigInt(i * 13) }));
    const p = buildCleanupPlan({ accounts, feeConfig: { ...feeConfig, rate: 1 } });
    expect(p.fee.feeLamports).toBe(p.fee.grossLamports);
    const built = buildCleanupTransactions({ owner: OWNER, plan: p, feeRecipient: FEE_RECIPIENT, referralRecipient: null });
    expect(built.length).toBeGreaterThan(1);
    for (const b of built) expect(feeOf(b)).toBe(rentOf(b));
  });

  it('adds no fee transfer when no recipient is configured', () => {
    const noFee = buildCleanupPlan({ accounts: [account({})], feeConfig: { ...feeConfig, recipient: null } });
    const [tx] = buildCleanupTransactions({ owner: OWNER, plan: noFee, feeRecipient: null, referralRecipient: null });
    const transfers = tx!.transaction.instructions.filter((ix) => ix.programId.equals(SystemProgram.programId));
    expect(transfers).toHaveLength(0);
  });

  it('leaves Lighthouse-guard headroom under the 1232-byte limit', () => {
    // Regression: packing used to budget by instruction COUNT, which silently
    // overflowed the 1232-byte size limit once a group held enough burns (each
    // adds a 32-byte mint key) or a heavy pump-reward claim. Packing now budgets
    // by estimated bytes AND reserves LIGHTHOUSE_RESERVE_BYTES of headroom so the
    // wallet can append its guard (Lighthouse) instructions — otherwise Phantom
    // can't verify the tx and shows a scam-like "not guaranteed" warning. This
    // proves the real serialized output (with both fee transfers attached) stays
    // within 1232 - LIGHTHOUSE_RESERVE_BYTES across the worst-case action mixes.
    const MAX_WITH_GUARD_ROOM = MAX_TRANSACTION_BYTES - LIGHTHOUSE_RESERVE_BYTES;
    const pumpAmm = account({
      kind: 'reward',
      action: 'claim-pump-rewards',
      pump: { program: 'amm', uva: PublicKey.unique().toBase58(), rentLamports: 2_000_000n, cashbackLamports: 5_000n },
    });
    const scenarios: DiscoveredAccount[][] = [
      Array.from({ length: 60 }, () => account({})), // simple closes, distinct mints
      Array.from({ length: 60 }, () => account({ kind: 'token', action: 'burn-and-close', rawAmount: 1000n })),
      Array.from({ length: 60 }, () =>
        account({ program: 'token-2022', kind: 'token', action: 'burn-and-close', rawAmount: 1000n, withheldAmount: 500n }),
      ),
      [pumpAmm, ...Array.from({ length: 40 }, () => account({ kind: 'token', action: 'burn-and-close', rawAmount: 1000n }))],
    ];

    const referralRecipient = PublicKey.unique().toBase58();
    for (const accounts of scenarios) {
      // Referral share > 0 forces BOTH platform + referral transfers onto every
      // tx — the heaviest possible trailing instruction set.
      const withReferral = buildCleanupPlan({
        accounts,
        feeConfig: { ...feeConfig, referral: { share: 0.3, recipient: referralRecipient } },
      });
      const built = buildCleanupTransactions({
        owner: OWNER,
        plan: withReferral,
        feeRecipient: FEE_RECIPIENT,
        referralRecipient,
      });
      expect(built.length).toBeGreaterThan(0);
      for (const b of built) {
        b.transaction.recentBlockhash = PublicKey.unique().toBase58();
        const size = b.transaction.serialize({ verifySignatures: false, requireAllSignatures: false }).length;
        expect(size).toBeLessThanOrEqual(MAX_WITH_GUARD_ROOM);
      }
    }
  });

  it('splits platform + referral into two transfers when referral is configured', () => {
    const referral = PublicKey.unique().toBase58();
    const refPlan = buildCleanupPlan({
      accounts: [account({})],
      feeConfig: { ...feeConfig, referral: { share: 0.3, recipient: referral } },
    });
    const [tx] = buildCleanupTransactions({ owner: OWNER, plan: refPlan, feeRecipient: FEE_RECIPIENT, referralRecipient: referral });
    const transfers = tx!.transaction.instructions.filter((ix) => ix.programId.equals(SystemProgram.programId));
    expect(transfers).toHaveLength(2);
  });
});
