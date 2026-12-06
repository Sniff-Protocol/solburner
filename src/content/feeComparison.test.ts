import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getBrand } from '@/config/brands';
import { FEE_ROWS, FEES_CHECKED } from './feeComparison';

/**
 * index.html carries a plain-HTML copy of the fee table for crawlers that do not
 * run JavaScript ("Keep it in step with feeComparison.ts"). Two copies of public
 * fee claims drift apart unless something checks them against each other.
 */
const html = readFileSync(resolve(process.cwd(), 'index.html'), 'utf8');

describe('fee comparison', () => {
  it('the plain-HTML table in index.html says what the React table says', () => {
    for (const row of FEE_ROWS) {
      expect(html, `row "${row.name}" name`).toContain(`<td>${row.name}</td>`);
      expect(html, `row "${row.name}" stated`).toContain(`<td>${row.stated}</td>`);
      expect(html, `row "${row.name}" effective`).toContain(`<td>${row.effective}</td>`);
    }
  });

  it('both copies carry the same check date', () => {
    expect(html).toContain(`checked ${FEES_CHECKED}.`);
  });

  it('the SOLBurner brand claim names every competitor it compares itself with, and the check date', () => {
    const { description } = getBrand('degen');
    const competitors = FEE_ROWS.filter((row) => !row.ours && row.effective !== '0%');
    expect(competitors.length).toBeGreaterThan(0);
    for (const row of competitors) {
      // "Solana Tracker (Refund SOL)" is named "Solana Tracker" in prose.
      expect(description).toContain(row.name.replace(/ \(.*\)$/, ''));
    }
    expect(description).toContain(FEES_CHECKED);
    expect(description).not.toMatch(/than anywhere else/i);
  });

  it('the meta description makes the same claim, with its comparison set and the check date', () => {
    const meta = html.match(/<meta name="description" content="([^"]*)"/)?.[1] ?? '';
    const competitors = FEE_ROWS.filter((row) => !row.ours && row.effective !== '0%');
    for (const row of competitors) {
      expect(meta).toContain(row.name.replace(/ \(.*\)$/, ''));
    }
    expect(meta).toContain(FEES_CHECKED);
    expect(meta).not.toMatch(/the lowest of/i);
    // Our own words, not a copy of the hero line (founder, 2026-12-06: unique content unless quoting).
    expect(getBrand('degen').description).toContain('0.87% fee, lower than');
    expect(meta).not.toContain('0.87% fee, lower than');
  });

  it('every brand links the source to the public repository, and so does index.html', () => {
    const url = 'https://github.com/Sniff-Protocol/solburner';
    for (const id of ['professional', 'degen', 'minimal'] as const) {
      const source = getBrand(id).socials.find((s) => s.label === 'Source');
      expect(source?.href, id).toBe(url);
    }
    expect(html).toContain(`<a href="${url}" style="color:#7cf2a4">Read the source</a>`);
    expect(html).not.toContain('DegenPotato');
  });
});
