import { describe, it, expect } from 'vitest';
import { buildPriceBoard } from '../src/pricing.js';
import { GRAMS_PER_BAHT, TIER_META, TierCode } from '../src/constants.js';
import { dec, trimTrailingZeros } from '../src/decimal.js';
import { resolveBuybackLakSettlement, resolveCashLakSettlement, roundDownCashLak } from '../src/rounding.js';
import {
  calculateBuyback,
  computeHumpSoftGoldDeduction,
  lookupExact,
  makePriceTable,
  payableBoiled,
  shopBuybackPriceBoiled,
  shopBuybackPriceKpv,
  softGoldStepsBuyback,
  type BuybackGoldKind,
  type BuybackPriceSource,
  type PriceTableEntry,
} from '../src/buyback.js';
import {
  calculateExchange,
  deriveOldStandardWeight,
  exchangeRemainingBuybackPrice,
  resolveConversionFeeForWeight,
  softGoldFeeForLine,
  softGoldSteps,
  splitWeightIntoExchangeTiers,
  validateExchangeBalance,
} from '../src/exchange.js';
import {
  accumulateLedger,
  calculateWac,
  checkStockOut,
  expectedReturnWeight,
  ledgerClosing,
  skuBalance,
  typeBalance,
} from '../src/stock.js';
import {
  buildCashPosting,
  buildGoldPosting,
  calculateWealth,
  cashOnHand,
  findPostingRule,
  goldOnHand,
  goldTypeAverage,
  netAdvance,
  netCashApAr,
  summariseGoldApAr,
  type GoldPostingRule,
} from '../src/apar.js';

const P1 = 45_859_000;
const board = buildPriceBoard(P1);

/** Jewellery buyback prices keyed by exchange weight — the §5.1 lookup table. */
const TABLE: PriceTableEntry[] = makePriceTable(
  (
    [
      TierCode.JW_BAHT_1,
      TierCode.JW_SALEUNG_2,
      TierCode.JW_SALEUNG_1,
      TierCode.JW_HUN_5,
      TierCode.JW_HUN_3,
      TierCode.JW_HUN_2,
      TierCode.JW_HUN_1,
    ] as const
  ).map((tier) => ({
    tierCode: tier,
    weightG: TIER_META[tier].exchangeWeightG,
    buybackPrice: board.buyback[tier]!,
  })),
);

const SOURCE: BuybackPriceSource = {
  price1BahtFor: (kind: BuybackGoldKind) =>
    kind === 'BAR' ? board.buyback[TierCode.BAR_BAHT_1]! : board.buyback[TierCode.JW_BAHT_1]!,
  lookup: (_kind, weightG) => lookupExact(TABLE, weightG),
};

const JW_1_BAHT = 44_667_000; // ລາຄາຊື້ຄືນ ຮູບປະພັນ 1 ບາດ
const BAR_1_BAHT = 45_220_000; // ລາຄາຊື້ຄືນ ຄຳແທ່ງ 1 ບາດ

/* ================================================================== *
 * §5.1 Buyback
 * ================================================================== */

describe('TOR §5.1 — ລາຄາຊື້ຄືນໜ້າຮ້ານ, ຄຳຮ້ານ KPV', () => {
  it('ຄຳດີ at a whole baht pays Price1Baht per baht', () => {
    expect(shopBuybackPriceKpv('GOOD', 15, SOURCE, TABLE).price.toNumber()).toBe(JW_1_BAHT);
    expect(shopBuybackPriceKpv('GOOD', 45, SOURCE, TABLE).price.toNumber()).toBe(JW_1_BAHT * 3);
  });

  it('ຄຳດີ at a listed part-baht weight uses the table', () => {
    // 3.75 g = 1 ສະຫຼຶງ -> 11,148,000
    expect(shopBuybackPriceKpv('GOOD', '3.75', SOURCE, TABLE).price.toNumber()).toBe(11_148_000);
  });

  it('ຄຳດີ at an unlisted weight cannot be priced', () => {
    // 18.75 g is 1 ບາດ + 1 ສະຫຼຶງ, but the shop's workbook does not decompose:
    // a weight that is neither a tier nor a multiple of 15 yields 0.
    const result = shopBuybackPriceKpv('GOOD', '18.75', SOURCE, TABLE);
    expect(result.price.toNumber()).toBe(0);
  });

  it('ຄຳຫຍຸບ over 1 baht rounds the weight UP to whole baht', () => {
    // 20 g -> CEILING to 30 g -> 2 baht
    expect(shopBuybackPriceKpv('HUMP', 20, SOURCE, TABLE).price.toNumber()).toBe(JW_1_BAHT * 2);
    // exactly 15 g is not "> 15", so it goes to the exact-match table
    expect(shopBuybackPriceKpv('HUMP', 15, SOURCE, TABLE).price.toNumber()).toBe(JW_1_BAHT);
  });

  it('ຄຳແທ່ງ that is not a whole number of baht cannot be priced', () => {
    expect(shopBuybackPriceKpv('BAR', 20, SOURCE, TABLE).price.toNumber()).toBe(0);
    expect(shopBuybackPriceKpv('BAR', 30, SOURCE, TABLE).price.toNumber()).toBe(BAR_1_BAHT * 2);
  });

  it('ຄຳແທ່ງ under 1 baht comes from the table', () => {
    expect(shopBuybackPriceKpv('BAR', '7.5', SOURCE, TABLE).price.toNumber()).toBe(22_296_000);
  });

  it('a missing or zero weight always yields 0, never an error', () => {
    for (const kind of ['GOOD', 'HUMP', 'BAR'] as const) {
      expect(shopBuybackPriceKpv(kind, 0, SOURCE, TABLE).price.toNumber()).toBe(0);
      expect(shopBuybackPriceKpv(kind, -5, SOURCE, TABLE).price.toNumber()).toBe(0);
    }
  });
});

