/**
 * Transaction builder: turns a `CleanupPlan` into a sequence of ready-to-sign
 * legacy transactions.
 *
 * Packing matches `core/plan` exactly. Each account contributes a `close` (and a
 * preceding `burn` when it still holds a balance).
 *
 * The service fee is charged **per transaction**: every transaction carries the
 * share of the plan's fee that its own accounts' rent earns, appended after that
 * transaction's closes have credited the rent back to the owner. So the fee is
 * atomic with the work it pays for — a transaction that never lands charges
 * nothing — and the shares add up to exactly the fee the preview showed.
 *
 * Until 2026-11-29 the whole plan's fee rode on the LAST transaction. When
 * earlier transactions did not land the user still paid for all of them: on
 * 2026-11-03 a wallet paid 0.005789 SOL (the fee of a ~0.665 SOL plan) on a
 * cleanup of which only 0.069955 SOL landed, and its last transaction paid more
 * in fee than it reclaimed.
 */

import {
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
  Transaction,
} from '@solana/web3.js';
import {
  createBurnInstruction,
  createCloseAccountInstruction,
  createHarvestWithheldTokensToMintInstruction,
} from '@solana/spl-token';
import type { CleanupPlan, DiscoveredAccount } from '@/core/types';
import { allocateProportionally } from '@/core/fees/calculator';
import { estimateGroupComputeUnits, packIntoTransactions } from '@/core/plan/plan';
import { sumRent } from '@/core/rent/rent';
import { DEFAULT_PRIORITY_FEE_MICROLAMPORTS, tokenProgramId } from '../constants';
import { buildPumpRewardInstructions } from '../pump/rewards';

export interface FeeTransferTarget {
  recipient: PublicKey;
  lamports: bigint;
  kind: 'platform' | 'referral';
}

export interface BuiltTransaction {
  transaction: Transaction;
  /** Accounts whose recovery actions are included in this transaction. */
  accounts: DiscoveredAccount[];
  /** Fee transfers attached to this transaction: the fee for THESE accounts only. */
  feeTransfers: FeeTransferTarget[];
}

export interface BuildTransactionsInput {
  owner: PublicKey;
  plan: CleanupPlan;
  /** Fee recipient wallets (from config). */
  feeRecipient: string | null;
  referralRecipient: string | null;
  priorityFeeMicroLamports?: number;
}

/** Build the recovery instructions for one asset onto a transaction. */
function appendAccountInstructions(tx: Transaction, owner: PublicKey, account: DiscoveredAccount): void {
  // Pump.fun rewards: claim cashback (AMM) and/or close the volume accumulator.
  if (account.action === 'claim-pump-rewards' && account.pump) {
    for (const ix of buildPumpRewardInstructions(owner, account.pump)) tx.add(ix);
    return;
  }

  const programId = tokenProgramId(account.program);
  const accountPk = new PublicKey(account.address);

  if (account.action === 'burn-and-close' && account.rawAmount > 0n) {
    const mintPk = new PublicKey(account.mint);
    tx.add(createBurnInstruction(accountPk, mintPk, owner, account.rawAmount, [], programId));
  }

  // Token-2022 transfer-fee accounts can't be closed while they hold withheld
  // tokens. Harvest them to the mint first (permissionless) so the close succeeds.
  if (account.program === 'token-2022' && (account.withheldAmount ?? 0n) > 0n) {
    const mintPk = new PublicKey(account.mint);
    tx.add(createHarvestWithheldTokensToMintInstruction(mintPk, [accountPk], programId));
  }

  // Close returns the account's rent lamports to the owner.
  tx.add(createCloseAccountInstruction(accountPk, owner, owner, [], programId));
}

/**
 * Resolve the plan's fee into transfer targets PER TRANSACTION. Each group gets
 * the share of the fee its own rent earns (`allocateProportionally`), then that
 * share is split between the platform and the referrer the same exact way. Over
 * all groups the transfers sum to `plan.fee.platformLamports` and
 * `plan.fee.referralLamports`; within a group they never exceed its rent.
 */
function resolveFeeTransfers(input: BuildTransactionsInput, groups: readonly DiscoveredAccount[][]): FeeTransferTarget[][] {
  const { plan, feeRecipient, referralRecipient } = input;
  const { platformLamports, referralLamports } = plan.fee;

  const feePerGroup = allocateProportionally(platformLamports + referralLamports, groups.map((group) => sumRent(group)));
  const referralPerGroup = allocateProportionally(referralLamports, feePerGroup);

  return groups.map((_, index) => {
    const referral = referralPerGroup[index] ?? 0n;
    const platform = (feePerGroup[index] ?? 0n) - referral;
    const transfers: FeeTransferTarget[] = [];
    if (feeRecipient && platform > 0n) {
      transfers.push({ recipient: new PublicKey(feeRecipient), lamports: platform, kind: 'platform' });
    }
    if (referralRecipient && referral > 0n) {
      transfers.push({ recipient: new PublicKey(referralRecipient), lamports: referral, kind: 'referral' });
    }
    return transfers;
  });
}

/**
 * Build all transactions for a plan. Blockhash + signatures are applied later by
 * the executor/simulator so they always use a fresh blockhash.
 */
export function buildCleanupTransactions(input: BuildTransactionsInput): BuiltTransaction[] {
  const { owner, plan, priorityFeeMicroLamports = DEFAULT_PRIORITY_FEE_MICROLAMPORTS } = input;
  if (plan.accounts.length === 0) return [];

  const groups = packIntoTransactions(plan.accounts);
  const feeTransfers = resolveFeeTransfers(input, groups);
  const built: BuiltTransaction[] = [];

  groups.forEach((group, index) => {
    const tx = new Transaction();
    tx.feePayer = owner;

    // Right-size the CU limit to the group so priority fees (which scale with the
    // requested limit) don't overcharge the user. Uses the same estimate the plan
    // reports as the network fee, so displayed cost == charged cost.
    tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: estimateGroupComputeUnits(group) }));
    if (priorityFeeMicroLamports > 0) {
      tx.add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: priorityFeeMicroLamports }));
    }

    for (const account of group) appendAccountInstructions(tx, owner, account);

    // This transaction's own fee, after its closes have credited the rent.
    const attached = feeTransfers[index] ?? [];
    for (const transfer of attached) {
      tx.add(
        SystemProgram.transfer({
          fromPubkey: owner,
          toPubkey: transfer.recipient,
          lamports: transfer.lamports,
        }),
      );
    }

    built.push({ transaction: tx, accounts: group, feeTransfers: attached });
  });

  return built;
}
