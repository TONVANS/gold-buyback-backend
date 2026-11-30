import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, type ApArSide, type Currency, type IncomeExpenseKind } from '@prisma/client';
import { dec, netCashApAr, partnerBalance, type CashApArReason, type Decimal } from '@kpv/domain';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../common/services/audit.service';
import { HistoryRangeService } from '../../common/services/history-range.service';
import { CodeGeneratorService } from '../../common/services/code-generator.service';
import type { HistoryRangeDto } from '../../common/dto/history-range.dto';
import { BusinessDayService } from '../../common/services/business-day.service';
import { ApArPostingService } from '../../common/services/apar-posting.service';
import { CashService } from '../cash/cash.service';
import type { AuthenticatedUser } from '../../common/decorators/current-user.decorator';
import type {
  ApArCashHistoryDto,
  ConsignmentListDto,
  CreateApArCashCategoryDto,
  CreateApArCashEntryDto,
  CreateBankAccountDto,
  CreateConsignmentDto,
  CreateIncomeExpenseCategoryDto,
  CreateIncomeExpenseDto,
  UpdateIncomeExpenseDto,
  IncomeExpenseSummaryDto,
  SettleApArCashDto,
} from './dto/finance.dto';

const D = (value: Decimal) => new Prisma.Decimal(value.toFixed());
const toDec = (value: Prisma.Decimal | null | undefined) => dec(value?.toFixed() ?? 0);
const CURRENCIES: Currency[] = ['LAK', 'THB', 'USD'];

/**
 * ບັນຊີທີ່ລາຍງານ COH / ຄວາມຮັ່ງມີ ຊອກດ້ວຍ code (`ledger.service.ts`) —
 * ຊື່ແກ້ໄດ້ ແຕ່ລຶບ ຫຼື ປິດບໍ່ໄດ້, ບໍ່ດັ່ງນັ້ນເງິນຝາກຂອງບັນຊີນັ້ນຫຼຸດອອກຈາກ
 * ລາຍງານໄປເລີຍ ໂດຍຍອດຍັງຢູ່ໃນຖານຂໍ້ມູນ.
 */
const SYSTEM_BANK_CODES = ['BCEL', 'LDB', 'OTHER_BANK'];

/**
 * The modules the updated TOR added to §3.7 and §9:
 *
 *   ລາຍການ Bank            — banks the shop maintains itself
 *   ເພີ້ມລາຍການຮັບຈ່າຍ      — income/expense categories
 *   ຈັດການລາຍຮັບລາຍຈ່າຍ    — the postings themselves
 *   ຝາກສິນຄ້າ              — customer gold held for safekeeping
 *   ລາຍການ AP-AR (Cash)    — AP/AR categories
 *   AP (Cash) / AR (Cash)  — manual entries with a Supplier, and settlement
 */