describe('TOR §5.1 — ລາຄາທີ່ຕ້ອງຈ່າຍ & ຫັກຄ່າຄຳອ່ອນ/ຊິ້ນ', () => {
  const DISPLAY_TABLE: PriceTableEntry[] = makePriceTable(
    (
      [
        TierCode.JW_BAHT_1,
        TierCode.JW_SALEUNG_2,
        TierCode.JW_SALEUNG_1,
        TierCode.JW_HUN_5,
        TierCode.JW_HUN_3,
        TierCode.JW_HUN_2,
        TierCode.JW_HUN_1,
      ] as const
    ).map((tier) => ({
      tierCode: tier,
      weightG: TIER_META[tier].displayWeightG,
      buybackPrice: board.buyback[tier]!,
    })),
  );

  it('auto-computes ຫັກຄ່າຄຳອ່ອນ/ຊິ້ນ for ຄຳຫຍຸບ only and multiplies by quantity', () => {
    // 14.99 g -> full 15 g, shortfall 0.01 g -> 0.1 g step -> 400,000 per piece
    const result = calculateBuyback(
      { kind: 'HUMP', weightG: '14.99', quantity: 3, softGoldFeePerUnit: 400_000 },
      SOURCE,
      DISPLAY_TABLE,
    );
    expect(result.shopBuybackPrice.toNumber()).toBe(JW_1_BAHT);
    expect(result.deduction.toNumber()).toBe(400_000);
    expect(result.payableAmount.toNumber()).toBe((JW_1_BAHT - 400_000) * 3);
  });

  it('rounds even tiny shortfalls like 0.003 g UP to 0.1 g (1 step)', () => {
    expect(softGoldStepsBuyback('0.003').toNumber()).toBe(1);
    expect(softGoldStepsBuyback('0.1').toNumber()).toBe(1);
    expect(softGoldStepsBuyback('0.101').toNumber()).toBe(2);

    const tiny = computeHumpSoftGoldDeduction('14.997', 400_000, DISPLAY_TABLE);
    expect(tiny.fullWeightG.toNumber()).toBe(15);
    expect(tiny.shortfallG.toFixed(3)).toBe('0.003');
    expect(tiny.deduction.toNumber()).toBe(400_000);

    // 5H display weight (1.87 g) has 0 shortfall; 1.867 g (0.003 short) pays 1 step
    expect(computeHumpSoftGoldDeduction('1.87', 400_000, DISPLAY_TABLE).deduction.toNumber()).toBe(0);
    expect(computeHumpSoftGoldDeduction('1.867', 400_000, DISPLAY_TABLE).deduction.toNumber()).toBe(400_000);

    // > 15 g rounds up to next 15 g multiple (e.g. 29.89 -> 30, shortfall 0.11 -> 2 steps = 800,000)
    expect(computeHumpSoftGoldDeduction('29.89', 400_000, DISPLAY_TABLE).deduction.toNumber()).toBe(800_000);
  });

  it('applies zero deduction for ຄຳດີ and ຄຳແທ່ງ even if deduction is passed', () => {
    const good = calculateBuyback(
      { kind: 'GOOD', weightG: 15, quantity: 2, deduction: 400_000, softGoldFeePerUnit: 400_000 },
      SOURCE,
      DISPLAY_TABLE,
    );
    expect(good.deduction.toNumber()).toBe(0);
    expect(good.payableAmount.toNumber()).toBe(JW_1_BAHT * 2);

    const bar = calculateBuyback(
      { kind: 'BAR', weightG: 15, quantity: 1, deduction: 400_000, softGoldFeePerUnit: 400_000 },
      SOURCE,
      DISPLAY_TABLE,
    );
    expect(bar.deduction.toNumber()).toBe(0);
    expect(bar.payableAmount.toNumber()).toBe(BAR_1_BAHT);
  });

  it('never pays a negative amount', () => {
    const result = calculateBuyback(
      { kind: 'HUMP', weightG: '0.375', quantity: 1, softGoldFeePerUnit: 99_999_999 },
      SOURCE,
      DISPLAY_TABLE,
    );
    expect(result.payableAmount.toNumber()).toBe(0);
  });
});

describe('TOR §5.1 — ຄຳຮ້ານອື່ນ (ຄຳຕົ້ມ)', () => {
  it('always quotes ລາຄາຊື້ຄືນ ຮູບປະພັນ-1ບາດ', () => {
    expect(shopBuybackPriceBoiled(20, SOURCE, TABLE).price.toNumber()).toBe(JW_1_BAHT);
    expect(shopBuybackPriceBoiled('1.87', SOURCE, TABLE).price.toNumber()).toBe(JW_1_BAHT);
  });

  it('calculates weight * % / 15 * Price1Baht and ROUNDDOWN to the nearest 1,000', () => {
    // 20 * 0.96 / 15 * 44,667,000 = 57,173,760 -> ROUNDDOWN(-3) = 57,173,000
    expect(payableBoiled(20, JW_1_BAHT, 96, 1).toNumber()).toBe(57_173_000);
    // 1.87 * 0.99 / 15 * 44,667,000 = 5,512,801.14 -> ROUNDDOWN(-3) = 5,512,000
    expect(payableBoiled('1.87', JW_1_BAHT, 99, 1).toNumber()).toBe(5_512_000);
  });

  it('rounds DOWN rather than to nearest, so the shop never overpays', () => {
    const payable = payableBoiled(15, JW_1_BAHT, 99, 1);
    // 44,667,000 * 0.99 = 44,220,330 -> ROUNDDOWN(-3) = 44,220,000
    expect(payable.toNumber()).toBe(44_220_000);
  });

  it('multiplies by piece count after rounding', () => {
    const one = payableBoiled(15, JW_1_BAHT, 96, 1);
    const three = payableBoiled(15, JW_1_BAHT, 96, 3);
    expect(three.toNumber()).toBe(one.toNumber() * 3);
  });

  it('returns 0 for zero weight', () => {
    expect(payableBoiled(0, JW_1_BAHT, 96, 1).toNumber()).toBe(0);
  });
});

/* ================================================================== *
 * §5.2 Exchange
 * ================================================================== */

describe('TOR §5.2 — ຄ່າອ່ອນ', () => {
  it('charges the shortfall in whole 0.1 g steps', () => {
    // 0.5 g short = 5 steps x 400,000. Reading the TOR as a per-GRAM rate
    // gave 200,000 here — a tenth of what the shop actually charges.
    const fee = softGoldFeeForLine(
      { weightG: '14.5', quantity: 1, standardWeightG: 15 },
      400_000,
    );
    expect(fee.toNumber()).toBe(2_000_000);
  });

  it('charges nothing when the gold is at or above standard weight', () => {
    expect(
      softGoldFeeForLine({ weightG: 15, quantity: 1, standardWeightG: 15 }, 400_000).toNumber(),
    ).toBe(0);
    expect(
      softGoldFeeForLine({ weightG: '15.2', quantity: 1, standardWeightG: 15 }, 400_000).toNumber(),
    ).toBe(0);
  });

  it('scales by quantity', () => {
    const fee = softGoldFeeForLine(
      { weightG: '14.9', quantity: 4, standardWeightG: 15 },
      400_000,
    );
    // 0.1 g = 1 step x 400,000 x 4
    expect(fee.toNumber()).toBe(1_600_000);
  });
});

