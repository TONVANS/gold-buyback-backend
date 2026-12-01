import { Injectable } from '@nestjs/common';
import type { Currency, ApArSide, Prisma } from '@prisma/client';
import {
  cashOnHand,
  calculateWealth,
  dec,
  goldOnHand,
  netCashApAr,
  partnerBalance,
  summariseGoldApAr,
  type Decimal,
} from '@kpv/domain';
import { PrismaService } from '../../prisma/prisma.service';
import { HistoryRangeService } from '../../common/services/history-range.service';
import type { HistoryRangeDto } from '../../common/dto/history-range.dto';
import type { GoldApArHistoryDto } from './dto/gold-apar.dto';
import type { AuthenticatedUser } from '../../common/decorators/current-user.decorator';
import { BusinessDayService } from '../../common/services/business-day.service';
import { StockLedgerService } from '../../common/services/stock-ledger.service';
import { AdvanceService } from '../../common/services/advance.service';
import { AuditService } from '../../common/services/audit.service';
import { CashService } from '../cash/cash.service';
import { PricingContextService } from '../pricing/pricing-context.service';

const CURRENCIES: Currency[] = ['LAK', 'THB', 'USD'];

/**
 * The read-side of the accounting modules: COH, Wealth, WAC and the two
 * AP/AR dashboards (TOR §3.7, §8, §9).
 *
 * Every figure here is DERIVED — nothing in this service writes. Balances are
 * recomputed from the ledgers on each request rather than cached, so a
 * dashboard can never drift from the transactions underneath it.
 */