@Injectable()
export class FinanceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly businessDay: BusinessDayService,
    private readonly apar: ApArPostingService,
    private readonly range: HistoryRangeService,
    private readonly codes: CodeGeneratorService,
    private readonly cash: CashService,
  ) {}

  /* ---------------------------------------------------------------- *
   * §3.7 — Module ລາຍການ Bank
   * ---------------------------------------------------------------- */

  /**
   * ຊື່ຊ້ຳໃນລາຍການເລືອກ = ເລືອກຜິດແຖວ ແລ້ວຍອດໄປຜິດບ່ອນ.
   *
   * `scope` ຕ່າງກັນຕາມຕາຕະລາງ: ສ່ວນໃຫຍ່ລຶບແບບ soft (`deletedAt`) ແຕ່ບັນຊີ
   * ທະນາຄານບໍ່ມີຖັນນັ້ນ ຈຶ່ງກວດທຸກແຖວ.
   */
  private async assertNameFree(
    model: { findFirst(args: unknown): Promise<unknown> },
    nameLo: string,
    labelLo: string,
    scope: Record<string, unknown> = { deletedAt: null },
  ): Promise<void> {
    const existing = await model.findFirst({
      where: { nameLo: { equals: nameLo.trim(), mode: 'insensitive' }, ...scope },
      select: { id: true },
    });
    if (existing) throw new ConflictException(`${labelLo} "${nameLo.trim()}" ມີຢູ່ແລ້ວ`);
  }

  async createBankAccount(dto: CreateBankAccountDto, user: AuthenticatedUser) {
    await this.assertNameFree(this.prisma.bankAccount as never, dto.nameLo, 'ບັນຊີທະນາຄານ', {});
    const max = await this.prisma.bankAccount.aggregate({ _max: { sortOrder: true } });
    const code = await this.codes.nextFor('BANK', this.prisma.bankAccount);
    const created = await this.prisma.bankAccount.create({
      data: {
        code,
        nameLo: dto.nameLo.trim(),
        sortOrder: (max._max.sortOrder ?? 0) + 1,
      },
    });
    await this.audit.record({
      actorId: user.id, action: 'CREATE', entity: 'BankAccount', entityId: created.id,
      after: created, summary: `ເພີ່ມທະນາຄານ ${created.nameLo}`,
    });
    return created;
  }

  /* ---------------------------------------------------------------- *
   * §3.7 — ເພີ້ມລາຍການຮັບຈ່າຍ / ຈັດການລາຍຮັບລາຍຈ່າຍ
   * ---------------------------------------------------------------- */

  async listIncomeExpenseCategories(kind?: IncomeExpenseKind, withActor = false) {
    const rows = await this.prisma.incomeExpenseCategory.findMany({
      where: { deletedAt: null, isActive: true, ...(kind ? { kind } : {}) },
      orderBy: [{ kind: 'asc' }, { sortOrder: 'asc' }],
    });
    return withActor
      ? this.audit.withCreatorsFromAudit('IncomeExpenseCategory', rows)
      : rows;
  }

  async createIncomeExpenseCategory(
    dto: CreateIncomeExpenseCategoryDto,
    user: AuthenticatedUser,
  ) {
    const max = await this.prisma.incomeExpenseCategory.aggregate({ _max: { sortOrder: true } });
    await this.assertNameFree(this.prisma.incomeExpenseCategory, dto.nameLo, 'ໝວດຮັບຈ່າຍ');
    const code = await this.codes.nextFor('INCOME_EXPENSE_CATEGORY', this.prisma.incomeExpenseCategory);
    const created = await this.prisma.incomeExpenseCategory.create({
      data: {
        code,
        nameLo: dto.nameLo.trim(),
        kind: dto.kind,
        sortOrder: (max._max.sortOrder ?? 0) + 1,
      },
    });
    await this.audit.record({
      actorId: user.id, action: 'CREATE', entity: 'IncomeExpenseCategory', entityId: created.id,
      after: created, summary: `ເພີ່ມລາຍການ${dto.kind === 'INCOME' ? 'ຮັບ' : 'ຈ່າຍ'} ${created.nameLo}`,
    });
    return created;
  }

  /**
   * Post a ລາຍຮັບ / ລາຍຈ່າຍ.
   *
   * It writes through to CashTransaction or BankTransaction rather than
   * keeping its own balance, so Module Cash and Module Bank remain the single
   * source of truth and this table stays a pure classification layer.
   */
  async createIncomeExpense(dto: CreateIncomeExpenseDto, user: AuthenticatedUser) {
    // A single expense may be settled part in cash and part by transfer, in
    // more than one currency; each leg is its own row so Module Cash and
    // Module Bank each show what actually moved through them.
    const legs = dto.payments?.length
      ? dto.payments
      : dto.method && dto.currency && dto.amount
        ? [{ method: dto.method, bankAccountId: dto.bankAccountId, currency: dto.currency, amount: dto.amount }]
        : [];

    if (legs.length === 0) {
      throw new BadRequestException('ຕ້ອງມີລາຍການຈ່າຍ/ຮັບຢ່າງໜ້ອຍ 1 ລາຍການ');
    }

    const resolved = legs.map((leg) => {
      const amount = dec(leg.amount);
      if (!amount.isFinite() || amount.lte(0)) {
        throw new BadRequestException('ຈຳນວນເງິນຕ້ອງໃຫຍ່ກວ່າ 0');
      }
      if (leg.method === 'BANK' && !leg.bankAccountId) {
        throw new BadRequestException('ກະລຸນາເລືອກທະນາຄານ');
      }
      return { ...leg, amount };
    });

    const category = await this.prisma.incomeExpenseCategory.findFirst({
      where: { id: dto.categoryId, deletedAt: null },
    });
    if (!category) throw new NotFoundException('ບໍ່ພົບລາຍການຮັບຈ່າຍ');

    const day = await this.businessDay.current();
    const isIncome = category.kind === 'INCOME';

    if (category.kind === 'EXPENSE') {
      const [cashBalances, bankBalances] = await Promise.all([
        this.cash.cashBalances(),
        this.cash.bankBalances(),
      ]);

      const cashRequested = new Map<Currency, Decimal>();
      const bankRequested = new Map<string, Decimal>();

      for (const leg of resolved) {
        if (leg.method === 'CASH') {
          const prev = cashRequested.get(leg.currency) ?? dec(0);
          cashRequested.set(leg.currency, prev.plus(leg.amount));
        } else if (leg.method === 'BANK' && leg.bankAccountId) {
          const key = `${leg.bankAccountId}:${leg.currency}`;
          const prev = bankRequested.get(key) ?? dec(0);
          bankRequested.set(key, prev.plus(leg.amount));
        }
      }

      for (const [currency, reqAmount] of cashRequested) {
        const bal = cashBalances.find((b) => b.currency === currency);
        const currentBal = dec(bal?.balance ?? '0');
        if (reqAmount.gt(currentBal)) {
          throw new BadRequestException(
            `ເງິນສົດ ${currency} ໃນຮ້ານ (Module Cash) ບໍ່ພໍສຳລັບລາຍຈ່າຍ (ມີ ${currentBal.toFixed()} ${currency}, ຕ້ອງການຈ່າຍ ${reqAmount.toFixed()} ${currency})`,
          );
        }
      }

      for (const [key, reqAmount] of bankRequested) {
        const [bankAccountId, currency] = key.split(':') as [string, Currency];
        const bal = bankBalances.find(
          (b) => b.bankAccountId === bankAccountId && b.currency === currency,
        );
        const currentBal = dec(bal?.actual ?? '0');
        const bankName = bal?.bankNameLo ?? 'ທະນາຄານ';
        if (reqAmount.gt(currentBal)) {
          throw new BadRequestException(
            `ຍອດເງິນ ${currency} ໃນບັນຊີ ${bankName} (Module Bank) ບໍ່ພໍສຳລັບລາຍຈ່າຍ (ມີ ${currentBal.toFixed()} ${currency}, ຕ້ອງການຈ່າຍ ${reqAmount.toFixed()} ${currency})`,
          );
        }
      }
    }

    return this.prisma.$transaction(async (tx) => {
      const rows = [];

      for (const leg of resolved) {
        const created = await tx.incomeExpenseTransaction.create({
          data: {
            code: await this.nextCode(tx, 'incomeExpenseTransaction', 'IE'),
            businessDayId: day.id,
            categoryId: dto.categoryId,
            kind: category.kind,
            method: leg.method,
            bankAccountId: leg.bankAccountId ?? null,
            currency: leg.currency,
            amount: D(leg.amount),
            note: dto.note ?? null,
            createdById: user.id,
          },
          include: { category: true, bankAccount: true },
        });
        rows.push(created);

        if (leg.method === 'CASH') {
          await tx.cashTransaction.create({
            data: {
              businessDayId: day.id,
              type: isIncome ? 'OTHER_INCOME' : 'OTHER_EXPENSE',
              currency: leg.currency,
              amount: D(leg.amount),
              refType: 'IncomeExpenseTransaction',
              refId: created.id,
              note: `${category.nameLo}${dto.note ? ` — ${dto.note}` : ''}`,
              createdById: user.id,
            },
          });
        } else {
          await tx.bankTransaction.create({
            data: {
              businessDayId: day.id,
              bankAccountId: leg.bankAccountId!,
              type: isIncome ? 'INCOME' : 'EXPENSE',
              currency: leg.currency,
              amount: D(leg.amount),
              refType: 'IncomeExpenseTransaction',
              refId: created.id,
              note: `${category.nameLo}${dto.note ? ` — ${dto.note}` : ''}`,
              createdById: user.id,
            },
          });
        }

        await this.audit.record(
          {
            actorId: user.id, action: 'CREATE', entity: 'IncomeExpenseTransaction',
            entityId: created.id,
            after: { category: category.nameLo, currency: leg.currency, amount: leg.amount.toFixed() },
            summary: `${isIncome ? 'ລາຍຮັບ' : 'ລາຍຈ່າຍ'} ${category.nameLo} ${leg.amount.toFixed(0)} ${leg.currency}`,
          },
          tx,
        );
      }

      // One leg still returns the row itself, so existing callers are unaffected.
      return rows.length === 1 ? rows[0] : rows;
    });
  }

  async incomeExpenseHistory(
    kind: IncomeExpenseKind | undefined,
    query: HistoryRangeDto,
    user?: AuthenticatedUser,
  ) {
    const range = this.range.resolve(query, user);
    const where = {
      deletedAt: null,
      createdAt: HistoryRangeService.window(range),
      ...(kind ? { kind } : {}),
    };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.incomeExpenseTransaction.findMany({
        where,
        include: { category: true, bankAccount: true },
        orderBy: { createdAt: 'desc' },
        skip: range.skip,
        take: range.take,
      }),
      this.prisma.incomeExpenseTransaction.count({ where }),
    ]);
    // ຜູ້ບັນທຶກ — ລູກຄ້າຂໍໃຫ້ເຫັນທຸກ Module ທີ່ມີການລົງລາຍການ.
    return this.range.page(await this.audit.withCreatorNames(rows), total, range);
  }

  async incomeExpenseDailySummary(
    query: IncomeExpenseSummaryDto,
    user?: AuthenticatedUser,
  ) {
    if (query.date) {
      if (!query.from_date && !query.fromDate) query.from_date = query.date;
      if (!query.to_date && !query.toDate) query.to_date = query.date;
    }
    const range = this.range.resolve(query, user);
    const where = {
      deletedAt: null,
      createdAt: HistoryRangeService.window(range),
    };

    const [byKindAndCurrency, byMethodKindCurrency, totalTransactions] =
      await Promise.all([
        this.prisma.incomeExpenseTransaction.groupBy({
          by: ['kind', 'currency'],
          where,
          _sum: { amount: true },
          _count: { _all: true },
        }),
        this.prisma.incomeExpenseTransaction.groupBy({
          by: ['method', 'kind', 'currency'],
          where,
          _sum: { amount: true },
          _count: { _all: true },
        }),
        this.prisma.incomeExpenseTransaction.count({ where }),
      ]);

    let totalIncomeCount = 0;
    let totalExpenseCount = 0;

    const currencies = CURRENCIES.map((currency) => {
      const incRow = byKindAndCurrency.find(
        (r) => r.currency === currency && r.kind === 'INCOME',
      );
      const expRow = byKindAndCurrency.find(
        (r) => r.currency === currency && r.kind === 'EXPENSE',
      );
      const incomeDec = toDec(incRow?._sum.amount);
      const expenseDec = toDec(expRow?._sum.amount);
      const netDec = incomeDec.minus(expenseDec);
      const incomeCount = incRow?._count._all ?? 0;
      const expenseCount = expRow?._count._all ?? 0;
      totalIncomeCount += incomeCount;
      totalExpenseCount += expenseCount;

      return {
        currency,
        income: incomeDec.toFixed(),
        expense: expenseDec.toFixed(),
        net: netDec.toFixed(),
        incomeCount,
        expenseCount,
      };
    });

    const byMethod = (['CASH', 'BANK'] as const).map((method) => {
      const methodCurrencies = CURRENCIES.map((currency) => {
        const incRow = byMethodKindCurrency.find(
          (r) =>
            r.method === method &&
            r.currency === currency &&
            r.kind === 'INCOME',
        );
        const expRow = byMethodKindCurrency.find(
          (r) =>
            r.method === method &&
            r.currency === currency &&
            r.kind === 'EXPENSE',
        );
        const incomeDec = toDec(incRow?._sum.amount);
        const expenseDec = toDec(expRow?._sum.amount);
        const netDec = incomeDec.minus(expenseDec);

        return {
          currency,
          income: incomeDec.toFixed(),
          expense: expenseDec.toFixed(),
          net: netDec.toFixed(),
          incomeCount: incRow?._count._all ?? 0,
          expenseCount: expRow?._count._all ?? 0,
        };
      });

      return {
        method,
        currencies: methodCurrencies,
      };
    });

    const byCurrency = Object.fromEntries(
      currencies.map((c) => [c.currency, c]),
    ) as Record<Currency, (typeof currencies)[number]>;

    return {
      date: range.fromDate === range.toDate ? range.fromDate : undefined,
      fromDate: range.fromDate,
      toDate: range.toDate,
      totalTransactions,
      totalIncomeCount,
      totalExpenseCount,
      currencies,
      byCurrency,
      byMethod,
    };
  }

  async updateIncomeExpense(
    id: string,
    dto: UpdateIncomeExpenseDto,
    user: AuthenticatedUser,
  ) {
    const before = await this.prisma.incomeExpenseTransaction.findFirst({
      where: { id, deletedAt: null },
      include: { category: true, bankAccount: true },
    });
    if (!before) throw new NotFoundException('ບໍ່ພົບລາຍການຮັບຈ່າຍ');

    let category = before.category;
    if (dto.categoryId && dto.categoryId !== before.categoryId) {
      const found = await this.prisma.incomeExpenseCategory.findFirst({
        where: { id: dto.categoryId, deletedAt: null },
      });
      if (!found) throw new NotFoundException('ບໍ່ພົບລາຍການຮັບຈ່າຍ');
      category = found;
    }

    const method = dto.method ?? before.method;
    const bankAccountId =
      method === 'BANK'
        ? dto.bankAccountId !== undefined
          ? dto.bankAccountId
          : before.bankAccountId
        : null;

    if (method === 'BANK' && !bankAccountId) {
      throw new BadRequestException('ກະລຸນາເລືອກທະນາຄານ');
    }
    if (bankAccountId) {
      const bank = await this.prisma.bankAccount.findFirst({
        where: { id: bankAccountId },
      });
      if (!bank) throw new NotFoundException('ບໍ່ພົບທະນາຄານ');
    }

    const currency = dto.currency ?? before.currency;
    const amount = dto.amount !== undefined ? dec(dto.amount) : dec(before.amount);
    if (!amount.isFinite() || amount.lte(0)) {
      throw new BadRequestException('ຈຳນວນເງິນຕ້ອງໃຫຍ່ກວ່າ 0');
    }

    const note = dto.note !== undefined ? dto.note : before.note;
    const kind = category.kind;
    const isIncome = kind === 'INCOME';

    if (category.kind === 'EXPENSE') {
      const [cashBalances, bankBalances] = await Promise.all([
        this.cash.cashBalances(),
        this.cash.bankBalances(),
      ]);

      if (method === 'CASH') {
        const bal = cashBalances.find((b) => b.currency === currency);
        let available = dec(bal?.balance ?? '0');
        if (before.kind === 'EXPENSE' && before.method === 'CASH' && before.currency === currency) {
          available = available.plus(dec(before.amount));
        }
        if (amount.gt(available)) {
          throw new BadRequestException(
            `ເງິນສົດ ${currency} ໃນຮ້ານ (Module Cash) ບໍ່ພໍສຳລັບລາຍຈ່າຍ (ມີ ${available.toFixed()} ${currency}, ຕ້ອງການຈ່າຍ ${amount.toFixed()} ${currency})`,
          );
        }
      } else if (method === 'BANK' && bankAccountId) {
        const bal = bankBalances.find(
          (b) => b.bankAccountId === bankAccountId && b.currency === currency,
        );
        let available = dec(bal?.actual ?? '0');
        const bankName = bal?.bankNameLo ?? 'ທະນາຄານ';
        if (
          before.kind === 'EXPENSE' &&
          before.method === 'BANK' &&
          before.bankAccountId === bankAccountId &&
          before.currency === currency
        ) {
          available = available.plus(dec(before.amount));
        }
        if (amount.gt(available)) {
          throw new BadRequestException(
            `ຍອດເງິນ ${currency} ໃນບັນຊີ ${bankName} (Module Bank) ບໍ່ພໍສຳລັບລາຍຈ່າຍ (ມີ ${available.toFixed()} ${currency}, ຕ້ອງການຈ່າຍ ${amount.toFixed()} ${currency})`,
          );
        }
      }
    }

    return this.prisma.$transaction(async (tx) => {
      const after = await tx.incomeExpenseTransaction.update({
        where: { id },
        data: {
          categoryId: category.id,
          kind,
          method,
          bankAccountId,
          currency,
          amount: D(amount),
          note,
        },
        include: { category: true, bankAccount: true },
      });

      // Synchronize associated CashTransaction / BankTransaction
      if (before.method === 'CASH') {
        if (method === 'CASH') {
          await tx.cashTransaction.updateMany({
            where: { refType: 'IncomeExpenseTransaction', refId: id, deletedAt: null },
            data: {
              type: isIncome ? 'OTHER_INCOME' : 'OTHER_EXPENSE',
              currency,
              amount: D(amount),
              note: `${category.nameLo}${note ? ` — ${note}` : ''}`,
            },
          });
        } else {
          await tx.cashTransaction.updateMany({
            where: { refType: 'IncomeExpenseTransaction', refId: id, deletedAt: null },
            data: { deletedAt: new Date(), deletedById: user.id },
          });
          await tx.bankTransaction.create({
            data: {
              businessDayId: before.businessDayId,
              bankAccountId: bankAccountId!,
              type: isIncome ? 'INCOME' : 'EXPENSE',
              currency,
              amount: D(amount),
              refType: 'IncomeExpenseTransaction',
              refId: id,
              note: `${category.nameLo}${note ? ` — ${note}` : ''}`,
              createdById: user.id,
            },
          });
        }
      } else {
        if (method === 'BANK') {
          await tx.bankTransaction.updateMany({
            where: { refType: 'IncomeExpenseTransaction', refId: id, deletedAt: null },
            data: {
              bankAccountId: bankAccountId!,
              type: isIncome ? 'INCOME' : 'EXPENSE',
              currency,
              amount: D(amount),
              note: `${category.nameLo}${note ? ` — ${note}` : ''}`,
            },
          });
        } else {
          await tx.bankTransaction.updateMany({
            where: { refType: 'IncomeExpenseTransaction', refId: id, deletedAt: null },
            data: { deletedAt: new Date(), deletedById: user.id },
          });
          await tx.cashTransaction.create({
            data: {
              businessDayId: before.businessDayId,
              type: isIncome ? 'OTHER_INCOME' : 'OTHER_EXPENSE',
              currency,
              amount: D(amount),
              refType: 'IncomeExpenseTransaction',
              refId: id,
              note: `${category.nameLo}${note ? ` — ${note}` : ''}`,
              createdById: user.id,
            },
          });
        }
      }

      await this.audit.record(
        {
          actorId: user.id,
          action: 'UPDATE',
          entity: 'IncomeExpenseTransaction',
          entityId: id,
          before: {
            category: before.category.nameLo,
            kind: before.kind,
            method: before.method,
            bankAccountId: before.bankAccountId,
            currency: before.currency,
            amount: dec(before.amount).toFixed(),
            note: before.note,
          },
          after: {
            category: category.nameLo,
            kind,
            method,
            bankAccountId,
            currency,
            amount: amount.toFixed(),
            note,
          },
          summary: `ແກ້ໄຂ${isIncome ? 'ລາຍຮັບ' : 'ລາຍຈ່າຍ'} ${category.nameLo} ${amount.toFixed(0)} ${currency}`,
        },
        tx,
      );

      return after;
    });
  }

  async deleteIncomeExpense(id: string, user: AuthenticatedUser) {
    const before = await this.prisma.incomeExpenseTransaction.findFirst({
      where: { id, deletedAt: null },
      include: { category: true, bankAccount: true },
    });
    if (!before) throw new NotFoundException('ບໍ່ພົບລາຍການຮັບຈ່າຍ');

    if (before.kind === 'INCOME') {
      await this.cash.assertSufficientFunds(
        [
          {
            method: before.method,
            bankAccountId: before.bankAccountId,
            currency: before.currency,
            amount: before.amount,
          },
        ],
        'ການລຶບລາຍຮັບ (ຍອດຄົງເຫຼືອຈະຕິດລົບ)',
      );
    }

    return this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const after = await tx.incomeExpenseTransaction.update({
        where: { id },
        data: { deletedAt: now, deletedById: user.id },
      });

      await tx.cashTransaction.updateMany({
        where: { refType: 'IncomeExpenseTransaction', refId: id, deletedAt: null },
        data: { deletedAt: now, deletedById: user.id },
      });

      await tx.bankTransaction.updateMany({
        where: { refType: 'IncomeExpenseTransaction', refId: id, deletedAt: null },
        data: { deletedAt: now, deletedById: user.id },
      });

      await this.audit.record(
        {
          actorId: user.id,
          action: 'DELETE',
          entity: 'IncomeExpenseTransaction',
          entityId: id,
          before: {
            category: before.category.nameLo,
            kind: before.kind,
            method: before.method,
            bankAccountId: before.bankAccountId,
            currency: before.currency,
            amount: dec(before.amount).toFixed(),
            note: before.note,
          },
          after: { deletedAt: now.toISOString() },
          summary: `ລຶບ${before.kind === 'INCOME' ? 'ລາຍຮັບ' : 'ລາຍຈ່າຍ'} ${before.category.nameLo} ${dec(before.amount).toFixed(0)} ${before.currency}`,
        },
        tx,
      );

      return after;
    });
  }

  /* ---------------------------------------------------------------- *
   * §3.7 — Module ຝາກສິນຄ້າ
   * ---------------------------------------------------------------- */

  /**
   * Gold left with the shop for safekeeping.
   *
   * Deliberately NOT posted to Stock, WAC, COH Gold or AP/AR: the shop holds
   * it but does not own it, and mixing it into inventory would overstate what
   * the shop can sell.
   */
  async createConsignment(dto: CreateConsignmentDto, user: AuthenticatedUser) {
    if (dto.lines.length === 0) {
      throw new BadRequestException('ຕ້ອງມີລາຍການຝາກຢ່າງໜ້ອຍ 1 ລາຍການ');
    }

    const totalWeightG = dto.lines.reduce(
      (sum, line) => sum.plus(dec(line.weightG).mul(line.quantity)),
      dec(0),
    );
    const totalQuantity = dto.lines.reduce((sum, line) => sum + line.quantity, 0);

    const customer = await this.prisma.customer.upsert({
      where: { phone: dto.phone },
      update: { nameLo: dto.customerName.trim() },
      create: { phone: dto.phone, nameLo: dto.customerName.trim() },
    });

    return this.prisma.$transaction(async (tx) => {
      const created = await tx.consignment.create({
        data: {
          code: await this.nextCode(tx, 'consignment', 'CS'),
          billId: dto.billId.trim(),
          customerId: customer.id,
          customerName: dto.customerName.trim(),
          staffName: dto.staffName.trim(),
          totalWeightG: D(totalWeightG),
          totalQuantity,
          note: dto.note ?? null,
          createdById: user.id,
          lines: {
            create: dto.lines.map((line) => ({
              nameLo: line.nameLo.trim(),
              weightG: D(dec(line.weightG)),
              quantity: line.quantity,
            })),
          },
        },
        include: { lines: true, customer: true },
      });

      await this.audit.record(
        {
          actorId: user.id, action: 'CREATE', entity: 'Consignment', entityId: created.id,
          after: { code: created.code, totalWeightG: totalWeightG.toFixed() },
          summary: `ຮັບຝາກສິນຄ້າ ${created.code} — ${totalWeightG.toFixed()} g`,
        },
        tx,
      );

      return created;
    });
  }

  /** ຢືນຢັນການສົ່ງມອບຄືນ. */
  async returnConsignment(id: string, user: AuthenticatedUser) {
    const consignment = await this.prisma.consignment.findFirst({
      where: { id, deletedAt: null },
    });
    if (!consignment) throw new NotFoundException('ບໍ່ພົບລາຍການຝາກສິນຄ້າ');
    if (consignment.status === 'RETURNED') {
      throw new BadRequestException('ລາຍການນີ້ສົ່ງມອບຄືນແລ້ວ');
    }

    const updated = await this.prisma.consignment.update({
      where: { id },
      data: { status: 'RETURNED', returnedAt: new Date(), returnedById: user.id },
    });

    await this.audit.record({
      actorId: user.id, action: 'UPDATE', entity: 'Consignment', entityId: id,
      before: { status: consignment.status }, after: { status: 'RETURNED' },
      summary: `ສົ່ງມອບຄືນສິນຄ້າຝາກ ${consignment.code}`,
    });

    return updated;
  }

  async consignments(
    status: 'HELD' | 'RETURNED' | undefined,
    query: ConsignmentListDto,
    user?: AuthenticatedUser,
  ) {
    const range = this.range.resolve(query, user);
    const q = query.search?.trim();
    const searchWhere: Prisma.ConsignmentWhereInput | undefined = q
      ? {
          OR: [
            { customer: { phone: { contains: q, mode: 'insensitive' } } },
            { billId: { contains: q, mode: 'insensitive' } },
            { staffName: { contains: q, mode: 'insensitive' } },
            { code: { contains: q, mode: 'insensitive' } },
            { customerName: { contains: q, mode: 'insensitive' } },
          ],
        }
      : undefined;

    /*
     * ຄຳທີ່ຍັງຝາກຢູ່ ຕ້ອງຄ້າງຢູ່ໜ້າຈໍຈົນກວ່າຈະສົ່ງຄືນ.
     *
     * ຖ້າກອງຕາມວັນທີສ້າງຢ່າງດຽວ ລາຍການທີ່ຮັບຝາກມື້ວານຈະຫາຍໄປຈາກໜ້າຈໍພໍ
     * ຂຶ້ນມື້ໃໝ່ ທັງທີ່ຄຳຍັງຢູ່ໃນຮ້ານ — ພະນັກງານຈຶ່ງບໍ່ຮູ້ວ່າຍັງຖືຂອງໃຜຢູ່.
     * ສະນັ້ນ: ລາຍການໃນຊ່ວງວັນທີ ບວກກັບ ລາຍການທີ່ຍັງ HELD ທັງໝົດ.
     */
    const inRange = { createdAt: HistoryRangeService.window(range) };
    const stillHeld = { status: 'HELD' as const };
    const dateOrStatusWhere: Prisma.ConsignmentWhereInput = status
      ? { status, ...(status === 'HELD' ? {} : inRange) }
      : { OR: [inRange, stillHeld] };

    const andClauses: Prisma.ConsignmentWhereInput[] = [dateOrStatusWhere];
    if (searchWhere) andClauses.push(searchWhere);

    const where: Prisma.ConsignmentWhereInput = {
      deletedAt: null,
      AND: andClauses,
    };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.consignment.findMany({
        where,
        include: { lines: true, customer: true },
        orderBy: { createdAt: 'desc' },
        skip: range.skip,
        take: range.take,
      }),
      this.prisma.consignment.count({ where }),
    ]);
    // ຜູ້ບັນທຶກ — ລູກຄ້າຂໍໃຫ້ເຫັນທຸກ Module ທີ່ມີການລົງລາຍການ.
    const withActors = await this.audit.withCreatorNames(rows);

    // Totals describe the page's range, not the page: the shop wants to know
    // what it is holding over the period, not what fits on screen.
    const held = rows.filter((r) => r.status === 'HELD');
    return {
      ...this.range.page(withActors, total, range),
      totals: {
        totalWeightG: held
          .reduce((sum, r) => sum.plus(toDec(r.totalWeightG)), dec(0))
          .toFixed(),
        totalQuantity: held.reduce((sum, r) => sum + r.totalQuantity, 0),
        billCount: held.length,
      },
    };
  }

  /* ---------------------------------------------------------------- *
   * §9.1 — ລາຍການ AP-AR (Cash)
   * ---------------------------------------------------------------- */

  async listApArCategories(side?: ApArSide, withActor = false) {
    const rows = await this.prisma.apArCashCategory.findMany({
      where: {
        deletedAt: null,
        isActive: true,
        ...(side ? { OR: [{ side }, { side: null }] } : {}),
      },
      orderBy: { sortOrder: 'asc' },
    });
    return withActor ? this.audit.withCreatorsFromAudit('ApArCashCategory', rows) : rows;
  }

  async createApArCategory(dto: CreateApArCashCategoryDto, user: AuthenticatedUser) {
    const max = await this.prisma.apArCashCategory.aggregate({ _max: { sortOrder: true } });
    await this.assertNameFree(this.prisma.apArCashCategory as never, dto.nameLo, 'ປະເພດລາຍການ AP-AR');
    const code = await this.codes.nextFor('APAR_CASH_CATEGORY', this.prisma.apArCashCategory);
    const created = await this.prisma.apArCashCategory.create({
      data: {
        code,
        nameLo: dto.nameLo.trim(),
        // 'AP_AR' is the UI's way of saying "both sides", and both sides is
        // what NULL has always meant to every reader of this column.
        side: dto.side && dto.side !== 'AP_AR' ? dto.side : null,
        sortOrder: (max._max.sortOrder ?? 0) + 1,
      },
    });
    await this.audit.record({
      actorId: user.id, action: 'CREATE', entity: 'ApArCashCategory', entityId: created.id,
      after: created, summary: `ເພີ່ມປະເພດລາຍການ AP-AR (Cash) ${created.nameLo}`,
    });
    return created;
  }

  /* ---------------------------------------------------------------- *
   * §9.3 / §9.4 — +Add AP Cash / +Add AR Cash, and settlement
   * ---------------------------------------------------------------- */

  /** Raise a new AP or AR against a Supplier/Partner (accrual — no cash/bank movement). */
  async addApArEntry(side: ApArSide, dto: CreateApArCashEntryDto, user: AuthenticatedUser) {
    const amount = dec(dto.amount);
    if (!amount.isFinite() || amount.lte(0)) {
      throw new BadRequestException('ຈຳນວນເງິນຕ້ອງໃຫຍ່ກວ່າ 0');
    }

    const [partner, category] = await Promise.all([
      this.prisma.partnerSource.findFirst({
        where: { id: dto.partnerId, deletedAt: null, isActive: true },
      }),
      this.prisma.apArCashCategory.findFirst({
        where: { id: dto.categoryId, deletedAt: null, isActive: true },
      }),
    ]);
    if (!partner) throw new NotFoundException('ບໍ່ພົບ Supplier / ຄູ່ຄ້າ');
    if (!partner.tracksCashApAr) {
      throw new BadRequestException(`ແຫຼ່ງ "${partner.nameLo}" ບໍ່ໄດ້ເປີດຕິດຕາມ AP/AR (Cash)`);
    }
    if (!category) throw new NotFoundException('ບໍ່ພົບປະເພດລາຍການ');
    if (category.side !== null && category.side !== side) {
      throw new BadRequestException(`ປະເພດລາຍການ "${category.nameLo}" ໃຊ້ໄດ້ສະເພາະດ້ານ ${category.side}`);
    }

    const reason: CashApArReason = side === 'AP' ? 'MANUAL_AP' : 'MANUAL_AR';

    return this.prisma.$transaction(async (tx) => {
      const row = await this.apar.postCash(tx, {
        reason,
        currency: dto.currency,
        amount,
        partnerId: dto.partnerId,
        categoryId: dto.categoryId,
        note: dto.note,
        createdById: user.id,
        // Adding an AP/AR obligation is accrual-only; money moves when settled.
        method: null,
        bankAccountId: null,
      });

      await this.audit.record(
        {
          actorId: user.id, action: 'CREATE', entity: 'CashApArLedger', entityId: row?.id,
          after: { side, partner: partner.nameLo, currency: dto.currency, amount: amount.toFixed() },
          summary: `ເພີ່ມ ${side} (Cash) ${partner.nameLo} — ${amount.toFixed(0)} ${dto.currency}`,
        },
        tx,
      );

      return row;
    });
  }

  /**
   * Soft-delete a manual accrual AP/AR entry (before settlement consumes it),
   * then recompute running balances for that partner stream.
   */
  async deleteApArEntry(side: ApArSide, id: string, user: AuthenticatedUser) {
    const entry = await this.prisma.cashApArLedger.findFirst({
      where: { id, side, deletedAt: null },
      include: { partner: true },
    });
    if (!entry) throw new NotFoundException('ບໍ່ພົບລາຍການ AP/AR');
    if (entry.refType !== 'ADJUSTMENT' || entry.refId !== null || toDec(entry.amountIn).lte(0)) {
      throw new BadRequestException('ສາມາດລຶບໄດ້ສະເພາະລາຍການຕັ້ງໜີ້ທີ່ເພີ່ມດ້ວຍມືເທົ່ານັ້ນ');
    }

    return this.prisma.$transaction(async (tx) => {
      const lockKey = `cash_apar_settle:${side}:${entry.partnerId ?? ''}:${entry.currency}`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;

      if (entry.partnerId) {
        const outstanding = await this.partnerOutstanding(side, entry.partnerId, entry.currency, tx);
        if (outstanding.minus(toDec(entry.amountIn)).lt(0)) {
          throw new BadRequestException('ລຶບບໍ່ໄດ້ — ຍອດນີ້ຖືກຊຳຣະໄປແລ້ວບາງສ່ວນ ຫຼື ທັງໝົດ');
        }
      }

      const now = new Date();
      const updated = await tx.cashApArLedger.update({
        where: { id: entry.id },
        data: { deletedAt: now },
      });

      await this.apar.recomputeCashRunningTotals(tx, side, entry.currency, entry.partnerId);

      await this.audit.record(
        {
          actorId: user.id,
          action: 'DELETE',
          entity: 'CashApArLedger',
          entityId: entry.id,
          before: {
            side,
            partner: entry.partner?.nameLo ?? null,
            currency: entry.currency,
            amountIn: toDec(entry.amountIn).toFixed(),
          },
          after: { deletedAt: now.toISOString() },
          summary: `ລຶບລາຍການ ${side} (Cash) ${entry.partner?.nameLo ?? ''} — ${toDec(entry.amountIn).toFixed(0)} ${entry.currency}`,
        },
        tx,
      );

      return updated;
    });
  }

  /**
   * ປຸ່ມ Payment — settle part or all of a Supplier's AP/AR balance.
   *
   * Settling an AP pays money OUT; settling an AR takes money IN. The cash or
   * bank movement is written in the same transaction as the ledger row, so a
   * balance can never be cleared without the money actually moving.
   */
  async settleApAr(side: ApArSide, dto: SettleApArCashDto, user: AuthenticatedUser) {
    const amount = dec(dto.amount);
    if (!amount.isFinite() || amount.lte(0)) {
      throw new BadRequestException('ຈຳນວນເງິນຕ້ອງໃຫຍ່ກວ່າ 0');
    }
    if (dto.method === 'BANK' && !dto.bankAccountId) {
      throw new BadRequestException('ກະລຸນາເລືອກທະນາຄານ');
    }

    const partner = await this.prisma.partnerSource.findFirst({
      where: { id: dto.partnerId, deletedAt: null },
    });
    if (!partner) throw new NotFoundException('ບໍ່ພົບ Supplier / ຄູ່ຄ້າ');

    if (dto.method === 'BANK') {
      const bank = await this.prisma.bankAccount.findFirst({
        where: { id: dto.bankAccountId, isActive: true },
        select: { id: true },
      });
      if (!bank) throw new BadRequestException('ບໍ່ພົບບັນຊີທະນາຄານ ຫຼື ຖືກປິດການນຳໃຊ້');
    }

    const day = await this.businessDay.current();
    const moneyLeaves = side === 'AP';

    return this.prisma.$transaction(async (tx) => {
      const partnerLock = `cash_apar_settle:${side}:${dto.partnerId}:${dto.currency}`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${partnerLock}))`;

      if (moneyLeaves) {
        const fundsLock = `cash_out:${dto.method}:${dto.bankAccountId ?? ''}:${dto.currency}`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${fundsLock}))`;
      }

      const outstanding = await this.partnerOutstanding(side, dto.partnerId, dto.currency, tx);
      if (amount.gt(outstanding)) {
        throw new BadRequestException(
          `ຈຳນວນເງິນເກີນຍອດຄ້າງ (${outstanding.toFixed(0)} ${dto.currency})`,
        );
      }

      if (moneyLeaves) {
        await this.cash.assertSufficientFunds(
          [
            {
              method: dto.method,
              bankAccountId: dto.bankAccountId,
              currency: dto.currency,
              amount,
            },
          ],
          `ການຊຳລະ ${side} (Cash)`,
        );
      }

      const cleanNote = dto.note?.trim();
      const cashNote = `${side} (Cash) ${partner.nameLo}${cleanNote ? ` — ${cleanNote}` : ''}`;

      if (dto.method === 'CASH') {
        await tx.cashTransaction.create({
          data: {
            businessDayId: day.id,
            type: moneyLeaves ? 'OUT' : 'IN',
            currency: dto.currency,
            amount: D(amount),
            refType: `${side}_CASH_SETTLEMENT`,
            refId: dto.partnerId,
            note: cashNote,
            createdById: user.id,
          },
        });
      } else {
        await tx.bankTransaction.create({
          data: {
            businessDayId: day.id,
            bankAccountId: dto.bankAccountId!,
            type: moneyLeaves ? 'WITHDRAW' : 'DEPOSIT',
            currency: dto.currency,
            amount: D(amount),
            refType: `${side}_CASH_SETTLEMENT`,
            refId: dto.partnerId,
            note: cashNote,
            createdById: user.id,
          },
        });
      }

      const latestEntry = await tx.cashApArLedger.findFirst({
        where: {
          side,
          partnerId: dto.partnerId,
          currency: dto.currency,
          categoryId: { not: null },
          deletedAt: null,
        },
        orderBy: [{ businessDate: 'desc' }, { sequence: 'desc' }],
      });

      const reason: CashApArReason =
        side === 'AP' && latestEntry?.refType === 'LABOR_PAYABLE'
          ? 'LABOR_PAYMENT'
          : side === 'AP'
            ? 'MANUAL_AP_PAYMENT'
            : 'MANUAL_AR_RECEIPT';

      const row = await this.apar.postCash(tx, {
        reason,
        currency: dto.currency,
        amount,
        partnerId: dto.partnerId,
        categoryId: latestEntry?.categoryId ?? undefined,
        note: cleanNote || `${side === 'AR' ? 'ຮັບຊຳຣະ' : 'ຊຳຣະ'} ${side} (Cash) ${partner.nameLo}`,
        createdById: user.id,
        method: dto.method,
        bankAccountId: dto.method === 'BANK' ? dto.bankAccountId : null,
      });

      await this.audit.record(
        {
          actorId: user.id, action: 'UPDATE', entity: 'CashApArLedger', entityId: row?.id,
          after: { side, partner: partner.nameLo, amount: amount.toFixed(), method: dto.method },
          summary: `ຊຳຣະ ${side} (Cash) ${partner.nameLo} — ${amount.toFixed(0)} ${dto.currency}`,
        },
        tx,
      );

      return row;
    });
  }

  /** ຍອດປັດຈຸບັນ for one Supplier on one side, in one currency. */
  private async partnerOutstanding(
    side: ApArSide,
    partnerId: string,
    currency: Currency,
    client: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<Decimal> {
    const agg = await client.cashApArLedger.aggregate({
      where: { side, partnerId, currency, deletedAt: null },
      _sum: { amountIn: true, amountOut: true },
    });
    return toDec(agg._sum.amountIn).minus(toDec(agg._sum.amountOut));
  }

  /**
   * ຕາຕະລາງ ແຍກຕາມ ແຫຼ່ງ for the AP (Cash) or AR (Cash) module (§9.3, §9.4).
   */
  async apArByPartner(side: ApArSide) {
    const day = await this.businessDay.current();
    const today = BusinessDayService.toDateOnly(day.date);

    const [partners, prevMovements, movements] = await Promise.all([
      this.prisma.partnerSource.findMany({
        where: { deletedAt: null },
        orderBy: { sortOrder: 'asc' },
      }),
      this.prisma.cashApArLedger.groupBy({
        by: ['partnerId', 'currency'],
        where: { side, businessDate: { lt: today }, deletedAt: null },
        _sum: { amountIn: true, amountOut: true },
      }),
      this.prisma.cashApArLedger.groupBy({
        by: ['partnerId', 'currency'],
        where: { side, businessDate: today, deletedAt: null },
        _sum: { amountIn: true, amountOut: true },
      }),
    ]);

    return partners.flatMap((partner) => {
      const rows = CURRENCIES.map((currency) => {
        const prevRow = prevMovements.find(
          (m) => m.partnerId === partner.id && m.currency === currency,
        );
        const prevNet = toDec(prevRow?._sum.amountIn).minus(toDec(prevRow?._sum.amountOut));
        const broughtForward = prevNet;

        const row = movements.find(
          (m) => m.partnerId === partner.id && m.currency === currency,
        );
        const increases = toDec(row?._sum.amountIn);
        const decreases = toDec(row?._sum.amountOut);

        return {
          partnerId: partner.id,
          partnerCode: partner.code,
          partnerNameLo: partner.nameLo,
          isActive: partner.isActive,
          currency,
          broughtForward: broughtForward.toFixed(),
          increases: increases.toFixed(),
          decreases: decreases.toFixed(),
          current: partnerBalance(broughtForward, increases, decreases).toFixed(),
        };
      });

      const activeRows = rows.filter(
        (r) => r.increases !== '0' || r.decreases !== '0' || r.broughtForward !== '0',
      );
      if (activeRows.length > 0) return activeRows;

      // Keep active AP/AR partners visible with a zero row (like AP/AR GOLD)
      // so users always see tracked Supplier / Smith names even before any movement.
      if (partner.isActive && partner.tracksCashApAr) {
        return [rows[0]!];
      }
      return [];
    });
  }

  /** ຍອດລວມ AP (Cash) / AR (Cash) per currency. */
  async apArTotals(side: ApArSide) {
    const day = await this.businessDay.current();
    const today = BusinessDayService.toDateOnly(day.date);

    const [openings, prevMovements, movements] = await Promise.all([
      this.prisma.cashApArOpening.findMany({ where: { businessDayId: day.id, side } }),
      this.prisma.cashApArLedger.groupBy({
        by: ['currency'],
        where: { side, businessDate: { lt: today }, deletedAt: null },
        _sum: { amountIn: true, amountOut: true },
      }),
      this.prisma.cashApArLedger.groupBy({
        by: ['currency'],
        where: { side, businessDate: today, deletedAt: null },
        _sum: { amountIn: true, amountOut: true },
      }),
    ]);

    return CURRENCIES.map((currency) => {
      const prevRow = prevMovements.find((m) => m.currency === currency);
      const prevNet = toDec(prevRow?._sum.amountIn).minus(toDec(prevRow?._sum.amountOut));
      const manualOpening = toDec(openings.find((o) => o.currency === currency)?.openingAmount);
      const opening = manualOpening.plus(prevNet);

      const row = movements.find((m) => m.currency === currency);
      const net = netCashApAr(
        opening,
        toDec(row?._sum.amountIn),
        toDec(row?._sum.amountOut),
      );
      return {
        side,
        currency,
        opening: net.opening.toFixed(),
        increases: net.increases.toFixed(),
        decreases: net.decreases.toFixed(),
        net: net.net.toFixed(),
      };
    });
  }

  async apArHistory(side: ApArSide, query: ApArCashHistoryDto, user?: AuthenticatedUser) {
    const range = this.range.resolve(query, user);
    const timeWin = this.range.resolveTimeWindow(range, query);
    const partnerId = query.partnerId ?? query.partner_id;
    const q = query.search?.trim();

    const where: Prisma.CashApArLedgerWhereInput = {
      side,
      deletedAt: null,
      ...(timeWin
        ? { createdAt: timeWin }
        : { businessDate: HistoryRangeService.dayWindow(range) }),
      ...(partnerId ? { partnerId: partnerId === 'UNASSIGNED' ? null : partnerId } : {}),
      ...(query.currency ? { currency: query.currency } : {}),
      ...(query.refType ? { refType: query.refType as Prisma.EnumApArRefTypeFilter | never } : {}),
      ...(q
        ? {
            OR: [
              { note: { contains: q, mode: 'insensitive' } },
              { partner: { nameLo: { contains: q, mode: 'insensitive' } } },
              { category: { nameLo: { contains: q, mode: 'insensitive' } } },
            ],
          }
        : {}),
    };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.cashApArLedger.findMany({
        where,
        include: { partner: true, category: true, bankAccount: true },
        orderBy: [{ businessDate: 'desc' }, { createdAt: 'desc' }, { sequence: 'desc' }],
        skip: range.skip,
        take: range.take,
      }),
      this.prisma.cashApArLedger.count({ where }),
    ]);

    const creditIds = [
      ...new Set(
        rows
          .filter(
            (r) =>
              r.refId &&
              (r.refType === 'CREDIT_RECEIPT' || r.refType === 'CREDIT_ISSUED'),
          )
          .map((r) => r.refId!),
      ),
    ];

    const creditById = new Map<
      string,
      {
        id: string;
        code: string;
        customer: { phone: string };
        receipts: Array<{
          id: string;
          method: 'CASH' | 'BANK';
          bankAccountId: string | null;
          currency: Currency;
          amount: Prisma.Decimal;
          amountLak: Prisma.Decimal;
          changeLak: Prisma.Decimal;
          isDownPayment: boolean;
          createdAt: Date;
          bankAccount: { id: string; code: string; nameLo: string } | null;
        }>;
      }
    >();

    if (creditIds.length > 0) {
      const credits = await this.prisma.goldCredit.findMany({
        where: { id: { in: creditIds } },
        select: {
          id: true,
          code: true,
          customer: { select: { phone: true } },
          receipts: {
            select: {
              id: true,
              method: true,
              bankAccountId: true,
              currency: true,
              amount: true,
              amountLak: true,
              changeLak: true,
              isDownPayment: true,
              createdAt: true,
              bankAccount: { select: { id: true, code: true, nameLo: true } },
            },
            orderBy: { createdAt: 'asc' },
          },
        },
      });
      for (const c of credits) {
        creditById.set(c.id, c);
      }
    }

    const enrichedRows = rows.map((row) => {
      if (
        !row.refId ||
        (row.refType !== 'CREDIT_RECEIPT' && row.refType !== 'CREDIT_ISSUED')
      ) {
        return row;
      }
      const credit = creditById.get(row.refId);
      if (!credit) return row;

      const isDown = row.refType === 'CREDIT_ISSUED';
      const candidates = credit.receipts.filter((r) => r.isDownPayment === isDown);
      const rowTs = row.createdAt.getTime();

      // ຈັດກຸ່ມ CreditReceipt ທີ່ບັນທຶກໃນຮອບດຽວກັນ (ພາຍໃນ 2 ວິນາທີ) ແລ້ວເລືອກກຸ່ມທີ່ໃກ້ createdAt ຂອງແຖວທີ່ສຸດ.
      let matchedReceipts = candidates.filter((r) => r.createdAt.getTime() === rowTs);
      if (matchedReceipts.length === 0 && candidates.length > 0) {
        let bestDiff = Infinity;
        let bestTs = 0;
        for (const r of candidates) {
          const diff = Math.abs(r.createdAt.getTime() - rowTs);
          if (diff < bestDiff) {
            bestDiff = diff;
            bestTs = r.createdAt.getTime();
          }
        }
        if (bestDiff <= 10_000) {
          matchedReceipts = candidates.filter(
            (r) => Math.abs(r.createdAt.getTime() - bestTs) <= 2_000,
          );
        }
      }

      let resolvedMethod = row.method;
      let resolvedBankAccountId = row.bankAccountId;
      let resolvedBankAccount = row.bankAccount;

      if (row.refType === 'CREDIT_RECEIPT' && !resolvedMethod && matchedReceipts.length > 0) {
        const methods = new Set(matchedReceipts.map((r) => r.method));
        if (methods.size === 1) {
          resolvedMethod = matchedReceipts[0]!.method;
          if (resolvedMethod === 'BANK') {
            const bankIds = new Set(
              matchedReceipts.map((r) => r.bankAccountId).filter(Boolean),
            );
            if (bankIds.size === 1) {
              const matchBank = matchedReceipts.find((r) => r.bankAccount)?.bankAccount ?? null;
              resolvedBankAccountId = matchedReceipts[0]!.bankAccountId;
              if (matchBank) {
                resolvedBankAccount = {
                  id: matchBank.id,
                  code: matchBank.code,
                  nameLo: matchBank.nameLo,
                } as typeof row.bankAccount;
              }
            }
          }
        }
      }

      return {
        ...row,
        method: resolvedMethod,
        bankAccountId: resolvedBankAccountId,
        bankAccount: resolvedBankAccount,
        creditCode: credit.code,
        customerPhone: credit.customer.phone,
        creditReceipts: matchedReceipts,
      };
    });

    // ຜູ້ບັນທຶກ — ລູກຄ້າຂໍໃຫ້ເຫັນທຸກ Module ທີ່ມີການລົງລາຍການ.
    return this.range.page(await this.audit.withCreatorNames(enrichedRows), total, range);
  }

  /** Sequential code: <PREFIX>-YYMMDD-NNN. */
  private async nextCode(
    tx: Prisma.TransactionClient,
    model: 'incomeExpenseTransaction' | 'consignment',
    prefix: string,
  ): Promise<string> {
    const now = new Date();
    const stem = `${prefix}-${String(now.getFullYear()).slice(2)}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
    const count =
      model === 'consignment'
        ? await tx.consignment.count({ where: { code: { startsWith: stem } } })
        : await tx.incomeExpenseTransaction.count({ where: { code: { startsWith: stem } } });
    return `${stem}-${String(count + 1).padStart(3, '0')}`;
  }

  // --- ແກ້ໄຂ / ລຶບ ຂໍ້ມູນອ້າງອີງ (§3.7) -------------------------------------

  /** ແຖວລະບົບ: ປະຕິເສດການລຶບ ແລະ ການປິດການນຳໃຊ້. */
  private assertNotSystemBank(code: string): void {
    if (SYSTEM_BANK_CODES.includes(code)) {
      throw new BadRequestException(
        `ບັນຊີທະນາຄານ "${code}" ເປັນແຖວລະບົບ — ລຶບ ຫຼື ປິດການນຳໃຊ້ບໍ່ໄດ້. ແກ້ໄດ້ແຕ່ຊື່.`,
      );
    }
  }

  /**
   * Refuse a delete that would orphan history. Reference data is named by
   * ledger rows that must stay readable, so deleting is only for rows
   * nothing has used; anything in use is deactivated instead.
   */
  private async assertUnused(labelLo: string, counts: Array<[string, Promise<number>]>) {
    const used: string[] = [];
    for (const [what, pending] of counts) {
      if ((await pending) > 0) used.push(what);
    }
    if (used.length > 0) {
      throw new BadRequestException(
        `ລຶບ${labelLo}ນີ້ບໍ່ໄດ້ — ຖືກໃຊ້ຢູ່ໃນ ${used.join(', ')}. ປິດການນຳໃຊ້ແທນ.`,
      );
    }
  }

  async updateBankAccount(
    id: string,
    dto: { nameLo?: string; isActive?: boolean },
    user: AuthenticatedUser,
  ) {
    const before = await this.prisma.bankAccount.findUnique({ where: { id } });
    if (!before) throw new NotFoundException('ບໍ່ພົບບັນຊີທະນາຄານ');
    if (dto.isActive === false) this.assertNotSystemBank(before.code);
    const after = await this.prisma.bankAccount.update({
      where: { id },
      data: {
        ...(dto.nameLo !== undefined ? { nameLo: dto.nameLo.trim() } : {}),
        ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
      },
    });
    await this.audit.record({
      actorId: user.id, action: 'UPDATE', entity: 'BankAccount', entityId: id,
      before, after, summary: `ແກ້ໄຂທະນາຄານ ${after.nameLo}`,
    });
    return after;
  }

  /**
   * ຫ້າມລົບຖ້າມີທຸລະກຳ ຫຼື ຍອດເງິນຄ້າງ.
   *
   * BankAccount has no deletedAt — it is referenced by eight payment tables
   * whose rows must keep resolving — so "ລຶບ" deactivates it. That is also
   * the only safe reading: a bank with a balance has not stopped existing.
   */
  async deleteBankAccount(id: string, user: AuthenticatedUser) {
    const before = await this.prisma.bankAccount.findUnique({ where: { id } });
    if (!before) throw new NotFoundException('ບໍ່ພົບບັນຊີທະນາຄານ');
    this.assertNotSystemBank(before.code);

    await this.assertUnused('ບັນຊີທະນາຄານ', [
      ['ທຸລະກຳ Bank', this.prisma.bankTransaction.count({ where: { bankAccountId: id } })],
      ['ຍອດ Bank', this.prisma.bankNetBalance.count({ where: { bankAccountId: id } })],
      ['Buyback', this.prisma.buybackPayment.count({ where: { bankAccountId: id } })],
      ['ລາຍການປ່ຽນ', this.prisma.exchangePayment.count({ where: { bankAccountId: id } })],
      ['ສິນເຊື່ອ', this.prisma.creditReceipt.count({ where: { bankAccountId: id } })],
      ['Order', this.prisma.orderReceipt.count({ where: { bankAccountId: id } })],
      ['ລາຍຮັບລາຍຈ່າຍ', this.prisma.incomeExpenseTransaction.count({ where: { bankAccountId: id } })],
      ['Advance', this.prisma.advanceLedger.count({ where: { bankAccountId: id } })],
    ]);

    const after = await this.prisma.bankAccount.update({
      where: { id },
      data: { isActive: false },
    });
    await this.audit.record({
      actorId: user.id, action: 'DELETE', entity: 'BankAccount', entityId: id,
      before, after, summary: `ລຶບທະນາຄານ ${before.nameLo}`,
    });
    return after;
  }

  async updateIncomeExpenseCategory(
    id: string,
    dto: { nameLo?: string; kind?: 'INCOME' | 'EXPENSE'; isActive?: boolean },
    user: AuthenticatedUser,
  ) {
    const before = await this.prisma.incomeExpenseCategory.findFirst({
      where: { id, deletedAt: null },
    });
    if (!before) throw new NotFoundException('ບໍ່ພົບລາຍການຮັບຈ່າຍ');
    const after = await this.prisma.incomeExpenseCategory.update({
      where: { id },
      data: {
        ...(dto.nameLo !== undefined ? { nameLo: dto.nameLo.trim() } : {}),
        ...(dto.kind !== undefined ? { kind: dto.kind } : {}),
        ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
      },
    });
    await this.audit.record({
      actorId: user.id, action: 'UPDATE', entity: 'IncomeExpenseCategory', entityId: id,
      before, after, summary: `ແກ້ໄຂລາຍການຮັບຈ່າຍ ${after.nameLo}`,
    });
    return after;
  }

  async deleteIncomeExpenseCategory(id: string, user: AuthenticatedUser) {
    const before = await this.prisma.incomeExpenseCategory.findFirst({
      where: { id, deletedAt: null },
    });
    if (!before) throw new NotFoundException('ບໍ່ພົບລາຍການຮັບຈ່າຍ');

    await this.assertUnused('ລາຍການຮັບຈ່າຍ', [
      [
        'ລາຍຮັບລາຍຈ່າຍ',
        this.prisma.incomeExpenseTransaction.count({ where: { categoryId: id } }),
      ],
    ]);

    const after = await this.prisma.incomeExpenseCategory.update({
      where: { id },
      data: { deletedAt: new Date(), isActive: false },
    });
    await this.audit.record({
      actorId: user.id, action: 'DELETE', entity: 'IncomeExpenseCategory', entityId: id,
      before, after, summary: `ລຶບລາຍການຮັບຈ່າຍ ${before.nameLo}`,
    });
    return after;
  }

  async updateApArCategory(
    id: string,
    dto: { nameLo?: string; side?: 'AP' | 'AR' | 'AP_AR'; isActive?: boolean },
    user: AuthenticatedUser,
  ) {
    const before = await this.prisma.apArCashCategory.findFirst({
      where: { id, deletedAt: null },
    });
    if (!before) throw new NotFoundException('ບໍ່ພົບປະເພດລາຍການ AP-AR');
    const after = await this.prisma.apArCashCategory.update({
      where: { id },
      data: {
        ...(dto.nameLo !== undefined ? { nameLo: dto.nameLo.trim() } : {}),
        ...(dto.side !== undefined
          ? { side: dto.side === 'AP_AR' ? null : dto.side }
          : {}),
        ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
      },
    });
    await this.audit.record({
      actorId: user.id, action: 'UPDATE', entity: 'ApArCashCategory', entityId: id,
      before, after, summary: `ແກ້ໄຂປະເພດລາຍການ AP-AR ${after.nameLo}`,
    });
    return after;
  }

  async deleteApArCategory(id: string, user: AuthenticatedUser) {
    const before = await this.prisma.apArCashCategory.findFirst({
      where: { id, deletedAt: null },
    });
    if (!before) throw new NotFoundException('ບໍ່ພົບປະເພດລາຍການ AP-AR');

    await this.assertUnused('ປະເພດລາຍການ AP-AR', [
      ['AP/AR (ເງິນ)', this.prisma.cashApArLedger.count({ where: { categoryId: id } })],
    ]);

    const after = await this.prisma.apArCashCategory.update({
      where: { id },
      data: { deletedAt: new Date(), isActive: false },
    });
    await this.audit.record({
      actorId: user.id, action: 'DELETE', entity: 'ApArCashCategory', entityId: id,
      before, after, summary: `ລຶບປະເພດລາຍການ AP-AR ${before.nameLo}`,
    });
    return after;
  }

}