describe('TOR §5.2 — the CRITICAL zero-balance rule', () => {
  const base = {
    txnType: 'EXCHANGE_TO_CASH' as const,
    shapeCondition: 'GOOD' as const,
    softGoldFeePerGram: 400_000,
  };

  it('allows a save only when old standard weight exactly equals new + remaining', () => {
    const totals = calculateExchange({
      ...base,
      oldLines: [{ weightG: 15, quantity: 1, standardWeightG: 15 }],
      newLines: [{ weightG: '7.5', quantity: 1 }],
      remainingLines: [{ weightG: '7.5', quantity: 1 }],
    });
    expect(validateExchangeBalance(totals).isBalanced).toBe(true);
  });

  it('blocks a save when gold is unaccounted for, and says how much', () => {
    const totals = calculateExchange({
      ...base,
      oldLines: [{ weightG: 15, quantity: 1, standardWeightG: 15 }],
      newLines: [{ weightG: '7.5', quantity: 1 }],
      remainingLines: [],
    });
    const check = validateExchangeBalance(totals);
    expect(check.isBalanced).toBe(false);
    expect(check.difference.toNumber()).toBe(7.5);
    expect(check.messageLo).toContain('7.5');
  });

  it('blocks a save when more gold leaves than arrived', () => {
    const totals = calculateExchange({
      ...base,
      oldLines: [{ weightG: 15, quantity: 1, standardWeightG: 15 }],
      newLines: [{ weightG: 30, quantity: 1 }],
      remainingLines: [],
    });
    const check = validateExchangeBalance(totals);
    expect(check.isBalanced).toBe(false);
    expect(check.difference.toNumber()).toBe(-15);
    expect(check.messageLo).toContain('ເກີນ');
  });

  it('balances against STANDARD weight for remaining gold, but blocks new gold exceeding actual old weight', () => {
    // Customer brings back a 15 g piece that now weighs 14.5 g.
    // Taking 15 g of new gold exceeds actual 14.5 g -> blocked.
    const exceeds = calculateExchange({
      ...base,
      oldLines: [{ weightG: '14.5', quantity: 1, standardWeightG: 15 }],
      newLines: [{ weightG: 15, quantity: 1 }],
      remainingLines: [],
    });
    expect(exceeds.actualOldWeightG.toNumber()).toBe(14.5);
    expect(exceeds.standardOldWeightG.toNumber()).toBe(15);
    const exceedsCheck = validateExchangeBalance(exceeds);
    expect(exceedsCheck.isBalanced).toBe(false);
    expect(exceedsCheck.newExceedsActualOld).toBe(true);
    expect(exceedsCheck.messageLo).toContain('14.5');

    // Also blocked on FREE_EXCHANGE.
    const freeExceeds = calculateExchange({
      ...base,
      txnType: 'FREE_EXCHANGE',
      oldLines: [{ weightG: '14.5', quantity: 1, standardWeightG: 15 }],
      newLines: [{ weightG: 15, quantity: 1 }],
      remainingLines: [],
    });
    expect(validateExchangeBalance(freeExceeds).isBalanced).toBe(false);
    expect(validateExchangeBalance(freeExceeds).newExceedsActualOld).toBe(true);

    // Taking 7.5 g new (<= 14.5 g actual) + 7.5 g remaining (= 15 g standard) -> balanced,
    // and the 0.5 g shortfall is still billed as ຄ່າອ່ອນ: 5 steps of 0.1 g.
    const valid = calculateExchange({
      ...base,
      oldLines: [{ weightG: '14.5', quantity: 1, standardWeightG: 15 }],
      newLines: [{ weightG: '7.5', quantity: 1 }],
      remainingLines: [{ weightG: '7.5', quantity: 1 }],
    });
    const validCheck = validateExchangeBalance(valid);
    expect(validCheck.isBalanced).toBe(true);
    expect(validCheck.newExceedsActualOld).toBe(false);
    expect(valid.softGoldFee.toNumber()).toBe(2_000_000);
  });
});

describe('TOR §5.2 — ລວມເງິນຕ້ອງຈ່າຍ', () => {
  it('subtracts every fee from the shop buyback price', () => {
    const totals = calculateExchange({
      txnType: 'EXCHANGE_TO_CASH',
      shapeCondition: 'GOOD',
      softGoldFeePerGram: 400_000,
      oldLines: [
        { weightG: '14.5', quantity: 1, standardWeightG: 15, shopBuybackPrice: 44_667_000 },
      ],
      newLines: [
        { weightG: 15, quantity: 1, humpFee: 269_000, barConvertFee: 0, patternFee: 50_000 },
      ],
      remainingLines: [],
    });

    // 0.5 g short = 5 steps of 0.1 g x 400,000
    expect(totals.softGoldFee.toNumber()).toBe(2_000_000);
    expect(totals.humpFee.toNumber()).toBe(269_000);
    expect(totals.patternFee.toNumber()).toBe(50_000);
    expect(totals.totalPayable.toNumber()).toBe(44_667_000 - 2_000_000 - 269_000 - 0 - 50_000);
  });

  it('forces every conversion fee to zero on a ປ່ຽນຟຣີ', () => {
    const totals = calculateExchange({
      txnType: 'FREE_EXCHANGE',
      shapeCondition: 'GOOD',
      softGoldFeePerGram: 400_000,
      oldLines: [{ weightG: 15, quantity: 1, standardWeightG: 15, shopBuybackPrice: 44_667_000 }],
      newLines: [
        { weightG: 15, quantity: 1, humpFee: 269_000, barConvertFee: 169_000, patternFee: 50_000 },
      ],
      remainingLines: [],
    });

    expect(totals.humpFee.toNumber()).toBe(0);
    expect(totals.barConvertFee.toNumber()).toBe(0);
    expect(totals.patternFee.toNumber()).toBe(0);
    expect(totals.totalPayable.toNumber()).toBe(44_667_000);
  });
});