@Injectable()
export class LedgerService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly businessDay: BusinessDayService,
    private readonly stockLedger: StockLedgerService,
    private readonly cash: CashService,
    private readonly advance: AdvanceService,
    private readonly pricingContext: PricingContextService,
    private readonly range: HistoryRangeService,
    private readonly audit: AuditService,
  ) {}

  /* ---------------------------------------------------------------- *
   * §3.7 — WAC ປັດຈຸບັນ
   * ---------------------------------------------------------------- */

  async wac() {
    const wac = await this.stockLedger.currentWac();
    return {
      newWeightG: wac.newPosition.weightG.toFixed(),
      newCost: wac.newPosition.cost.toFixed(),
      oldWeightG: wac.oldPosition.weightG.toFixed(),
      oldCost: wac.oldPosition.cost.toFixed(),
      totalWeightG: wac.totalWeightG.toFixed(),
      totalCost: wac.totalCost.toFixed(),
      pricePerG: wac.pricePerG.toFixed(),
      pricePerBaht: wac.pricePerBaht.toFixed(),
    };
  }

  /* ---------------------------------------------------------------- *
   * §9 — AP/AR (Cash)
   * ---------------------------------------------------------------- */

  /** Net AP and AR per currency for today, including the opening carried in. */
  /** AP/AR ເງິນສົດ ຂອງມື້ການຄ້າ. ບໍ່ສົ່ງມື້ມາ = ມື້ນີ້. */
  async cashApAr(day?: { id: string; date: Date }) {
    const target = day ?? (await this.businessDay.current());
    const targetDate = BusinessDayService.toDateOnly(target.date);

    const [openings, prevMovements, movements] = await Promise.all([
      this.prisma.cashApArOpening.findMany({ where: { businessDayId: target.id } }),
      this.prisma.cashApArLedger.groupBy({
        by: ['side', 'currency'],
        where: { businessDate: { lt: targetDate }, deletedAt: null },
        _sum: { amountIn: true, amountOut: true },
      }),
      this.prisma.cashApArLedger.groupBy({
        by: ['side', 'currency'],
        where: { businessDate: targetDate, deletedAt: null },
        _sum: { amountIn: true, amountOut: true },
      }),
    ]);

    const openingByKey = new Map(
      openings.map((o) => [`${o.side}:${o.currency}`, dec(o.openingAmount.toFixed())]),
    );

    return (['AP', 'AR'] as const).flatMap((side) =>
      CURRENCIES.map((currency) => {
        const prevRow = prevMovements.find((m) => m.side === side && m.currency === currency);
        const prevNet = dec(prevRow?._sum.amountIn?.toFixed() ?? 0).minus(
          dec(prevRow?._sum.amountOut?.toFixed() ?? 0),
        );
        const manualOpening = openingByKey.get(`${side}:${currency}`) ?? dec(0);
        const opening = manualOpening.plus(prevNet);

        const row = movements.find((m) => m.side === side && m.currency === currency);
        const net = netCashApAr(
          opening,
          dec(row?._sum.amountIn?.toFixed() ?? 0),
          dec(row?._sum.amountOut?.toFixed() ?? 0),
        );
        return {
          side,
          currency,
          opening: net.opening.toFixed(),
          increases: net.increases.toFixed(),
          decreases: net.decreases.toFixed(),
          net: net.net.toFixed(),
        };
      }),
    );
  }

  async cashApArHistory(query: HistoryRangeDto, user?: AuthenticatedUser) {
    const range = this.range.resolve(query, user);
    const where = {
      deletedAt: null,
      businessDate: HistoryRangeService.dayWindow(range),
    };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.cashApArLedger.findMany({
        where,
        include: { partner: true, category: true },
        orderBy: [{ businessDate: 'desc' }, { sequence: 'desc' }],
        skip: range.skip,
        take: range.take,
      }),
      this.prisma.cashApArLedger.count({ where }),
    ]);
    // ຜູ້ບັນທຶກ — ລູກຄ້າຂໍໃຫ້ເຫັນທຸກ Module ທີ່ມີການລົງລາຍການ.
    return this.range.page(await this.audit.withCreatorNames(rows), total, range);
  }

  /* ---------------------------------------------------------------- *
   * §8 — AP/AR (GOLD)
   * ---------------------------------------------------------------- */

  /** ຍອດລວມ AP (GOLD) ແລະ AR (GOLD), with the baht equivalent (§8.1). */
  async goldApArSummary(asOfDate?: string | Date, filterSide?: ApArSide) {
    const parsedDate =
      typeof asOfDate === 'string' && asOfDate.trim() !== ''
        ? new Date(`${asOfDate.trim()}T00:00:00.000Z`)
        : asOfDate instanceof Date
          ? asOfDate
          : undefined;
    const today = parsedDate
      ? BusinessDayService.toDateOnly(parsedDate)
      : BusinessDayService.toDateOnly();

    const sides = filterSide ? [filterSide] : (['AP', 'AR'] as const);

    const [prevMovements, todayMovements] = await Promise.all([
      this.prisma.goldApArLedger.groupBy({
        by: ['side'],
        where: {
          businessDate: { lt: today },
          deletedAt: null,
          ...(filterSide ? { side: filterSide } : {}),
        },
        _sum: { goldInG: true, goldOutG: true },
      }),
      this.prisma.goldApArLedger.groupBy({
        by: ['side'],
        where: {
          businessDate: today,
          deletedAt: null,
          ...(filterSide ? { side: filterSide } : {}),
        },
        _sum: { goldInG: true, goldOutG: true },
      }),
    ]);

    return sides.map((side) => {
      const prevRow = prevMovements.find((m) => m.side === side);
      const start = dec(prevRow?._sum.goldInG?.toFixed() ?? 0).minus(
        dec(prevRow?._sum.goldOutG?.toFixed() ?? 0),
      );

      const row = todayMovements.find((m) => m.side === side);
      const summary = summariseGoldApAr(
        start,
        dec(row?._sum.goldInG?.toFixed() ?? 0),
        dec(row?._sum.goldOutG?.toFixed() ?? 0),
      );

      return {
        side,
        startG: summary.startG.toFixed(),
        netMovementG: summary.netMovementG.toFixed(),
        totalG: summary.totalG.toFixed(),
        totalBaht: summary.totalBaht.toFixed(),
      };
    });
  }

  /**
   * ຕາຕະລາງແຍກຕາມແຫຼ່ງທີ່ຮັບເຂົ້າ (§8.2).
   *
   * Lists the partners an obligation can actually rest on. A partner that is
   * only ever a destination — WITHDRAW, whose handovers clear EASY's payable
   * under the §8.4 pair — carries no balance of its own, so showing it would
   * be a permanent row of zeros next to the real counterparties.
   */
  async goldApArByPartner(asOfDate?: string | Date, filterSide?: ApArSide) {
    const parsedDate =
      typeof asOfDate === 'string' && asOfDate.trim() !== ''
        ? new Date(`${asOfDate.trim()}T00:00:00.000Z`)
        : asOfDate instanceof Date
          ? asOfDate
          : undefined;
    const today = parsedDate
      ? BusinessDayService.toDateOnly(parsedDate)
      : BusinessDayService.toDateOnly();

    const sides = filterSide ? [filterSide] : (['AP', 'AR'] as const);

    // Identify partners that are purely passthrough redirectors (e.g. WITHDRAW -> EASY)
    // and hold no balance of their own.
    const rules = await this.prisma.goldApArPostingRule.findMany({
      where: { isActive: true },
      select: { partnerId: true, counterpartyId: true },
    });
    const redirectedPartnerIds = new Set(
      rules.filter((r) => r.counterpartyId !== null).map((r) => r.partnerId),
    );
    const counterpartyIds = new Set(
      rules.filter((r) => r.counterpartyId !== null).map((r) => r.counterpartyId!),
    );
    // Pure passthroughs redirect their movements and are never the recipient of a redirect
    const purePassthroughIds = [...redirectedPartnerIds].filter((id) => !counterpartyIds.has(id));

    const [partners, prevMovements, todayMovements] = await Promise.all([
      this.prisma.partnerSource.findMany({
        where: {
          tracksGoldApAr: true,
          deletedAt: null,
          ...(purePassthroughIds.length > 0 ? { id: { notIn: purePassthroughIds } } : {}),
        },
        orderBy: { sortOrder: 'asc' },
      }),
      this.prisma.goldApArLedger.groupBy({
        by: ['partnerId', 'side'],
        where: {
          businessDate: { lt: today },
          deletedAt: null,
          ...(filterSide ? { side: filterSide } : {}),
        },
        _sum: { goldInG: true, goldOutG: true },
      }),
      this.prisma.goldApArLedger.groupBy({
        by: ['partnerId', 'side'],
        where: {
          businessDate: today,
          deletedAt: null,
          ...(filterSide ? { side: filterSide } : {}),
        },
        _sum: { goldInG: true, goldOutG: true },
      }),
    ]);

    return partners.flatMap((partner) =>
      sides.map((side) => {
        const prevRow = prevMovements.find((m) => m.partnerId === partner.id && m.side === side);
        const todayRow = todayMovements.find((m) => m.partnerId === partner.id && m.side === side);

        const broughtForward = dec(prevRow?._sum.goldInG?.toFixed() ?? 0).minus(
          dec(prevRow?._sum.goldOutG?.toFixed() ?? 0),
        );
        const increases = dec(todayRow?._sum.goldInG?.toFixed() ?? 0);
        const decreases = dec(todayRow?._sum.goldOutG?.toFixed() ?? 0);

        return {
          partnerId: partner.id,
          partnerCode: partner.code,
          partnerNameLo: partner.nameLo,
          side,
          broughtForwardG: broughtForward.toFixed(),
          increasesG: increases.toFixed(),
          decreasesG: decreases.toFixed(),
          currentG: partnerBalance(broughtForward, increases, decreases).toFixed(),
        };
      }),
    );
  }

  async goldApArHistory(query: GoldApArHistoryDto, user?: AuthenticatedUser) {
    const range = this.range.resolve(query, user);
    const timeWin = this.range.resolveTimeWindow(range, query);
    const partnerId = query.partnerId ?? query.partner_id;
    const q = query.search?.trim();
    const where: Prisma.GoldApArLedgerWhereInput = {
      deletedAt: null,
      ...(timeWin
        ? { createdAt: timeWin }
        : { businessDate: HistoryRangeService.dayWindow(range) }),
      ...(query.side ? { side: query.side } : {}),
      ...(partnerId ? { partnerId } : {}),
      ...(q
        ? {
            OR: [
              { typeLabel: { contains: q, mode: 'insensitive' } },
              { note: { contains: q, mode: 'insensitive' } },
              { partner: { nameLo: { contains: q, mode: 'insensitive' } } },
            ],
          }
        : {}),
    };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.goldApArLedger.findMany({
        where,
        include: { partner: true },
        orderBy: [{ businessDate: 'desc' }, { createdAt: 'desc' }, { sequence: 'desc' }],
        skip: range.skip,
        take: range.take,
      }),
      this.prisma.goldApArLedger.count({ where }),
    ]);
    return this.range.page(await this.audit.withCreatorNames(rows), total, range);
  }

  /* ---------------------------------------------------------------- *
   * §3.7 — COH (Cash On Hand ແລະ Gold On Hand)
   * ---------------------------------------------------------------- */

  /**
   * COH Cash = Cash + BCEL + LDB + Other Bank − AP + AR, per currency.
   * COH Gold = Gold NEW(g) + Gold OLD(g) − AP + AR.
   */
  /**
   * COH ຢູ່ວັນທີໃດໜຶ່ງ (TOR §3.7). ບໍ່ສົ່ງວັນທີມາ = ມື້ນີ້.
   *
   * COH ເປັນ "ຍອດຢູ່ເວລາໜຶ່ງ" ບໍ່ແມ່ນປະຫວັດ, ສະນັ້ນ filter ຈຶ່ງເປັນວັນທີດຽວ
   * ບໍ່ແມ່ນຊ່ວງ. ເງິນສົດ / ທະນາຄານ / AP-AR ອ່ານຕາມມື້ການຄ້ານັ້ນ, ສ່ວນ ຄຳ ແລະ
   * Advance ເປັນຍອດສະສົມ ຈຶ່ງອ່ານເຖິງວັນທີນັ້ນ.
   *
   * ວັນທີທີ່ບໍ່ເຄີຍເປີດເປັນມື້ການຄ້າ ຍັງອ່ານໄດ້: ມື້ນັ້ນບໍ່ມີການເຄື່ອນໄຫວ
   * ແຕ່ຍອດເງິນສົດ/ທະນາຄານ ຍັງເປັນຍອດຍົກມາ ບໍ່ແມ່ນ 0.
   */
  async coh(asOfDate?: string) {
    const cleanDate = typeof asOfDate === 'string' && asOfDate.trim() !== '' ? asOfDate.trim() : undefined;
    const day = cleanDate
      ? await this.prisma.businessDay.findUnique({ where: { date: new Date(`${cleanDate}T00:00:00.000Z`) } })
      : await this.businessDay.current();
    const asOf = cleanDate
      ? new Date(`${cleanDate}T00:00:00.000Z`)
      : (day?.date ?? BusinessDayService.toDateOnly());

    const [cashBalances, openWalletTotals, bankBalances, apAr, goldSummary, wacPosition, advanceNet] =
      await Promise.all([
        this.cash.cashBalances(asOf),
        this.cash.openShiftWalletTotals(asOf),
        this.cash.bankBalances(asOf),
        // ມື້ທີ່ບໍ່ເຄີຍເປີດ: ສົ່ງ id ທີ່ບໍ່ກົງກັບແຖວໃດ ແລ້ວໄດ້ຍອດ 0 ຜ່ານເສັ້ນທາງດຽວກັນ.
        this.cashApAr(day ?? { id: '—', date: asOf }),
        this.goldApArSummary(asOf),
        this.stockLedger.currentWac(this.prisma, asOf),
        this.advance.netByCurrency(this.prisma, asOf),
      ]);

    const cashByCurrency = new Map(
      cashBalances.map((b) => [
        b.currency,
        dec(b.balance).plus(openWalletTotals[b.currency] ?? dec(0)),
      ]),
    );

    const bankAccounts = Array.from(
      new Map(
        bankBalances.map((b) => [
          b.bankAccountId,
          { id: b.bankAccountId, code: b.bankCode, nameLo: b.bankNameLo },
        ]),
      ).values(),
    );

    const bankByCurrency = (code: string, currency: Currency): Decimal => {
      const row = bankBalances.find((b) => b.bankCode === code && b.currency === currency);
      return dec(row?.actual ?? 0);
    };

    const otherBanksByCurrency = (currency: Currency): Decimal => {
      return bankBalances
        .filter((b) => b.bankCode !== 'BCEL' && b.bankCode !== 'LDB' && b.currency === currency)
        .reduce((sum, b) => sum.plus(dec(b.actual ?? 0)), dec(0));
    };

    const bankTotalForCurrency = (currency: Currency): Decimal => {
      return bankBalances
        .filter((b) => b.currency === currency)
        .reduce((sum, b) => sum.plus(dec(b.actual ?? 0)), dec(0));
    };

    const banksForCurrency = (currency: Currency) => {
      return bankAccounts.map((acc) => {
        const row = bankBalances.find((b) => b.bankAccountId === acc.id && b.currency === currency);
        return {
          bankAccountId: acc.id,
          bankCode: acc.code,
          bankNameLo: acc.nameLo,
          amount: dec(row?.actual ?? 0).toFixed(),
        };
      });
    };

    const apArFor = (side: 'AP' | 'AR', currency: Currency): Decimal => {
      const row = apAr.find((r) => r.side === side && r.currency === currency);
      return dec(row?.net ?? 0);
    };

    const cash = CURRENCIES.map((currency) => {
      const bcel = bankByCurrency('BCEL', currency);
      const ldb = bankByCurrency('LDB', currency);
      const other = otherBanksByCurrency(currency);
      const bankTotal = bankTotalForCurrency(currency);
      const banks = banksForCurrency(currency);
      const ap = apArFor('AP', currency);
      const ar = apArFor('AR', currency);
      const advance = advanceNet[currency] ?? dec(0);
      const cashAmount = cashByCurrency.get(currency) ?? dec(0);

      return {
        currency,
        cash: cashAmount.toFixed(),
        bcel: bcel.toFixed(),
        ldb: ldb.toFixed(),
        otherBank: other.toFixed(),
        bankTotal: bankTotal.toFixed(),
        banks,
        ap: ap.toFixed(),
        ar: ar.toFixed(),
        advance: advance.toFixed(),
        // TOR §3.7: COH Cash = Cash + banks − AP + AR − Advance
        coh: cashOnHand({
          cash: cashAmount,
          bcel,
          ldb,
          otherBank: other,
          ap,
          ar,
          advance,
        }).toFixed(),
      };
    });

    const goldAp = dec(goldSummary.find((s) => s.side === 'AP')?.totalG ?? 0);
    const goldAr = dec(goldSummary.find((s) => s.side === 'AR')?.totalG ?? 0);
    const gold = goldOnHand({
      newG: wacPosition.newPosition.weightG,
      oldG: wacPosition.oldPosition.weightG,
      apG: goldAp,
      arG: goldAr,
    });

    return {
      cash,
      gold: {
        newG: wacPosition.newPosition.weightG.toFixed(),
        oldG: wacPosition.oldPosition.weightG.toFixed(),
        apG: goldAp.toFixed(),
        arG: goldAr.toFixed(),
        cohG: gold.weightG.toFixed(),
        cohBaht: gold.baht.toFixed(),
      },
      bankAccounts,
    };
  }

  /* ---------------------------------------------------------------- *
   * §3.7 — Wealth
   * ---------------------------------------------------------------- */

  /**
   * TOR §3.7 — Module Wealth (ຕາມສູດ Excel):
   *
   *   1. ລວມຍອດເງິນສົດ + ທະນາຄານ (BCEL, LDB, ທະນາຄານອື່ນ) ຕາມແຕ່ລະສະກຸນເງິນ
   *   2. ແປງເປັນ LAK ດ້ວຍອັດຕາແລກປ່ຽນ "ຂາຍ" (THB Sell / USD Sell)
   *   3. ທຽບເງິນລວມເປັນຄຳ: ບາດ = ລວມ LAK / ລາຄາຂາຍ 1 ບາດ (ຮູບປະພັນ), ກຣາມ = ບາດ × 15
   *   4. ບວກນ້ຳໜັກຄຳໃນສາງ (ຄຳໃໝ່ + ຄຳເກົ່າ) = Wealth ລວມທັງໝົດ (g)
   */
  async wealth(asOfDate?: string) {
    const cleanDate =
      typeof asOfDate === 'string' && asOfDate.trim() !== '' ? asOfDate.trim() : undefined;
    const [coh, context] = await Promise.all([
      this.coh(cleanDate),
      this.pricingContext.load(cleanDate),
    ]);

    const thbSellRate = dec(context.rates.thbSellRate.toFixed());
    const usdSellRate = dec(context.rates.usdSellRate.toFixed());
    const price1Baht = dec(context.snapshot.price1Baht.toFixed());

    const rowFor = (currency: Currency) => coh.cash.find((c) => c.currency === currency);
    const lakRow = rowFor('LAK');
    const thbRow = rowFor('THB');
    const usdRow = rowFor('USD');

    const summarizeChannel = (lakRaw: string, thbRaw: string, usdRaw: string) => {
      const lak = dec(lakRaw);
      const thb = dec(thbRaw);
      const usd = dec(usdRaw);
      const totalInLak = lak.plus(thb.mul(thbSellRate)).plus(usd.mul(usdSellRate));
      return {
        lak: lak.toFixed(),
        thb: thb.toFixed(),
        usd: usd.toFixed(),
        totalInLak: totalInLak.toFixed(),
      };
    };

    const channels = [
      {
        key: 'CASH',
        labelLo: 'ສົດ',
        ...summarizeChannel(lakRow?.cash ?? '0', thbRow?.cash ?? '0', usdRow?.cash ?? '0'),
      },
      {
        key: 'BCEL',
        labelLo: 'BCEL',
        ...summarizeChannel(lakRow?.bcel ?? '0', thbRow?.bcel ?? '0', usdRow?.bcel ?? '0'),
      },
      {
        key: 'LDB',
        labelLo: 'LDB',
        ...summarizeChannel(lakRow?.ldb ?? '0', thbRow?.ldb ?? '0', usdRow?.ldb ?? '0'),
      },
      {
        key: 'OTHER_BANK',
        labelLo: 'ທະນາຄານອື່ນ',
        ...summarizeChannel(
          lakRow?.otherBank ?? '0',
          thbRow?.otherBank ?? '0',
          usdRow?.otherBank ?? '0',
        ),
      },
    ];

    const banks = coh.bankAccounts.map((acc) => {
      const pick = (row: typeof lakRow) =>
        row?.banks.find((b) => b.bankAccountId === acc.id)?.amount ?? '0';
      return {
        bankAccountId: acc.id,
        bankCode: acc.code,
        bankNameLo: acc.nameLo,
        ...summarizeChannel(pick(lakRow), pick(thbRow), pick(usdRow)),
      };
    });

    const totalLak = dec(lakRow?.cash ?? 0).plus(dec(lakRow?.bankTotal ?? 0));
    const totalThb = dec(thbRow?.cash ?? 0).plus(dec(thbRow?.bankTotal ?? 0));
    const totalUsd = dec(usdRow?.cash ?? 0).plus(dec(usdRow?.bankTotal ?? 0));
    const newGoldG = dec(coh.gold.newG);
    const oldGoldG = dec(coh.gold.oldG);

    const wealth = calculateWealth({
      totalLak,
      totalThb,
      totalUsd,
      thbSellRate,
      usdSellRate,
      price1Baht,
      newGoldG,
      oldGoldG,
    });

    const thbInLak = totalThb.mul(thbSellRate);
    const usdInLak = totalUsd.mul(usdSellRate);

    return {
      asOf: cleanDate ?? null,
      totalLak: totalLak.toFixed(),
      totalThb: totalThb.toFixed(),
      totalUsd: totalUsd.toFixed(),
      thbSellRate: context.rates.thbSellRate.toFixed(),
      usdSellRate: context.rates.usdSellRate.toFixed(),
      thbBuybackRate: context.rates.thbBuybackRate.toFixed(),
      usdBuybackRate: context.rates.usdBuybackRate.toFixed(),
      thbInLak: thbInLak.toFixed(),
      usdInLak: usdInLak.toFixed(),
      price1Baht: context.snapshot.price1Baht.toFixed(),
      grandTotalLak: wealth.totalLak.toFixed(),
      cashBaht: wealth.cashBaht.toFixed(),
      cashWeightG: wealth.cashWeightG.toFixed(),
      newGoldG: newGoldG.toFixed(),
      oldGoldG: oldGoldG.toFixed(),
      stockGoldG: wealth.stockGoldG.toFixed(),
      weightG: wealth.weightG.toFixed(),
      baht: wealth.baht.toFixed(),
      channels,
      banks,
    };
  }

  /**
   * Wealth ລາຍວັນ — 30 ມື້ການຄ້າລ່າສຸດ (TOR §3.7 ຕາມທີ່ລູກຄ້າແຈ້ງ).
   *
   *   ຍອດຄຳຍົກມາ (g) = ຍອດຕົ້ນມື້ ຂອງ ສາງຄຳເກົ່າ + ສາງຄຳໃໝ່
   *   ຍອດຄຳສຸດທິ (g) = ຍອດທ້າຍມື້ ຂອງ ສອງສາງ
   *   ສ່ວນຕ່າງ (g)    = ຍົກມາ − ສຸດທິ
   *
   * ອ່ານຈາກຕາຕະລາງຍອດລາຍວັນທີ່ມີຢູ່ແລ້ວ (ຕໍ່ມື້ການຄ້າ ຕໍ່ປະເພດຄຳ / ຕໍ່ SKU)
   * ບໍ່ແມ່ນໄລ່ຄືນຈາກ ledger ທັງໝົດ — ຕົວເລກຈຶ່ງກົງກັບທີ່ໜ້າສາງສະແດງ.
   * ສາງຄຳໃໝ່ ເກັບຍອດຕົ້ນມື້ເປັນຈຳນວນ, ສະນັ້ນຄູນດ້ວຍນ້ຳໜັກ SKU ກ່ອນ.
   */
  async wealthHistory(limit = 30) {
    const days = await this.prisma.businessDay.findMany({
      orderBy: { date: 'desc' },
      take: Math.min(limit, 180),
      select: { id: true, date: true },
    });
    if (days.length === 0) return [];

    const dayIds = days.map((d) => d.id);
    const [oldRows, newRows] = await Promise.all([
      this.prisma.stockOldTypeBalance.findMany({
        where: {
          businessDayId: { in: dayIds },
          goldType: { isStockType: true, deletedAt: null },
        },
        select: { businessDayId: true, openingWeightG: true, closingWeightG: true },
      }),
      this.prisma.stockNewSkuBalance.findMany({
        where: { businessDayId: { in: dayIds } },
        select: {
          businessDayId: true, openingQty: true, totalWeightG: true,
          goldSku: { select: { weightG: true } },
        },
      }),
    ]);

    const opening = new Map<string, Decimal>();
    const closing = new Map<string, Decimal>();
    const add = (map: Map<string, Decimal>, key: string, value: Decimal) =>
      map.set(key, (map.get(key) ?? dec(0)).plus(value));

    for (const row of oldRows) {
      add(opening, row.businessDayId, dec(row.openingWeightG.toFixed()));
      add(closing, row.businessDayId, dec(row.closingWeightG.toFixed()));
    }
    for (const row of newRows) {
      add(opening, row.businessDayId, dec(row.goldSku.weightG.toFixed()).mul(row.openingQty));
      add(closing, row.businessDayId, dec(row.totalWeightG.toFixed()));
    }

    return days.map((day) => {
      const broughtForwardG = opening.get(day.id) ?? dec(0);
      const netG = closing.get(day.id) ?? dec(0);
      return {
        businessDayId: day.id,
        date: day.date,
        broughtForwardG: broughtForwardG.toFixed(),
        netG: netG.toFixed(),
        differenceG: broughtForwardG.minus(netG).toFixed(),
      };
    });
  }
}
