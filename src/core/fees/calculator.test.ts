import { describe, expect, it } from 'vitest';
import type { FeeConfig } from '@/config/types';
import { LAMPORTS_PER_SOL } from '@/utils/lamports';
import { allocateProportionally, applyRate, computeFee } from './calculator';

const recipient = '11111111111111111111111111111111';

function makeConfig(overrides: Partial<FeeConfig> = {}): FeeConfig {
  return {
    rate: 0.0087,
    minLamports: 0n,
    maxLamports: 0n,
    recipient,
    benchmarkRate: 0.02,
    referral: { share: 0, recipient: null },
    ...overrides,
  };
}

describe('applyRate', () => {
  it('returns 0 for non-positive inputs', () => {
    expect(applyRate(0n, 0.5)).toBe(0n);
    expect(applyRate(1000n, 0)).toBe(0n);
  });

  it('rounds half-up', () => {
    // 3 * 0.5 = 1.5 -> 2
    expect(applyRate(3n, 0.5)).toBe(2n);
  });

  it('computes percentage of one SOL', () => {
    // 0.87% of 1 SOL = 0.0087 SOL = 8_700_000 lamports
    expect(applyRate(LAMPORTS_PER_SOL, 0.0087)).toBe(8_700_000n);
  });
});

describe('computeFee', () => {
  it('splits gross into fee + net', () => {
    const result = computeFee({ grossLamports: LAMPORTS_PER_SOL, config: makeConfig() });
    expect(result.feeLamports).toBe(8_700_000n);
    expect(result.netLamports).toBe(LAMPORTS_PER_SOL - 8_700_000n);
    expect(result.grossLamports).toBe(LAMPORTS_PER_SOL);
  });

  it('charges nothing when no recipient is configured', () => {
    const result = computeFee({
      grossLamports: LAMPORTS_PER_SOL,
      config: makeConfig({ recipient: null }),
    });
    expect(result.feeLamports).toBe(0n);
    expect(result.netLamports).toBe(LAMPORTS_PER_SOL);
  });

  it('respects the minimum fee floor', () => {
    const result = computeFee({
      grossLamports: 1_000_000n,
      config: makeConfig({ minLamports: 50_000n }),
    });
    expect(result.feeLamports).toBe(50_000n);
  });

  it('respects the maximum fee ceiling', () => {
    const result = computeFee({
      grossLamports: 10n * LAMPORTS_PER_SOL,
      config: makeConfig({ maxLamports: 1_000_000n }),
    });
    expect(result.feeLamports).toBe(1_000_000n);
  });

  it('never charges more than the gross amount', () => {
    const result = computeFee({
      grossLamports: 100n,
      config: makeConfig({ rate: 1, minLamports: 10_000n }),
    });
    expect(result.feeLamports).toBeLessThanOrEqual(100n);
  });

  it('computes a referral split of the fee', () => {
    const result = computeFee({
      grossLamports: LAMPORTS_PER_SOL,
      config: makeConfig({ referral: { share: 0.3, recipient } }),
    });
    expect(result.referralLamports).toBe(2_610_000n); // 30% of 8.7M
    expect(result.platformLamports).toBe(result.feeLamports - result.referralLamports);
  });

  it('reports savings vs the benchmark', () => {
    const result = computeFee({ grossLamports: LAMPORTS_PER_SOL, config: makeConfig() });
    expect(result.comparison).not.toBeNull();
    // 2% benchmark = 20M lamports; fee 8.7M; savings 11.3M
    expect(result.comparison?.savingsLamports).toBe(11_300_000n);
  });

  it('omits comparison when disabled', () => {
    const result = computeFee({
      grossLamports: LAMPORTS_PER_SOL,
      config: makeConfig(),
      includeComparison: false,
    });
    expect(result.comparison).toBeNull();
  });
});

describe('allocateProportionally', () => {
  const sum = (xs: bigint[]) => xs.reduce((a, b) => a + b, 0n);

  it('always sums to the total, whatever the rounding', () => {
    for (const total of [1n, 7n, 100n, 5_788_394n]) {
      for (const weights of [[1n, 1n, 1n], [3n, 5n, 11n, 2n], [2_039_280n, 1_488_440n, 7n], Array.from({ length: 90 }, (_, i) => BigInt(1_000 + i))]) {
        expect(sum(allocateProportionally(total, weights))).toBe(total);
      }
    }
  });

  it('gives each part its proportional share, within one lamport', () => {
    const weights = [7_442_200n, 7_442_200n, 2_976_880n];
    const shares = allocateProportionally(155_497n, weights);
    const total = sum(weights);
    shares.forEach((share, i) => {
      const exact = (155_497 * Number(weights[i])) / Number(total);
      expect(Math.abs(Number(share) - exact)).toBeLessThan(1);
    });
  });

  it('never gives a part more than its weight when the total does not exceed the sum', () => {
    const weights = [5n, 1n, 9n, 3n];
    for (let total = 0n; total <= 18n; total++) {
      allocateProportionally(total, weights).forEach((share, i) => expect(share).toBeLessThanOrEqual(weights[i]!));
    }
  });

  it('returns zeros for nothing to split, and ignores non-positive weights', () => {
    expect(allocateProportionally(0n, [1n, 2n])).toEqual([0n, 0n]);
    expect(allocateProportionally(10n, [0n, 0n])).toEqual([0n, 0n]);
    expect(allocateProportionally(10n, [])).toEqual([]);
    expect(allocateProportionally(10n, [0n, 5n, -3n])).toEqual([0n, 10n, 0n]);
  });
});