describe('TOR §5.2 — Excel workbook rules (ປ່ຽນເປັນເງິນ)', () => {
  it('derives standard weights and validates GOOD / BAR / HUMP old gold like Excel F9/B46', () => {
    const hump29 = deriveOldStandardWeight('HUMP', '29.89');
    expect(hump29.valid).toBe(true);
    expect(hump29.standardWeightG.toNumber()).toBe(30);
    expect(hump29.softGoldStandardG.toNumber()).toBe(30);

    // 5H (1.87 display / 1.875 exchange): 1.765 g uses 1.87 for soft gold (1 step = 400k)
    const hump5h = deriveOldStandardWeight('HUMP', '1.765');
    expect(hump5h.valid).toBe(true);
    expect(hump5h.standardWeightG.toNumber()).toBe(1.875);
    expect(hump5h.softGoldStandardG.toNumber()).toBe(1.87);
    expect(
      softGoldFeeForLine(
        {
          weightG: '1.765',
          quantity: 1,
          standardWeightG: hump5h.standardWeightG,
          softGoldStandardG: hump5h.softGoldStandardG,
          goldKind: 'HUMP',
        },
        400_000,
      ).toNumber(),
    ).toBe(400_000);

    // GOOD must match a jewellery tier or multiple of 15 g
    expect(deriveOldStandardWeight('GOOD', '29.89').valid).toBe(false);
    expect(deriveOldStandardWeight('GOOD', '30').valid).toBe(true);
    const good5h = deriveOldStandardWeight('GOOD', '1.87');
    expect(good5h.valid).toBe(true);
    expect(good5h.standardWeightG.toNumber()).toBe(1.875);

    // BAR must match 1 / 3.75 / 7.5 or multiple of 15 g
    expect(deriveOldStandardWeight('BAR', '1.875').valid).toBe(false);
    expect(deriveOldStandardWeight('BAR', '20').valid).toBe(false);
    expect(deriveOldStandardWeight('BAR', '1').valid).toBe(true);
    expect(deriveOldStandardWeight('BAR', '30').valid).toBe(true);
  });

  it('prices remaining old gold using exact tier match rather than CEILING/lookupAtLeast', () => {
    expect(exchangeRemainingBuybackPrice('HUMP', '3.75', SOURCE)?.toNumber()).toBe(11_148_000);
    expect(exchangeRemainingBuybackPrice('HUMP', '1.875', SOURCE)?.toNumber()).toBe(5_530_000);
    expect(exchangeRemainingBuybackPrice('HUMP', '30', SOURCE)?.toNumber()).toBe(JW_1_BAHT * 2);

    // Non-tier weights must NOT round up to the next tier (Excel D32:D41 yields 0)
    expect(exchangeRemainingBuybackPrice('HUMP', '5.625', SOURCE)).toBeNull();
    expect(exchangeRemainingBuybackPrice('HUMP', '20', SOURCE)).toBeNull();
    expect(exchangeRemainingBuybackPrice('HUMP', '14.99', SOURCE)).toBeNull();

    // BAR tiers
    const barTable = makePriceTable(
      (
        [
          TierCode.BAR_BAHT_1,
          TierCode.BAR_SALEUNG_2,
          TierCode.BAR_SALEUNG_1,
          TierCode.BAR_GRAM_1,
        ] as const
      ).map((tier) => ({
        tierCode: tier,
        weightG: TIER_META[tier].displayWeightG,
        buybackPrice: board.buyback[tier]!,
      })),
    );
    const barSource: BuybackPriceSource = {
      price1BahtFor: SOURCE.price1BahtFor,
      lookup: (kind, weightG) =>
        lookupExact(kind === 'BAR' ? barTable : TABLE, weightG),
    };
    expect(exchangeRemainingBuybackPrice('BAR', '7.5', barSource)?.toNumber()).toBe(22_610_000);
    expect(exchangeRemainingBuybackPrice('BAR', '3.75', barSource)?.toNumber()).toBe(11_305_000);
    expect(exchangeRemainingBuybackPrice('BAR', '1', barSource)?.toNumber()).toBe(3_014_000);
    expect(exchangeRemainingBuybackPrice('BAR', '1.875', barSource)).toBeNull();
  });

  it('splits a remaining weight difference into standard tiers from largest to smallest', () => {
    const jw = splitWeightIntoExchangeTiers('5.625', 'HUMP');
    expect(jw.tiers.map((t) => t.toNumber())).toEqual([3.75, 1.875]);
    expect(jw.remainder.toNumber()).toBe(0);

    const bar = splitWeightIntoExchangeTiers('11.25', 'BAR');
    expect(bar.tiers.map((t) => t.toNumber())).toEqual([7.5, 3.75]);
    expect(bar.remainder.toNumber()).toBe(0);
  });

  it('scales conversion fees for new gold > 15 g and rejects non-multiples of 15 g', () => {
    const feeMap = new Map([
      ['15', dec(269_000)],
      ['1.875', dec(94_000)],
    ]);
    const res30 = resolveConversionFeeForWeight('30', (k) => feeMap.get(k));
    expect(res30.valid).toBe(true);
    expect(res30.fee.toNumber()).toBe(538_000);

    const res20 = resolveConversionFeeForWeight('20', (k) => feeMap.get(k));
    expect(res20.valid).toBe(false);

    const res5h = resolveConversionFeeForWeight('1.87', (k) => feeMap.get(k));
    expect(res5h.valid).toBe(true);
    expect(res5h.fee.toNumber()).toBe(94_000);
  });

  it('reproduces the exact 14,666,000 LAK workbook example (ປ່ຽນເປັນເງິນ!D45)', () => {
    const oldDerived = deriveOldStandardWeight('HUMP', '29.89');
    const rem1 = exchangeRemainingBuybackPrice('HUMP', '3.75', SOURCE)!;
    const rem2 = exchangeRemainingBuybackPrice('HUMP', '1.875', SOURCE)!;

    const totals = calculateExchange({
      txnType: 'EXCHANGE_TO_CASH',
      shapeCondition: 'GOOD',
      softGoldFeePerGram: 400_000,
      oldLines: [
        {
          weightG: '29.89',
          quantity: 1,
          standardWeightG: oldDerived.standardWeightG,
          softGoldStandardG: oldDerived.softGoldStandardG,
          goldKind: 'HUMP',
          shopBuybackPrice: 0,
        },
      ],
      newLines: [
        { weightG: 15, quantity: 1, humpFee: 269_000, barConvertFee: 0, patternFee: 250_000 },
        { weightG: '7.5', quantity: 1, humpFee: 199_000, barConvertFee: 0, patternFee: 200_000 },
        { weightG: '1.875', quantity: 1, humpFee: 94_000, barConvertFee: 0, patternFee: 200_000 },
      ],
      remainingLines: [
        { weightG: '3.75', quantity: 1, shopBuybackPrice: rem1 },
        { weightG: '1.875', quantity: 1, shopBuybackPrice: rem2 },
      ],
    });

    expect(validateExchangeBalance(totals).isBalanced).toBe(true);
    expect(totals.softGoldFee.toNumber()).toBe(800_000);
    expect(totals.humpFee.toNumber()).toBe(562_000);
    expect(totals.patternFee.toNumber()).toBe(650_000);
    expect(totals.shopBuybackPrice.toNumber()).toBe(16_678_000);
    expect(totals.totalPayable.toNumber()).toBe(14_666_000);
  });
});

/* ================================================================== *
 * §7.1 / §7.2 Stock ledgers
 * ================================================================== */

describe('TOR §7.1 — running WEIGHT and ຕົ້ນທຶນ columns', () => {
  it('accumulates each row from the one before it', () => {
    const rows = accumulateLedger([
      { goldInG: 30, priceIn: 90_000_000 },
      { goldOutG: 15, priceOut: 45_000_000 },
      { goldInG: '7.5', priceIn: 22_500_000 },
    ]);

    expect(rows.map((r) => r.weightG.toNumber())).toEqual([30, 15, 22.5]);
    expect(rows.map((r) => r.cost.toNumber())).toEqual([90_000_000, 45_000_000, 67_500_000]);
    expect(rows.map((r) => r.sequence)).toEqual([1, 2, 3]);
  });

  it("starts from the opening balance, so a new day continues yesterday's totals", () => {
    const rows = accumulateLedger([{ goldInG: 15, priceIn: 45_000_000 }], {
      weightG: 100,
      cost: 300_000_000,
    });
    expect(rows[0]!.weightG.toNumber()).toBe(115);
    expect(rows[0]!.cost.toNumber()).toBe(345_000_000);
  });

  it('reports the opening as the closing when there are no movements', () => {
    const closing = ledgerClosing([], { weightG: 42, cost: 1_000 });
    expect(closing.weightG.toNumber()).toBe(42);
    expect(closing.cost.toNumber()).toBe(1_000);
  });

  it('Ready to Gold balance = ຕັ້ງຕົ້ນ + IN − OUT', () => {
    const balance = skuBalance({ openingQty: 10, inQty: 5, outQty: 3, weightG: 15 });
    expect(balance.balanceQty.toNumber()).toBe(12);
    expect(balance.totalWeightG.toNumber()).toBe(180);
  });
});

describe('TOR §7.2 — Stock (OLD) per-type balances', () => {
  it('computes closing weight and cost, and truncates ລາຄາ/g', () => {
    const balance = typeBalance({
      openingWeightG: 100,
      openingCost: 300_000_000,
      inG: 50,
      outG: 20,
      priceIn: 150_000_000,
      priceOut: 60_000_000,
    });

    expect(balance.closingWeightG.toNumber()).toBe(130);
    expect(balance.closingCost.toNumber()).toBe(390_000_000);
    expect(balance.pricePerG.toNumber()).toBe(3_000_000);
    expect(balance.pricePerBaht.toNumber()).toBe(45_000_000);
  });

  it('truncates rather than rounds, so stock is never over-valued', () => {
    const balance = typeBalance({
      openingWeightG: 3,
      openingCost: 10_000_000,
      inG: 0, outG: 0, priceIn: 0, priceOut: 0,
    });
    // 10,000,000 / 3 = 3,333,333.33... -> truncated to 3,333,333
    expect(balance.pricePerG.toNumber()).toBe(3_333_333);
  });

  it('returns zero rather than NaN on empty stock', () => {
    const balance = typeBalance({
      openingWeightG: 0, openingCost: 0, inG: 0, outG: 0, priceIn: 0, priceOut: 0,
    });
    expect(balance.pricePerG.toNumber()).toBe(0);
  });
});

describe('TOR §7.2 — stock-out guard and smith return weight', () => {
  it('allows an OUT up to the available weight', () => {
    expect(checkStockOut(100, 100).allowed).toBe(true);
    expect(checkStockOut(100, 99).allowed).toBe(true);
  });

  it('blocks an OUT that exceeds stock and reports the shortfall in Lao', () => {
    const check = checkStockOut(100, '100.5');
    expect(check.allowed).toBe(false);
    expect(check.shortfallG.toNumber()).toBe(0.5);
    expect(check.messageLo).toContain('0.5');
  });

  it('keeps 2 decimal places without rounding for the expected smith return', () => {
    // 100 g at 96% = 96 exactly
    expect(expectedReturnWeight(100, 96).toNumber()).toBe(96);
    // 50 g at 96% = 48 exactly
    expect(expectedReturnWeight(50, 96).toNumber()).toBe(48);
    // 33 g at 96% = 31.68 -> 31.68 (no integer round-up)
    expect(expectedReturnWeight(33, 96).toNumber()).toBe(31.68);
    // 10.123 g at 96% = 9.71808 -> 9.71 (ROUNDDOWN to 2 decimals)
    expect(expectedReturnWeight('10.123', 96).toNumber()).toBe(9.71);
    // 33.33 g at 96% = 31.9968 -> 31.99 (ROUNDDOWN to 2 decimals)
    expect(expectedReturnWeight('33.33', 96).toNumber()).toBe(31.99);
  });
});

describe('TOR §3.7 — WAC', () => {
  it('averages NEW and OLD stock together', () => {
    const wac = calculateWac({
      newWeightG: 100,
      newCost: 300_000_000,
      oldWeightG: 50,
      oldCost: 140_000_000,
    });
    expect(wac.totalWeightG.toNumber()).toBe(150);
    expect(wac.totalCost.toNumber()).toBe(440_000_000);
    expect(wac.pricePerG.toDecimalPlaces(4).toNumber()).toBeCloseTo(2_933_333.3333, 3);
    expect(wac.pricePerBaht.toDecimalPlaces(0).toNumber()).toBe(44_000_000);
  });

  it('returns zero, not NaN, when the vault is empty', () => {
    const wac = calculateWac({ newWeightG: 0, newCost: 0, oldWeightG: 0, oldCost: 0 });
    expect(wac.pricePerG.toNumber()).toBe(0);
    expect(wac.pricePerBaht.toNumber()).toBe(0);
  });
});

/* ================================================================== *
 * §8 / §9 AP-AR
 * ================================================================== */

describe('\u00a75.1 / \u00a75.2 \u2014 against the shop workbook', () => {
  // Weights are the DISPLAY column (Produets!B), which is what the workbook
  // matches on: 1.87, not the 1.875 that keys the \u0e84\u0ec8\u0eb2\u0e9b\u0ec8\u0ebd\u0e99 table.
  const BOARD: PriceTableEntry[] = makePriceTable([
    { tierCode: 'JW_BAHT_1', weightG: dec(15), buybackPrice: dec(44_667_000) },
    { tierCode: 'JW_SALEUNG_2', weightG: dec('7.5'), buybackPrice: dec(22_296_000) },
    { tierCode: 'JW_SALEUNG_1', weightG: dec('3.75'), buybackPrice: dec(11_148_000) },
    { tierCode: 'JW_HUN_5', weightG: dec('1.87'), buybackPrice: dec(5_530_000) },
    { tierCode: 'JW_HUN_3', weightG: dec('1.12'), buybackPrice: dec(3_270_000) },
    { tierCode: 'JW_HUN_2', weightG: dec('0.75'), buybackPrice: dec(2_120_000) },
    { tierCode: 'JW_HUN_1', weightG: dec('0.37'), buybackPrice: dec(985_000) },
  ]);

  const SOURCE: BuybackPriceSource = {
    price1BahtFor: () => dec(44_667_000),
    lookup: (_kind, w) => lookupExact(BOARD, w),
  };

  const SOFT_GOLD_FEE = dec(400_000); // \u0e84\u0ec8\u0eb2\u0ead\u0ec8\u0ead\u0e99!C7

  it('\u0e84\u0eb3\u0e94\u0eb5 at a whole baht \u2014 \u0e84\u0eb3\u0eae\u0ec9\u0eb2\u0e99KPV row 6', () => {
    const { price } = shopBuybackPriceKpv('GOOD', 15, SOURCE, BOARD);
    expect(price.toNumber()).toBe(44_667_000);
  });

  it('\u0e84\u0eb3\u0e94\u0eb5 at a weight that is neither a tier nor a multiple of 15 pays nothing', () => {
    // The workbook decomposes nothing: its IFERROR yields 0.
    expect(shopBuybackPriceKpv('GOOD', '18.75', SOURCE, BOARD).price.toNumber()).toBe(0);
    expect(shopBuybackPriceKpv('GOOD', '4.2', SOURCE, BOARD).price.toNumber()).toBe(0);
  });

  it('\u0e84\u0eb3\u0e94\u0eb5 scales linearly across whole baht', () => {
    expect(shopBuybackPriceKpv('GOOD', 30, SOURCE, BOARD).price.toNumber()).toBe(89_334_000);
  });

  it('\u0e84\u0eb3\u0eab\u0e8d\u0eb8\u0e9a 14.99 g quotes the 15 g price \u2014 \u0e84\u0eb3\u0eae\u0ec9\u0eb2\u0e99KPV row 9', () => {
    // MATCH(-1): the smallest tier at or above the weight. An exact match
    // would find nothing here and pay zero.
    const { price } = shopBuybackPriceKpv('HUMP', '14.99', SOURCE, BOARD);
    expect(price.toNumber()).toBe(44_667_000);
  });

  it('\u0e84\u0eb3\u0eab\u0e8d\u0eb8\u0e9a over 15 g rounds the baht count up', () => {
    // CEILING(29.89/15, 1) = 2
    expect(shopBuybackPriceKpv('HUMP', '29.89', SOURCE, BOARD).price.toNumber()).toBe(89_334_000);
  });

  it('bills a shortfall in whole 0.1 g steps, rounded up', () => {
    // 15 - 14.99 = 0.01 -> one step -> 400,000 (\u0e84\u0eb3\u0eae\u0ec9\u0eb2\u0e99KPV I10)
    expect(softGoldSteps('0.01').toNumber()).toBe(1);
    // 30 - 29.89 = 0.11 -> two steps -> 800,000 (\u0e9b\u0ec8\u0ebd\u0e99\u0ec0\u0e9b\u0eb1\u0e99\u0ec0\u0e87\u0eb4\u0e99 F9)
    expect(softGoldSteps('0.11').toNumber()).toBe(2);
    // Exactly on a step boundary stays on that step.
    expect(softGoldSteps('0.2').toNumber()).toBe(2);
    expect(softGoldSteps(0).toNumber()).toBe(0);
  });

  it('\u0e84\u0ec8\u0eb2\u0ead\u0ec8\u0ead\u0e99 for 29.89 g of \u0e84\u0eb3\u0eab\u0e8d\u0eb8\u0e9a is 800,000 \u2014 \u0e9b\u0ec8\u0ebd\u0e99\u0ec0\u0e9b\u0eb1\u0e99\u0ec0\u0e87\u0eb4\u0e99 F9', () => {
    const fee = softGoldFeeForLine(
      { weightG: '29.89', quantity: 1, standardWeightG: 30, goldKind: 'HUMP' },
      SOFT_GOLD_FEE,
    );
    expect(fee.toNumber()).toBe(800_000);
  });

  it('charges \u0e84\u0ec8\u0eb2\u0ead\u0ec8\u0ead\u0e99 on \u0e84\u0eb3\u0eab\u0e8d\u0eb8\u0e9a only', () => {
    const line = { weightG: '14.9', quantity: 1, standardWeightG: 15 } as const;
    expect(softGoldFeeForLine({ ...line, goldKind: 'HUMP' }, SOFT_GOLD_FEE).toNumber()).toBe(400_000);
    expect(softGoldFeeForLine({ ...line, goldKind: 'GOOD' }, SOFT_GOLD_FEE).toNumber()).toBe(0);
    expect(softGoldFeeForLine({ ...line, goldKind: 'BAR' }, SOFT_GOLD_FEE).toNumber()).toBe(0);
  });

  it('never charges gold that comes back at or above its standard', () => {
    const fee = softGoldFeeForLine(
      { weightG: 15, quantity: 3, standardWeightG: 15, goldKind: 'HUMP' },
      SOFT_GOLD_FEE,
    );
    expect(fee.toNumber()).toBe(0);
  });
});

describe('trimTrailingZeros', () => {
  it('keeps the zero in a whole number', () => {
    // A bare /\.?0+$/ turned 150 g (10 ບາດ) into "1 ບາດ" and reported a
    // 20 g shortfall as 2 g.
    expect(trimTrailingZeros('10')).toBe('10');
    expect(trimTrailingZeros('20')).toBe('20');
    expect(trimTrailingZeros('100')).toBe('100');
  });

  it('drops zeros only after the decimal point', () => {
    expect(trimTrailingZeros('1.50')).toBe('1.5');
    expect(trimTrailingZeros('1.00')).toBe('1');
    expect(trimTrailingZeros('10.00')).toBe('10');
    expect(trimTrailingZeros('0.1300')).toBe('0.13');
    expect(trimTrailingZeros('0.5')).toBe('0.5');
  });

  it('matches the SKU names the TOR §3.6 example implies', () => {
    const skuBaht = (weightG: number) =>
      trimTrailingZeros(dec(weightG).div(GRAMS_PER_BAHT).toDecimalPlaces(2).toFixed());
    expect(skuBaht(15)).toBe('1');
    expect(skuBaht(150)).toBe('10');
    expect(skuBaht(300)).toBe('20');
    expect(skuBaht(7.5)).toBe('0.5');
  });
});

describe('TOR §8 — AP/AR (GOLD) posting rules', () => {
  // The shop settled §8.1-vs-§8.4 in favour of §8.4 / §7.4: every gold
  // movement books to AP — IN raises it, OUT clears it. These fixtures mirror
  // the seeded rules so the test fails if the two ever drift apart.
  const rules: GoldPostingRule[] = [
    { scope: 'NEW', type: 'IN', partnerCode: 'EASY', side: 'AP', sign: 1 },
    { scope: 'OLD', type: 'OUT', partnerCode: 'FACTORY', side: 'AP', sign: -1 },
    { scope: 'NEW', type: 'IN', partnerCode: 'FACTORY', side: 'AP', sign: 1 },
  ];

  it('finds the rule for a movement', () => {
    expect(findPostingRule(rules, 'NEW', 'IN', 'EASY')?.side).toBe('AP');
    expect(findPostingRule(rules, 'OLD', 'OUT', 'FACTORY')?.side).toBe('AP');
  });

  it('books gold sent out to FACTORY as a reduction of AP, per §8.4 / §7.4', () => {
    const rule = findPostingRule(rules, 'OLD', 'OUT', 'FACTORY');
    expect(rule?.side).toBe('AP');
    expect(rule?.sign).toBe(-1);
  });

  it('returns null for an untracked partner rather than throwing', () => {
    expect(findPostingRule(rules, 'NEW', 'OUT', 'CABINET')).toBeNull();
  });

  it('books an increase in the IN columns and a decrease in the OUT columns', () => {
    // sign +1 — Stock IN from EASY raises the payable.
    const increase = buildGoldPosting(rules[0]!, 15, 45_000_000);
    expect(increase.goldInG.toNumber()).toBe(15);
    expect(increase.goldOutG.toNumber()).toBe(0);
    expect(increase.priceIn.toNumber()).toBe(45_000_000);

    // sign -1 — Stock OUT to FACTORY clears part of it.
    const decrease = buildGoldPosting(rules[1]!, 15, 45_000_000);
    expect(decrease.goldInG.toNumber()).toBe(0);
    expect(decrease.goldOutG.toNumber()).toBe(15);
    expect(decrease.priceOut.toNumber()).toBe(45_000_000);
  });

  it('pairs each partner: IN raises AP, the matching OUT clears it (§8.4)', () => {
    // The TOR lists six bullets that are really three pairs, one per partner
    // relationship. Each pair must use the same side and opposite signs, or
    // the partner's row can never return to zero.
    const pairs: Array<[GoldPostingRule, GoldPostingRule]> = [
      [
        { scope: 'NEW', type: 'IN', partnerCode: 'OUTSOURCE_SMITH', side: 'AP', sign: 1 },
        { scope: 'OLD', type: 'OUT', partnerCode: 'OUTSOURCE_SMITH', side: 'AP', sign: -1 },
      ],
      [
        { scope: 'NEW', type: 'IN', partnerCode: 'EASY', side: 'AP', sign: 1 },
        // Recorded against WITHDRAW, but it is EASY's payable it clears.
        {
          scope: 'NEW',
          type: 'OUT',
          partnerCode: 'WITHDRAW',
          side: 'AP',
          sign: -1,
          counterpartyCode: 'EASY',
        },
      ],
      [
        { scope: 'NEW', type: 'IN', partnerCode: 'FACTORY', side: 'AP', sign: 1 },
        { scope: 'OLD', type: 'OUT', partnerCode: 'FACTORY', side: 'AP', sign: -1 },
      ],
    ];

    for (const [inbound, outbound] of pairs) {
      expect(inbound.side).toBe('AP');
      expect(outbound.side).toBe('AP');
      expect(inbound.sign).toBe(1);
      expect(outbound.sign).toBe(-1);

      // Both halves must settle on the same partner row.
      const inboundRow = inbound.counterpartyCode ?? inbound.partnerCode;
      const outboundRow = outbound.counterpartyCode ?? outbound.partnerCode;
      expect(outboundRow).toBe(inboundRow);

      const rows = accumulateLedger([
        (() => {
          const post = buildGoldPosting(inbound, 50, 150_000_000);
          return { goldInG: post.goldInG, priceIn: post.priceIn };
        })(),
        (() => {
          const post = buildGoldPosting(outbound, 50, 150_000_000);
          return { goldOutG: post.goldOutG, priceOut: post.priceOut };
        })(),
      ]);
      expect(rows[rows.length - 1]!.weightG.toNumber()).toBe(0);
      expect(rows[rows.length - 1]!.cost.toNumber()).toBe(0);
    }
  });

  it('gold sent to FACTORY and received back nets AP to zero', () => {
    // §8.4: OUT to FACTORY is -AP, the matching IN is +AP, so a completed
    // round trip leaves the payable exactly where it started.
    const out = buildGoldPosting(rules[1]!, 100, 300_000_000);
    const back = buildGoldPosting(rules[2]!, 100, 300_000_000);
    const rows = accumulateLedger([
      { goldOutG: out.goldOutG, priceOut: out.priceOut },
      { goldInG: back.goldInG, priceIn: back.priceIn },
    ]);
    expect(rows[rows.length - 1]!.weightG.toNumber()).toBe(0);
    expect(rows[rows.length - 1]!.cost.toNumber()).toBe(0);
  });

  it('summarises a side as start + net movement, with the baht equivalent', () => {
    const summary = summariseGoldApAr(150, 60, 30);
    expect(summary.netMovementG.toNumber()).toBe(30);
    expect(summary.totalG.toNumber()).toBe(180);
    expect(summary.totalBaht.toNumber()).toBe(12);
  });
});

describe('TOR §9 — AP/AR (Cash)', () => {
  it('books smith labour as +AP and its payment as -AP', () => {
    expect(buildCashPosting('LABOR_PAYABLE', 'THB', 1_000).amountIn.toNumber()).toBe(1_000);
    expect(buildCashPosting('LABOR_PAYMENT', 'THB', 1_000).amountOut.toNumber()).toBe(1_000);
  });

  it('books new credit as +AR and instalments as -AR', () => {
    expect(buildCashPosting('CREDIT_ISSUED', 'LAK', 2_000_000).side).toBe('AR');
    expect(buildCashPosting('CREDIT_RECEIPT', 'LAK', 500_000).amountOut.toNumber()).toBe(500_000);
  });

  it('books a manually-added AP/AR and its settlement', () => {
    expect(buildCashPosting('MANUAL_AP', 'USD', 500).side).toBe('AP');
    expect(buildCashPosting('MANUAL_AP_PAYMENT', 'USD', 500).amountOut.toNumber()).toBe(500);
    expect(buildCashPosting('MANUAL_AR', 'THB', 900).side).toBe('AR');
    expect(buildCashPosting('MANUAL_AR_RECEIPT', 'THB', 900).amountOut.toNumber()).toBe(900);
  });

  it('nets a side as opening + increases − decreases', () => {
    const net = netCashApAr(1_000_000, 500_000, 300_000);
    expect(net.net.toNumber()).toBe(1_200_000);
  });
});

describe('TOR §7 — Advance (ເງິນມັດຈໍາ Order ຮັບລ່ວງໜ້າ)', () => {
  it('nets receipts against discharges', () => {
    expect(netAdvance(5_000_000, 0).toNumber()).toBe(5_000_000);
    expect(netAdvance(5_000_000, 5_000_000).toNumber()).toBe(0);
  });

  it('is subtracted from COH Cash — a held deposit belongs to the customer', () => {
    const withoutAdvance = cashOnHand({
      cash: 10_000_000, bcel: 0, ldb: 0, otherBank: 0, ap: 0, ar: 0,
    });
    const withAdvance = cashOnHand({
      cash: 10_000_000, bcel: 0, ldb: 0, otherBank: 0, ap: 0, ar: 0,
      advance: 3_000_000,
    });
    expect(withoutAdvance.toNumber()).toBe(10_000_000);
    expect(withAdvance.toNumber()).toBe(7_000_000);
  });

  it('an order deposited then collected leaves COH unchanged by the advance', () => {
    const advance = netAdvance(5_000_000, 5_000_000);
    const coh = cashOnHand({
      cash: 10_000_000, bcel: 0, ldb: 0, otherBank: 0, ap: 0, ar: 0, advance,
    });
    expect(coh.toNumber()).toBe(10_000_000);
  });
});

describe('TOR §3.7 — COH and Wealth', () => {
  it('COH Cash = Cash + banks − AP + AR − Advance', () => {
    const coh = cashOnHand({
      cash: 10_000_000,
      bcel: 5_000_000,
      ldb: 3_000_000,
      otherBank: 2_000_000,
      ap: 4_000_000,
      ar: 1_000_000,
      advance: 2_000_000,
    });
    expect(coh.toNumber()).toBe(15_000_000);
  });

  it('COH Gold = NEW + OLD − AP + AR, with the baht equivalent', () => {
    const coh = goldOnHand({ newG: 100, oldG: 50, apG: 30, arG: 10 });
    expect(coh.weightG.toNumber()).toBe(130);
    expect(coh.baht.toDecimalPlaces(4).toNumber()).toBeCloseTo(8.6667, 3);
  });

  it('Wealth converts foreign currency at the sell rate and expresses it as gold', () => {
    const wealth = calculateWealth({
      totalLak: 45_859_000,
      totalThb: 0,
      totalUsd: 0,
      thbSellRate: 660,
      usdSellRate: 21_700,
      price1Baht: 45_859_000,
    });
    // Exactly one baht's worth of gold.
    expect(wealth.baht.toNumber()).toBe(1);
    expect(wealth.weightG.toNumber()).toBe(15);
  });

  it('adds THB and USD holdings at their sell rates', () => {
    const wealth = calculateWealth({
      totalLak: 1_000_000,
      totalThb: 1_000,
      totalUsd: 100,
      thbSellRate: 660,
      usdSellRate: 21_700,
      price1Baht: 45_859_000,
    });
    expect(wealth.totalLak.toNumber()).toBe(1_000_000 + 660_000 + 2_170_000);
  });

  it('adds physical gold stock (new + old) to cash-equivalent gold weight per Excel formula', () => {
    const wealth = calculateWealth({
      totalLak: 91_000_000,
      totalThb: 100_000,
      totalUsd: 10_000,
      thbSellRate: 677.3,
      usdSellRate: 22_294,
      price1Baht: 45_050_000,
      newGoldG: 0,
      oldGoldG: 6.74,
    });
    expect(wealth.totalLak.toNumber()).toBe(381_670_000);
    expect(wealth.cashBaht.toNumber()).toBeCloseTo(8.472142, 5);
    expect(wealth.cashWeightG.toNumber()).toBeCloseTo(127.082131, 5);
    expect(wealth.stockGoldG.toNumber()).toBeCloseTo(6.74, 4);
    expect(wealth.weightG.toNumber()).toBeCloseTo(133.822131, 5);
    expect(wealth.baht.toNumber()).toBeCloseTo(133.822131 / 15, 5);
  });
});

describe('TOR §4.3 — ສະຫຼຸບປະເພດຄຳ averages', () => {
  it('ຄຳຕົ້ມ divides by the old weight alone', () => {
    const avg = goldTypeAverage(45_000_000, 15, 0, true);
    expect(avg.perGram!.toNumber()).toBe(3_000_000);
    expect(avg.perBaht!.toNumber()).toBe(45_000_000);
  });

  it('ຄຳດີ divides by (old − new) weight', () => {
    const avg = goldTypeAverage(30_000_000, 25, 15, false);
    expect(avg.perGram!.toNumber()).toBe(3_000_000);
  });

  it('returns null with a Lao reason when the divisor is zero', () => {
    // This is the ordinary case: §5.2 REQUIRES an exchange to balance.
    const avg = goldTypeAverage(30_000_000, 15, 15, false);
    expect(avg.perGram).toBeNull();
    expect(avg.messageLo).toContain('ເທົ່າກັນ');
  });

  it('returns null when more new gold went out than old came in', () => {
    const avg = goldTypeAverage(30_000_000, 15, 30, false);
    expect(avg.perGram).toBeNull();
    expect(avg.messageLo).toContain('ຫຼາຍກວ່າ');
  });
});

/* ================================================================== *
 * Cross-engine consistency
 * ================================================================== */

describe('cross-engine consistency', () => {
  it('the buyback lookup table matches the price board it was built from', () => {
    for (const entry of TABLE) {
      expect(entry.buybackPrice.toNumber()).toBe(board.buyback[entry.tierCode]!.toNumber());
    }
  });

  it('uses exchange weights, not display weights, so 5 ຫຸນ resolves', () => {
    // The board prints 1.87 but the exchange weight is 1.875; a lookup on the
    // display weight would silently miss and price the gold at zero.
    expect(lookupExact(TABLE, dec('1.875'))!.toNumber()).toBe(5_530_000);
    expect(lookupExact(TABLE, dec('1.87'))).toBeNull();
  });
});

describe('CASH LAK 500-kip rounding', () => {
  it('rounds 0..499 down to 0 and 500..999 down to 500', () => {
    expect(roundDownCashLak(128_000).toNumber()).toBe(128_000);
    expect(roundDownCashLak(128_300).toNumber()).toBe(128_000);
    expect(roundDownCashLak(128_499).toNumber()).toBe(128_000);
    expect(roundDownCashLak(128_500).toNumber()).toBe(128_500);
    expect(roundDownCashLak(128_501).toNumber()).toBe(128_500);
    expect(roundDownCashLak(128_999).toNumber()).toBe(128_500);
    expect(roundDownCashLak(300).toNumber()).toBe(0);
  });

  it('waives < 500 LAK shortfall when a CASH LAK leg is present and rounds cash change down to 500', () => {
    // 128,300 owed, paid 128,000 CASH LAK -> settled (remaining = 0, applied = 128,300)
    const s1 = resolveCashLakSettlement(128_300, 128_000, true);
    expect(s1.cashRounded).toBe(true);
    expect(s1.remainingLak.toNumber()).toBe(0);
    expect(s1.appliedLak.toNumber()).toBe(128_300);

    // 128,900 owed, paid 128,500 CASH LAK -> settled
    const s2 = resolveCashLakSettlement(128_900, 128_500, true);
    expect(s2.cashRounded).toBe(true);
    expect(s2.remainingLak.toNumber()).toBe(0);

    // 128,900 owed, paid 128,000 CASH LAK -> shortfall 900 >= 500, NOT settled
    const s3 = resolveCashLakSettlement(128_900, 128_000, true);
    expect(s3.cashRounded).toBe(false);
    expect(s3.remainingLak.toNumber()).toBe(900);

    // BANK-only (no CASH LAK leg) -> shortfall 300 is NOT waived
    const s4 = resolveCashLakSettlement(128_300, 128_000, false);
    expect(s4.cashRounded).toBe(false);
    expect(s4.remainingLak.toNumber()).toBe(300);

    // Cash change rounds down to nearest 500 LAK
    const c1 = resolveCashLakSettlement(100_000, 228_300, false);
    expect(c1.changeLak.toNumber()).toBe(128_000);
    expect(c1.appliedLak.toNumber()).toBe(100_000);
    const c2 = resolveCashLakSettlement(100_000, 228_900, false);
    expect(c2.changeLak.toNumber()).toBe(128_500);
    const c3 = resolveCashLakSettlement(100_000, 100_300, false);
    expect(c3.changeLak.toNumber()).toBe(0);
  });

  it('resolveBuybackLakSettlement waives < 500 and rounds 501..999 down to 500 for ALL currencies/methods', () => {
    // Shortfall 300 LAK (< 500) -> 0 remaining
    const b1 = resolveBuybackLakSettlement(10_000_000, 9_999_700);
    expect(b1.cashRounded).toBe(true);
    expect(b1.remainingLak.toNumber()).toBe(0);
    expect(b1.appliedLak.toNumber()).toBe(10_000_000);

    // Shortfall 700 LAK (501..999) -> 500 remaining
    const b2 = resolveBuybackLakSettlement(10_000_000, 9_999_300);
    expect(b2.cashRounded).toBe(true);
    expect(b2.remainingLak.toNumber()).toBe(500);
    expect(b2.appliedLak.toNumber()).toBe(9_999_500);

    // Shortfall 500 LAK -> stays 500
    const b3 = resolveBuybackLakSettlement(10_000_000, 9_999_500);
    expect(b3.cashRounded).toBe(false);
    expect(b3.remainingLak.toNumber()).toBe(500);

    // Shortfall 1,200 LAK -> 1,000 remaining
    const b4 = resolveBuybackLakSettlement(10_000_000, 9_998_800);
    expect(b4.cashRounded).toBe(true);
    expect(b4.remainingLak.toNumber()).toBe(1_000);
    expect(b4.appliedLak.toNumber()).toBe(9_999_000);
  });
});
