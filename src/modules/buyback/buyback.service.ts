import {
  BadRequestException,
  ConflictException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, type ApprovalStatus } from '@prisma/client';
import {
  calculateBuyback,
  dec,
  resolveBuybackLakSettlement,
  roundDownCashLak,
  type BuybackGoldKind,
  type Decimal,
} from '@kpv/domain';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../common/services/audit.service';
import { HistoryRangeService } from '../../common/services/history-range.service';
import { ApprovalService } from '../../common/services/approval.service';
import { BusinessDayService } from '../../common/services/business-day.service';
import { StockLedgerService } from '../../common/services/stock-ledger.service';
import { CashService } from '../cash/cash.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PricingContextService } from '../pricing/pricing-context.service';
import type { AuthenticatedUser } from '../../common/decorators/current-user.decorator';
import type {
  BuybackLineDto,
  CancelBuybackDto,
  CreateBuybackDto,
  ListBuybackDto,
  PreviewBuybackDto,
  ReviewBuybackDto,
  BuybackPaymentLineDto,
  SettleBuybackPaymentDto,
  UpdateBuybackDto,
} from './dto/buyback.dto';

/** Maps a ປະເພດຄຳ row to the pricing branch it takes in §5.1. */
const KIND_BY_CODE: Record<string, BuybackGoldKind> = {
  GOOD: 'GOOD',
  HUMP: 'HUMP',
  BAR: 'BAR',
  BOILED: 'BOILED',
};

const D = (value: Decimal) => new Prisma.Decimal(value.toFixed());

/**
 * TOR §5.1 — Buyback (ການຊື້ຄຳຄືນ).
 *
 * Workflow:
 *   ຜູ້ປະເມີນ ສ້າງລາຍການ (PENDING)
 *     -> payment ກົດ Approve (COMPLETED): ຕັດເງິນສົດ/ທະນາຄານທັນທີ ແລະ ຄຳເກົ່າເຂົ້າໜ້າ
 *        "ຄຳເກົ່າທັງໝົດ" (payment/old-gold)
 *     -> payment ສົ່ງມອບຄຳເຂົ້າສາງ (GoldHandover)
 *     -> ສາງ (Warehouse) ກົດຮັບ -> ບັນທຶກເຂົ້າ Stock (OLD)
 */
@Injectable()
export class BuybackService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly approval: ApprovalService,
    private readonly businessDay: BusinessDayService,
    private readonly notifications: NotificationsService,
    private readonly pricingContext: PricingContextService,
    private readonly stockLedger: StockLedgerService,
    private readonly cash: CashService,
    private readonly range: HistoryRangeService,
  ) {}

  private kindFor(code: string): BuybackGoldKind {
    const kind = KIND_BY_CODE[code];
    if (!kind) {
      throw new BadRequestException(`ປະເພດຄຳ "${code}" ບໍ່ຮອງຮັບການຊື້ຄືນ`);
    }
    return kind;
  }

  /**
   * ແປງ dto ເປັນລາຍການແຖວ.
   *
   * ບິນໜຶ່ງມີໄດ້ຫຼາຍລາຍການຄຳ (ທີ່ລູກຄ້າຂໍ). ຖ້າ client ເກົ່າສົ່ງແບບແຖວດຽວມາ
   * ກໍຫໍ່ໃຫ້ເປັນແຖວດຽວ ເພື່ອໃຫ້ເສັ້ນທາງຄິດລາຄາມີທາງດຽວ.
   */
  private toLines(dto: {
    lines?: BuybackLineDto[];
    goldTypeId?: string;
    goldItemId?: string;
    weightG?: string;
    quantity?: number;
    goldPercent?: string;
    deduction?: string;
  }): BuybackLineDto[] {
    if (dto.lines?.length) return dto.lines;
    if (!dto.goldTypeId || !dto.weightG || !dto.quantity) {
      throw new BadRequestException('ຕ້ອງມີລາຍການຄຳຢ່າງໜ້ອຍ 1 ລາຍການ');
    }
    return [
      {
        goldTypeId: dto.goldTypeId,
        goldItemId: dto.goldItemId,
        weightG: dto.weightG,
        quantity: dto.quantity,
        goldPercent: dto.goldPercent,
        deduction: dto.deduction,
      },
    ];
  }

  /**
   * ຄິດລາຄາທຸກແຖວ ດ້ວຍຕາຕະລາງລາຄາຊຸດດຽວກັນ.
   *
   * ຄິດເປັນແຖວ ເພາະແຕ່ລະລາຍການອາດຄົນລະປະເພດຄຳ, ຄົນລະນ້ຳໜັກ ແລະ ຄົນລະ %ຄຳ
   * — ການລວມກ່ອນຄິດຈະໄດ້ລາຄາຜິດ ແລະ ລົງສາງແຍກປະເພດບໍ່ໄດ້.
   */
  private async priceLines(
    source: 'KPV' | 'OTHER_SHOP',
    lines: BuybackLineDto[],
    context: Awaited<ReturnType<PricingContextService['load']>>,
  ) {
    const typeIds = [...new Set(lines.map((l) => l.goldTypeId))];
    const goldTypes = await this.prisma.goldType.findMany({
      where: { id: { in: typeIds }, deletedAt: null },
    });
    if (goldTypes.length !== typeIds.length) throw new NotFoundException('ບໍ່ພົບປະເພດຄຳ');
    const typeById = new Map(goldTypes.map((t) => [t.id, t]));

    const itemIds = [...new Set(lines.map((l) => l.goldItemId).filter((id): id is string => Boolean(id)))];
    const goldItems = itemIds.length
      ? await this.prisma.goldItem.findMany({ where: { id: { in: itemIds }, deletedAt: null } })
      : [];
    const itemById = new Map(goldItems.map((i) => [i.id, i]));

    return lines.map((line, index) => {
      const goldType = typeById.get(line.goldTypeId)!;
      if (line.goldItemId && !itemById.has(line.goldItemId)) {
        throw new NotFoundException(`ບໍ່ພົບລາຍການສິນຄ້າ (ແຖວທີ ${index + 1})`);
      }
      const weight = dec(line.weightG);
      if (!weight.isFinite() || weight.lte(0)) {
        throw new BadRequestException(`ນ້ຳໜັກຕ້ອງໃຫຍ່ກວ່າ 0 (ແຖວທີ ${index + 1})`);
      }

      if (source === 'OTHER_SHOP' && goldType.code !== 'BOILED') {
        throw new BadRequestException(
          `ຄຳຮ້ານອື່ນ (ຄຳຕົ້ມ) ຕ້ອງເລືອກປະເພດຄຳຕົ້ມ (ແຖວທີ ${index + 1})`,
        );
      }
      if (source === 'KPV' && goldType.code === 'BOILED') {
        throw new BadRequestException(
          `ຄຳຮ້ານ KPV ບໍ່ຮອງຮັບປະເພດຄຳຕົ້ມ — ກະລຸນາເລືອກແຫຼ່ງທີ່ມາ "ຄຳຮ້ານອື່ນ" (ແຖວທີ ${index + 1})`,
        );
      }

      const kind = source === 'OTHER_SHOP' ? 'BOILED' : this.kindFor(goldType.code);
      if ((kind === 'GOOD' || kind === 'HUMP') && line.goldItemId) {
        const item = itemById.get(line.goldItemId);
        if (item?.code === 'GOLD_BAR') {
          throw new BadRequestException(
            `ຄຳດີ ຫຼື ຄຳຫຍຸບ ບໍ່ສາມາດເລືອກລາຍການ "ຄຳແທ່ງ" ໄດ້ (ແຖວທີ ${index + 1})`,
          );
        }
      }

      if (kind === 'BOILED') {
        if (!/^\d{1,15}(\.\d{1,2})?$/.test(line.weightG.trim())) {
          throw new BadRequestException(
            `ນ້ຳໜັກຄຳຮ້ານອື່ນ ປ້ອນຫຼັງຈຸດໄດ້ບໍ່ເກີນ 2 ຕົວ (ແຖວທີ ${index + 1})`,
          );
        }
        if (!line.goldPercent) {
          throw new BadRequestException(`ຄຳຕົ້ມຕ້ອງປ້ອນ %ຄຳ (ແຖວທີ ${index + 1})`);
        }
        const pct = dec(line.goldPercent);
        if (!pct.isFinite() || pct.lte(0) || pct.gt(100)) {
          throw new BadRequestException(`%ຄຳ ຕ້ອງຢູ່ລະຫວ່າງ 0.01 ຫາ 100 (ແຖວທີ ${index + 1})`);
        }
      }

      const result = calculateBuyback(
        {
          kind,
          weightG: line.weightG,
          quantity: line.quantity,
          goldPercent: line.goldPercent,
          softGoldFeePerUnit: context.softGoldFeePerGram,
        },
        context.source,
        context.table,
      );

      return { line, goldType, kind, result, index };
    });
  }

  private summarizePriced(
    priced: Awaited<ReturnType<BuybackService['priceLines']>>,
  ) {
    for (const p of priced) {
      if (p.result.payableAmount.lte(0)) {
        throw new BadRequestException(
          `ຄິດໄລ່ລາຄາບໍ່ໄດ້ ແຖວທີ ${p.index + 1} (${p.result.branch}) — ກະລຸນາກວດສອບນ້ຳໜັກ ແລະ ປະເພດຄຳ`,
        );
      }
    }

    const totalPayable = priced.reduce((sum, p) => sum.plus(p.result.payableAmount), dec(0));
    const totalWeightG = priced.reduce(
      (sum, p) => sum.plus(dec(p.line.weightG).mul(p.line.quantity)),
      dec(0),
    );
    const totalQuantity = priced.reduce((sum, p) => sum + p.line.quantity, 0);
    const head = priced[0]!;
    return {
      head,
      totalPayable,
      totalWeightG,
      totalQuantity,
      branch: head.result.branch,
      shopBuybackPrice: head.result.shopBuybackPrice,
      deduction: head.result.deduction,
    };
  }

  /**
   * Run the §5.1 calculation without writing anything — backs the live
   * preview on the Valuer's form.
   */
  async preview(dto: PreviewBuybackDto) {
    const context = await this.pricingContext.load();
    const priced = await this.priceLines(dto.source, this.toLines(dto), context);

    const total = priced.reduce((sum, p) => sum.plus(p.result.payableAmount), dec(0));
    const first = priced[0]!;

    return {
      snapshotId: context.snapshot.id,
      // ຊ່ອງເກົ່າ = ແຖວທຳອິດ / ຍອດລວມ, ເພື່ອໃຫ້ໜ້າຈໍເກົ່າຍັງອ່ານໄດ້.
      goldTypeCode: first.goldType.code,
      kind: first.kind,
      shopBuybackPrice: first.result.shopBuybackPrice.toFixed(),
      deduction: first.result.deduction.toFixed(),
      payableAmount: total.toFixed(),
      branch: first.result.branch,
      totalWeightG: priced
        .reduce((sum, p) => sum.plus(dec(p.line.weightG).mul(p.line.quantity)), dec(0))
        .toFixed(),
      totalQuantity: priced.reduce((sum, p) => sum + p.line.quantity, 0),
      lines: priced.map((p) => ({
        goldTypeId: p.line.goldTypeId,
        goldTypeNameLo: p.goldType.nameLo,
        goldItemId: p.line.goldItemId ?? null,
        weightG: p.line.weightG,
        quantity: p.line.quantity,
        goldPercent: p.line.goldPercent ?? null,
        shopBuybackPrice: p.result.shopBuybackPrice.toFixed(),
        deduction: p.result.deduction.toFixed(),
        payableAmount: p.result.payableAmount.toFixed(),
        branch: p.result.branch,
      })),
    };
  }

  /**
   * ຜູ້ປະເມີນ creates the line. The price is recomputed server-side rather
   * than trusting what the browser previewed.
   */
  async create(dto: CreateBuybackDto, user: AuthenticatedUser, shiftId: string) {
    const context = await this.pricingContext.load();
    const priced = await this.priceLines(dto.source, this.toLines(dto), context);
    const summary = this.summarizePriced(priced);

    // ວິທີຈ່າຍ ສົດ / ໂອນ ແຍກກັນ — a ໂອນ leg has to name a real, open account
    // before anything is written, because confirm books it against that
    // account and has nowhere to put the payout otherwise.
    await this.assertBankLegs(dto.payments);

    const payments = this.resolvePayments(dto.payments, summary.totalPayable, context.rates);

    const customer = await this.prisma.customer.upsert({
      where: { phone: dto.phone },
      update: {},
      create: { phone: dto.phone },
    });

    const created = await this.prisma.$transaction(async (tx) => {
      const paidLak = payments.appliedLak;
      const buyback = await tx.buyback.create({
        data: {
          code: await this.nextCode(tx),
          shiftId,
          customerId: customer.id,
          snapshotId: context.snapshot.id,
          source: dto.source,
          // ຊ່ອງຫົວບິນ = ແຖວທຳອິດ / ຍອດລວມ ເພື່ອບໍ່ໃຫ້ລາຍງານເກົ່າພັງ;
          // ຄວາມຈິງຕໍ່ລາຍການຢູ່ໃນ `lines`.
          goldTypeId: summary.head.line.goldTypeId,
          goldItemId: summary.head.line.goldItemId ?? null,
          weightG: D(summary.totalWeightG),
          quantity: summary.totalQuantity,
          goldPercent: summary.head.line.goldPercent
            ? new Prisma.Decimal(dec(summary.head.line.goldPercent).toFixed())
            : null,
          shopBuybackPrice: D(summary.shopBuybackPrice),
          deduction: D(summary.deduction),
          payableAmount: D(summary.totalPayable),
          lines: {
            create: this.toLineCreateInput(priced),
          },
          // TOR §5.1 History carries ຍອດເງິນຄ້າງຈ່າຍ, so a partly-paid
          // buyback is visible rather than looking settled.
          paidAmount: D(paidLak),
          outstandingAmount: D(payments.outstandingAmount),
          status: 'PENDING',
          createdById: user.id,
          payments: {
            create: this.toPaymentCreateInput(payments.lines),
          },
        },
        include: this.detailInclude,
      });

      await this.audit.record(
        {
          actorId: user.id,
          action: 'CREATE',
          entity: 'Buyback',
          entityId: buyback.id,
          after: {
            code: buyback.code,
            payableAmount: buyback.payableAmount.toFixed(),
            branch: summary.branch,
          },
          summary: `ສ້າງລາຍການ Buyback ${buyback.code} — ${summary.totalPayable.toFixed(0)} LAK`,
        },
        tx,
      );

      await this.notifications.notify(
        {
          kind: 'BUYBACK_CREATED',
          recipientRole: 'PAYMENT',
          title: 'ມີລາຍການ Buyback ໃໝ່ລໍຖ້າອະນຸມັດ',
          body: `${buyback.code} — ${summary.totalPayable.toFixed(0)} LAK`,
          refType: 'Buyback',
          refId: buyback.id,
        },
        tx,
      );

      return buyback;
    });

    return { ...created, branch: summary.branch };
  }

  /** ແກ້ໄຂລາຍການ Buyback ຂະນະທີ່ຍັງລໍຖ້າອະນຸມັດ (`PENDING`). */
  async update(id: string, dto: UpdateBuybackDto, user: AuthenticatedUser) {
    const existing = await this.prisma.buyback.findFirst({
      where: { id, deletedAt: null },
      include: {
        customer: true,
        payments: true,
        lines: { orderBy: { sortOrder: 'asc' } },
      },
    });
    if (!existing) throw new NotFoundException('ບໍ່ພົບລາຍການ Buyback');

    this.assertCreatorOrManager(
      existing.createdById,
      user,
      'ມີພຽງຜູ້ສ້າງລາຍການ ຫຼື ຜູ້ຈັດການ ເທົ່ານັ້ນທີ່ແກ້ໄຂໄດ້',
    );
    if (existing.status !== 'PENDING') {
      throw new ConflictException('ແກ້ໄຂໄດ້ສະເພາະລາຍການທີ່ລໍຖ້າອະນຸມັດ (PENDING)');
    }

    const nextSource = dto.source ?? existing.source;
    const nextPhone = dto.phone ?? existing.customer.phone;
    const nextLineInputs: BuybackLineDto[] =
      dto.lines ??
      (existing.lines.length > 0
        ? existing.lines.map((l) => ({
            goldTypeId: l.goldTypeId,
            goldItemId: l.goldItemId ?? undefined,
            weightG: l.weightG.toFixed(),
            quantity: l.quantity,
            goldPercent: l.goldPercent?.toFixed(),
            deduction: l.deduction.toFixed(),
          }))
        : [
            {
              goldTypeId: existing.goldTypeId,
              goldItemId: existing.goldItemId ?? undefined,
              weightG: existing.weightG.toFixed(),
              quantity: existing.quantity,
              goldPercent: existing.goldPercent?.toFixed(),
              deduction: existing.deduction.toFixed(),
            },
          ]);

    const nextPaymentInputs: BuybackPaymentLineDto[] =
      dto.payments ??
      existing.payments.map((p) => ({
        method: p.method,
        bankAccountId: p.bankAccountId ?? undefined,
        currency: p.currency,
        amount: p.amount.toFixed(),
      }));

    const context = await this.pricingContext.load();
    const priced = await this.priceLines(nextSource, nextLineInputs, context);
    const summary = this.summarizePriced(priced);

    await this.assertBankLegs(nextPaymentInputs);
    const payments = this.resolvePayments(nextPaymentInputs, summary.totalPayable, context.rates);

    const customer = await this.prisma.customer.upsert({
      where: { phone: nextPhone },
      update: {},
      create: { phone: nextPhone },
    });

    const updated = await this.prisma.$transaction(async (tx) => {
      const paidLak = payments.appliedLak;
      const claim = await tx.buyback.updateMany({
        where: { id, status: 'PENDING', deletedAt: null },
        data: {
          customerId: customer.id,
          snapshotId: context.snapshot.id,
          source: nextSource,
          goldTypeId: summary.head.line.goldTypeId,
          goldItemId: summary.head.line.goldItemId ?? null,
          weightG: D(summary.totalWeightG),
          quantity: summary.totalQuantity,
          goldPercent: summary.head.line.goldPercent
            ? new Prisma.Decimal(dec(summary.head.line.goldPercent).toFixed())
            : null,
          shopBuybackPrice: D(summary.shopBuybackPrice),
          deduction: D(summary.deduction),
          payableAmount: D(summary.totalPayable),
          paidAmount: D(paidLak),
          outstandingAmount: D(payments.outstandingAmount),
        },
      });
      if (claim.count !== 1) {
        throw new ConflictException('ສະຖານະລາຍການມີການປ່ຽນແປງແລ້ວ — ກະລຸນາໂຫຼດຄືນ');
      }

      await tx.buybackLine.deleteMany({ where: { buybackId: id } });
      await tx.buybackLine.createMany({
        data: this.toLineCreateInput(priced).map((l) => ({ ...l, buybackId: id })),
      });

      await tx.buybackPayment.deleteMany({ where: { buybackId: id } });
      await tx.buybackPayment.createMany({
        data: this.toPaymentCreateInput(payments.lines).map((p) => ({ ...p, buybackId: id })),
      });

      const saved = await tx.buyback.findUniqueOrThrow({
        where: { id },
        include: this.detailInclude,
      });

      await this.audit.record(
        {
          actorId: user.id,
          action: 'UPDATE',
          entity: 'Buyback',
          entityId: id,
          before: {
            source: existing.source,
            payableAmount: existing.payableAmount.toFixed(),
          },
          after: {
            source: nextSource,
            payableAmount: summary.totalPayable.toFixed(),
          },
          summary: `ແກ້ໄຂ Buyback ${existing.code} — ${summary.totalPayable.toFixed(0)} LAK`,
        },
        tx,
      );

      return saved;
    });

    return { ...updated, branch: summary.branch };
  }

  /**
   * payment ກົດ Approve / Reject (TOR §4.2 & §5.1).
   *
   * ເມື່ອ Payment Approve: ຕັດເງິນສົດ/ທະນາຄານທັນທີ ແລະ ປ່ຽນສະຖານະເປັນ COMPLETED
   * ເພື່ອໃຫ້ຄຳເກົ່າເຂົ້າໄປໃນໜ້າ "ຄຳເກົ່າທັງໝົດ" (payment/old-gold) ລໍຖ້າ Payment
   * ສົ່ງມອບເຂົ້າ Stock (OLD).
   */
  async review(
    id: string,
    dto: ReviewBuybackDto,
    user: AuthenticatedUser,
    openShiftId?: string,
  ) {
    const buyback = await this.prisma.buyback.findFirst({
      where: { id, deletedAt: null },
      include: {
        shift: { select: { id: true, status: true } },
        payments: true,
      },
    });
    if (!buyback) throw new NotFoundException('ບໍ່ພົບລາຍການ Buyback');

    const decisionStatus: ApprovalStatus = dto.decision === 'APPROVED' ? 'APPROVED' : 'REJECTED';
    this.approval.assertTransition(buyback.status, decisionStatus);
    const next: ApprovalStatus = dto.decision === 'APPROVED' ? 'COMPLETED' : 'REJECTED';

    const day = dto.decision === 'APPROVED' ? await this.businessDay.current() : null;
    const hasCashOrChange = buyback.payments.some(
      (p) => p.method === 'CASH' || dec(p.changeLak.toFixed()).gt(0),
    );

    return this.prisma.$transaction(async (tx) => {
      let cashShiftId: string | undefined;
      if (dto.decision === 'APPROVED') {
        cashShiftId = await this.cash.resolveCounterCashShiftId({
          actor: user,
          openShiftId,
          client: tx,
        });
        if (hasCashOrChange && !cashShiftId) {
          throw new BadRequestException(
            'ກະລຸນາເປີດກະ Payment ແລະ ເບີກເງິນເຂົ້າກະເປົ໋າເງິນສົດ (To Day) ກ່ອນອະນຸມັດລາຍການເງິນສົດ',
          );
        }
        await this.cash.assertShiftWalletAndBankFunds(
          cashShiftId,
          buyback.payments,
          `ການຈ່າຍ Buyback ${buyback.code}`,
          { excludeBuybackId: buyback.id, client: tx },
        );
      }

      const now = new Date();
      const claim = await tx.buyback.updateMany({
        where: { id, status: buyback.status, deletedAt: null },
        data: {
          status: next,
          approvedById: user.id,
          approvedAt: now,
          ...(dto.decision === 'APPROVED' ? { confirmedAt: now } : {}),
          rejectReason: dto.decision === 'REJECTED' ? (dto.reason ?? null) : null,
        },
      });
      if (claim.count !== 1) {
        throw new ConflictException('ສະຖານະລາຍການມີການປ່ຽນແປງແລ້ວ — ກະລຸນາໂຫຼດຄືນ');
      }

      if (dto.decision === 'APPROVED' && day) {
        // 1. Money leaves Payment's cash wallet (CASH) / Module Bank (BANK).
        //    Old gold enters Payment's Old Gold pool (payment/old-gold) and waits
        //    for Payment handover + Warehouse approval before entering Stock (OLD).
        await this.postCashAndBankOut(tx, {
          businessDayId: day.id,
          shiftId: cashShiftId ?? openShiftId ?? buyback.shiftId,
          buybackId: buyback.id,
          code: buyback.code,
          payments: buyback.payments,
          actorId: user.id,
        });
      }

      const updated = await tx.buyback.findUniqueOrThrow({ where: { id } });

      await this.audit.record(
        {
          actorId: user.id,
          action: dto.decision === 'APPROVED' ? 'APPROVE' : 'REJECT',
          entity: 'Buyback',
          entityId: id,
          before: { status: buyback.status },
          after: { status: next },
          summary:
            dto.decision === 'APPROVED'
              ? `ອະນຸມັດ Buyback ${buyback.code} — ຈ່າຍ ${buyback.payableAmount.toFixed(0)} LAK, ສົ່ງຄຳເຂົ້າໜ້າຄຳເກົ່າ`
              : `ປະຕິເສດ Buyback ${buyback.code}`,
        },
        tx,
      );

      await this.notifications.resolveByRef('Buyback', id, tx, ['BUYBACK_CREATED']);

      await this.notifications.notify(
        {
          kind: 'APPROVAL_RESULT',
          recipientUserId: buyback.createdById,
          title:
            dto.decision === 'APPROVED'
              ? `Buyback ${buyback.code} ຖືກອະນຸມັດ — ຈ່າຍເງິນ ແລະ ສົ່ງເຂົ້າໜ້າຄຳເກົ່າແລ້ວ`
              : `Buyback ${buyback.code} ຖືກປະຕິເສດ`,
          body: dto.reason ?? undefined,
          refType: 'Buyback',
          refId: id,
        },
        tx,
      );

      return updated;
    });
  }

  /**
   * ຮອງຮັບລາຍການເກົ່າທີ່ຄ້າງຢູ່ໃນສະຖານະ APPROVED ກ່ອນອັບເດດ: ຜູ້ປະເມີນ ກົດຢືນຢັນ -> COMPLETED.
   *
   * ຕັດເງິນສົດ/ທະນາຄານ ແລະ ສົ່ງຄຳເຂົ້າໜ້າຄຳເກົ່າ (payment/old-gold) — ບໍ່ລົງ Stock (OLD) ໂດຍກົງແລ້ວ.
   */
  async confirm(id: string, user: AuthenticatedUser, openShiftId?: string) {
    const buyback = await this.prisma.buyback.findFirst({
      where: { id, deletedAt: null },
      include: {
        shift: { select: { id: true, status: true } },
        payments: true,
        goldType: true,
        lines: { orderBy: { sortOrder: 'asc' } },
      },
    });
    if (!buyback) throw new NotFoundException('ບໍ່ພົບລາຍການ Buyback');

    this.assertCreatorOrManager(
      buyback.createdById,
      user,
      'ມີພຽງຜູ້ສ້າງລາຍການເທົ່ານັ້ນທີ່ຢືນຢັນໄດ້',
    );

    const effectiveShiftId =
      openShiftId ?? (buyback.shift.status === 'OPEN' ? buyback.shiftId : undefined);
    if (!effectiveShiftId) {
      throw new BadRequestException('ຕ້ອງເປີດກະກ່ອນຢືນຢັນ Buyback');
    }

    this.approval.assertTransition(buyback.status, 'COMPLETED');

    const day = await this.businessDay.current();
    const hasCashOrChange = buyback.payments.some(
      (p) => p.method === 'CASH' || dec(p.changeLak.toFixed()).gt(0),
    );

    return this.prisma.$transaction(async (tx) => {
      const cashShiftId = await this.cash.resolveCounterCashShiftId({
        actor: user,
        openShiftId,
        preferredUserId: buyback.approvedById ?? undefined,
        client: tx,
      });

      if (hasCashOrChange && !cashShiftId) {
        throw new BadRequestException(
          'ກະຂອງຜູ້ອະນຸມັດ (Payment) ຍັງບໍ່ໄດ້ເປີດ ຫຼື ປິດກະແລ້ວ — ບໍ່ສາມາດຕັດ/ຮັບເງິນສົດໃນກະເປົ໋າເງິນສົດ (To Day) ໄດ້',
        );
      }

      await this.cash.assertShiftWalletAndBankFunds(
        cashShiftId,
        buyback.payments,
        `ການຈ່າຍ Buyback ${buyback.code}`,
        { excludeBuybackId: buyback.id, client: tx },
      );

      const claim = await tx.buyback.updateMany({
        where: { id, status: 'APPROVED', deletedAt: null },
        data: { status: 'COMPLETED', confirmedAt: new Date() },
      });
      if (claim.count !== 1) {
        throw new ConflictException('ສະຖານະລາຍການມີການປ່ຽນແປງແລ້ວ — ກະລຸນາໂຫຼດຄືນ');
      }

      // 1. Money leaves Payment's cash wallet (CASH) / Module Bank (BANK).
      await this.postCashAndBankOut(tx, {
        businessDayId: day.id,
        shiftId: cashShiftId ?? effectiveShiftId,
        buybackId: buyback.id,
        code: buyback.code,
        payments: buyback.payments,
        actorId: user.id,
      });

      const goldG = buyback.lines.length
        ? buyback.lines.reduce((sum, l) => sum.plus(dec(l.weightG.toFixed()).mul(l.quantity)), dec(0))
        : dec(buyback.weightG.toFixed());
      const updated = await tx.buyback.findUniqueOrThrow({ where: { id } });

      await this.audit.record(
        {
          actorId: user.id,
          action: 'COMPLETE',
          entity: 'Buyback',
          entityId: id,
          before: { status: buyback.status },
          after: { status: 'COMPLETED' },
          summary: `ຢືນຢັນ Buyback ${buyback.code} — ຈ່າຍ ${buyback.payableAmount.toFixed(0)} LAK, ສົ່ງຄຳ ${goldG.toFixed()} g ເຂົ້າໜ້າຄຳເກົ່າ`,
        },
        tx,
      );

      return updated;
    });
  }

  /** ຍົກເລີກລາຍການກ່ອນທີ່ຈະ COMPLETED (`PENDING` ຫຼື `APPROVED`). */
  async cancel(id: string, dto: CancelBuybackDto, user: AuthenticatedUser) {
    const buyback = await this.prisma.buyback.findFirst({
      where: { id, deletedAt: null },
    });
    if (!buyback) throw new NotFoundException('ບໍ່ພົບລາຍການ Buyback');

    if (
      buyback.createdById !== user.id &&
      !['PAYMENT', 'ADMIN', 'MANAGER'].includes(user.role)
    ) {
      throw new ConflictException('ທ່ານບໍ່ມີສິດຍົກເລີກລາຍການນີ້');
    }

    this.approval.assertTransition(buyback.status, 'CANCELLED');

    return this.prisma.$transaction(async (tx) => {
      const claim = await tx.buyback.updateMany({
        where: { id, status: buyback.status, deletedAt: null },
        data: {
          status: 'CANCELLED',
          rejectReason: dto.reason?.trim() || buyback.rejectReason || null,
        },
      });
      if (claim.count !== 1) {
        throw new ConflictException('ສະຖານະລາຍການມີການປ່ຽນແປງແລ້ວ — ກະລຸນາໂຫຼດຄືນ');
      }

      const updated = await tx.buyback.findUniqueOrThrow({ where: { id } });

      await this.audit.record(
        {
          actorId: user.id,
          action: 'UPDATE',
          entity: 'Buyback',
          entityId: id,
          before: { status: buyback.status },
          after: { status: 'CANCELLED', reason: dto.reason ?? null },
          summary: `ຍົກເລີກ Buyback ${buyback.code}${dto.reason ? ` (${dto.reason})` : ''}`,
        },
        tx,
      );

      await this.notifications.resolveByRef('Buyback', id, tx, ['BUYBACK_CREATED']);

      if (buyback.createdById !== user.id) {
        await this.notifications.notify(
          {
            kind: 'APPROVAL_RESULT',
            recipientUserId: buyback.createdById,
            title: `Buyback ${buyback.code} ຖືກຍົກເລີກ`,
            body: dto.reason ?? undefined,
            refType: 'Buyback',
            refId: id,
          },
          tx,
        );
      }

      return updated;
    });
  }

  /** ຊຳລະຍອດຄ້າງຈ່າຍເພີ່ມເຕີມ (`outstandingAmount > 0`). */
  async addPayment(
    id: string,
    dto: SettleBuybackPaymentDto,
    user: AuthenticatedUser,
    openShiftId?: string,
  ) {
    const buyback = await this.prisma.buyback.findFirst({
      where: { id, deletedAt: null },
      include: { shift: { select: { id: true, status: true } } },
    });
    if (!buyback) throw new NotFoundException('ບໍ່ພົບລາຍການ Buyback');

    if (!['APPROVED', 'COMPLETED'].includes(buyback.status)) {
      throw new ConflictException('ຊຳລະເພີ່ມໄດ້ສະເພາະລາຍການທີ່ອະນຸມັດແລ້ວ ຫຼື ສຳເລັດແລ້ວ');
    }

    const outstanding = dec(buyback.outstandingAmount.toFixed());
    if (outstanding.lte(0)) {
      throw new BadRequestException('ລາຍການນີ້ບໍ່ມີຍອດຄ້າງຈ່າຍ');
    }

    await this.assertBankLegs(dto.payments);
    const context = await this.pricingContext.load();
    const resolved = this.resolvePayments(dto.payments, outstanding, context.rates);

    const effectiveShiftId =
      openShiftId ?? (buyback.shift.status === 'OPEN' ? buyback.shiftId : undefined);
    if (buyback.status === 'COMPLETED' && !effectiveShiftId) {
      throw new BadRequestException('ຕ້ອງເປີດກະກ່ອນບັນທຶກການຈ່າຍເງິນ');
    }

    const day = buyback.status === 'COMPLETED' ? await this.businessDay.current() : null;

    return this.prisma.$transaction(async (tx) => {
      let cashShiftId = effectiveShiftId;
      if (buyback.status === 'COMPLETED') {
        cashShiftId = await this.cash.resolveCounterCashShiftId({
          actor: user,
          openShiftId,
          preferredUserId: buyback.approvedById ?? undefined,
          client: tx,
        });
        await this.cash.assertShiftWalletAndBankFunds(
          cashShiftId,
          resolved.lines.map((l) => ({
            method: l.method,
            bankAccountId: l.bankAccountId ?? null,
            currency: l.currency,
            amount: l.amount,
          })),
          `ການຈ່າຍຄ້າງ Buyback ${buyback.code}`,
          { client: tx },
        );
      }
      const appliedLak = resolved.appliedLak;
      const nextPaid = dec(buyback.paidAmount.toFixed()).plus(appliedLak);
      const nextOutstanding = resolved.outstandingAmount;

      const claim = await tx.buyback.updateMany({
        where: {
          id,
          status: buyback.status,
          outstandingAmount: buyback.outstandingAmount,
          deletedAt: null,
        },
        data: {
          paidAmount: D(nextPaid),
          outstandingAmount: D(nextOutstanding.gt(0) ? nextOutstanding : dec(0)),
        },
      });
      if (claim.count !== 1) {
        throw new ConflictException('ຍອດຄ້າງຈ່າຍມີການປ່ຽນແປງແລ້ວ — ກະລຸນາໂຫຼດຄືນ');
      }

      const createdPayments = await Promise.all(
        this.toPaymentCreateInput(resolved.lines).map((p) =>
          tx.buybackPayment.create({ data: { ...p, buybackId: id } }),
        ),
      );

      if (buyback.status === 'COMPLETED' && day && (cashShiftId ?? effectiveShiftId)) {
        await this.postCashAndBankOut(tx, {
          businessDayId: day.id,
          shiftId: cashShiftId ?? effectiveShiftId!,
          buybackId: buyback.id,
          code: buyback.code,
          payments: createdPayments,
          actorId: user.id,
        });
      }

      await this.audit.record(
        {
          actorId: user.id,
          action: 'UPDATE',
          entity: 'Buyback',
          entityId: id,
          before: { outstandingAmount: outstanding.toFixed(0) },
          after: { outstandingAmount: nextOutstanding.toFixed(0) },
          summary: `ຊຳລະຄ້າງ Buyback ${buyback.code} — ${appliedLak.toFixed(0)} LAK`,
        },
        tx,
      );

      return tx.buyback.findUniqueOrThrow({
        where: { id },
        include: this.detailInclude,
      });
    });
  }

  /** Soft delete (ສະເພາະ PENDING / REJECTED / CANCELLED — ຫ້າມລຶບ COMPLETED). */
  async remove(id: string, user: AuthenticatedUser) {
    const buyback = await this.prisma.buyback.findFirst({
      where: { id, deletedAt: null },
    });
    if (!buyback) throw new NotFoundException('ບໍ່ພົບລາຍການ Buyback');

    this.assertCreatorOrManager(
      buyback.createdById,
      user,
      'ມີພຽງຜູ້ສ້າງລາຍການ ຫຼື ຜູ້ຈັດການ ເທົ່ານັ້ນທີ່ລຶບໄດ້',
    );
    if (!['PENDING', 'REJECTED', 'CANCELLED'].includes(buyback.status)) {
      throw new ConflictException('ລຶບໄດ້ສະເພາະລາຍການທີ່ຍັງບໍ່ອະນຸມັດ, ຖືກປະຕິເສດ ຫຼື ຍົກເລີກ');
    }

    return this.prisma.$transaction(async (tx) => {
      const claim = await tx.buyback.updateMany({
        where: { id, status: buyback.status, deletedAt: null },
        data: { deletedAt: new Date(), deletedById: user.id },
      });
      if (claim.count !== 1) {
        throw new ConflictException('ສະຖານະລາຍການມີການປ່ຽນແປງແລ້ວ — ກະລຸນາໂຫຼດຄືນ');
      }

      await this.audit.record(
        {
          actorId: user.id,
          action: 'DELETE',
          entity: 'Buyback',
          entityId: id,
          before: { code: buyback.code, status: buyback.status },
          summary: `ລຶບລາຍການ Buyback ${buyback.code}`,
        },
        tx,
      );

      await this.notifications.resolveByRef('Buyback', id, tx, ['BUYBACK_CREATED']);

      return { id, deleted: true };
    });
  }

  async list(status: ApprovalStatus | undefined, query: ListBuybackDto, user?: AuthenticatedUser) {
    const range = this.range.resolve(query, user);
    const timeWin = this.range.resolveTimeWindow(range, query);
    const q = query.search?.trim();

    /*
     * ລາຍການ Buyback ທີ່ຍັງຄ້າງດຳເນີນການ (PENDING / APPROVED / ຫຼື COMPLETED ທີ່ຍັງມີຍອດຄ້າງຈ່າຍ)
     * ຕ້ອງປາກົດຢູ່ໜ້າປະຫວັດຈົນກວ່າຈະສຳເລັດຄົບຖ້ວນ (Success), ເພື່ອບໍ່ໃຫ້ລາຍການຄ້າງຂ້າມມື້
     * ຫາຍໄປຈາກໜ້າຈໍເມື່ອຂຶ້ນມື້ໃໝ່ — ເຊັ່ນດຽວກັບ Module Order ແລະ ຝາກສິນຄ້າ.
     * ເມື່ອມີຕົວກອງຊ່ວງເວລາ (start_time / end_time), ກອງຕາມຊ່ວງ timestamp ທີ່ຂໍໂດຍກົງ.
     */
    const inRange = { createdAt: timeWin ?? HistoryRangeService.window(range) };
    const zero = D(dec(0));
    const stillOpen: Prisma.BuybackWhereInput = {
      status: { notIn: ['REJECTED', 'CANCELLED'] },
      OR: [{ status: { not: 'COMPLETED' } }, { outstandingAmount: { gt: zero } }],
    };

    const dateOrStatusWhere: Prisma.BuybackWhereInput = timeWin
      ? {
          ...inRange,
          ...(status ? { status } : {}),
        }
      : status
        ? {
            status,
            ...(status === 'REJECTED' || status === 'CANCELLED'
              ? inRange
              : status === 'COMPLETED'
                ? { OR: [inRange, { outstandingAmount: { gt: zero } }] }
                : {}),
          }
        : { OR: [inRange, stillOpen] };

    const andClauses: Prisma.BuybackWhereInput[] = [dateOrStatusWhere];
    if (query.source) andClauses.push({ source: query.source });
    if (q) {
      andClauses.push({
        OR: [
          { code: { contains: q, mode: 'insensitive' } },
          { customer: { phone: { contains: q, mode: 'insensitive' } } },
        ],
      });
    }

    const where: Prisma.BuybackWhereInput = {
      deletedAt: null,
      AND: andClauses,
    };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.buyback.findMany({
        where,
        include: this.detailInclude,
        orderBy: { createdAt: 'desc' },
        skip: range.skip,
        take: range.take,
      }),
      this.prisma.buyback.count({ where }),
    ]);

    // TOR History tables carry UPDATED BY.
    return this.range.page(await this.audit.withActorNames(rows), total, range);
  }

  async getOne(id: string, _user?: AuthenticatedUser) {
    const row = await this.prisma.buyback.findFirst({
      where: { id, deletedAt: null },
      include: this.detailInclude,
    });
    if (!row) throw new NotFoundException('ບໍ່ພົບລາຍການ Buyback');

    const [withActors] = await this.audit.withActorNames([row]);
    const audits = await this.audit.forEntity('Buyback', id);
    return { ...withActors, audits };
  }

  /* ---------------------------------------------------------------- *
   * Helpers
   * ---------------------------------------------------------------- */

  private readonly detailInclude = {
    customer: true,
    goldType: true,
    goldItem: true,
    // ແຖວໂອນ ຕ້ອງບອກໄດ້ວ່າ ເງິນອອກຈາກບັນຊີໃດ — ບໍ່ດັ່ງນັ້ນ ປະຫວັດຈະ
    // ແຍກ ສົດ/ໂອນ ບໍ່ອອກ.
    payments: { include: { bankAccount: { select: { nameLo: true } } } },
    // ລາຍການຄຳໃນບິນ — View ຕ້ອງເຫັນຄົບທຸກແຖວ.
    lines: {
      include: { goldType: { select: { nameLo: true } }, goldItem: { select: { nameLo: true } } },
      orderBy: { sortOrder: 'asc' as const },
    },
  } satisfies Prisma.BuybackInclude;

  private assertCreatorOrManager(
    createdById: string,
    user: AuthenticatedUser,
    message: string,
  ) {
    if (createdById !== user.id && !['ADMIN', 'MANAGER'].includes(user.role)) {
      throw new ConflictException(message);
    }
  }

  private toLineCreateInput(
    priced: Awaited<ReturnType<BuybackService['priceLines']>>,
  ) {
    return priced.map((p) => ({
      goldTypeId: p.line.goldTypeId,
      goldItemId: p.line.goldItemId ?? null,
      weightG: new Prisma.Decimal(dec(p.line.weightG).toFixed()),
      quantity: p.line.quantity,
      goldPercent: p.line.goldPercent
        ? new Prisma.Decimal(dec(p.line.goldPercent).toFixed())
        : null,
      shopBuybackPrice: D(p.result.shopBuybackPrice),
      deduction: D(p.result.deduction),
      payableAmount: D(p.result.payableAmount),
      branch: p.result.branch,
      sortOrder: p.index,
    }));
  }

  private toPaymentCreateInput(
    lines: ReturnType<BuybackService['resolvePayments']>['lines'],
  ) {
    return lines.map((line) => ({
      method: line.method,
      bankAccountId: line.bankAccountId ?? null,
      currency: line.currency,
      rate: D(line.rate),
      amount: D(line.amount),
      amountLak: D(line.amountLak),
      changeLak: D(line.changeLak),
    }));
  }

  private async postCashAndBankOut(
    tx: Prisma.TransactionClient,
    input: {
      businessDayId: string;
      shiftId: string;
      buybackId: string;
      code: string;
      payments: Array<{
        method: 'CASH' | 'BANK';
        bankAccountId: string | null;
        currency: 'LAK' | 'THB' | 'USD';
        amount: Prisma.Decimal;
        changeLak: Prisma.Decimal;
      }>;
      actorId: string;
    },
  ) {
    for (const payment of input.payments) {
      if (payment.method === 'CASH') {
        await tx.cashTransaction.create({
          data: {
            businessDayId: input.businessDayId,
            shiftId: input.shiftId,
            type: 'OUT',
            currency: payment.currency,
            amount: payment.amount,
            refType: 'Buyback',
            refId: input.buybackId,
            note: `ຈ່າຍ Buyback ${input.code}`,
            createdById: input.actorId,
          },
        });
      } else {
        // Checked at creation, re-checked here: a ໂອນ leg with no account
        // would otherwise take gold into stock without the money ever
        // leaving a bank balance.
        if (!payment.bankAccountId) {
          throw new BadRequestException(
            `ແຖວຈ່າຍແບບໂອນຂອງ ${input.code} ບໍ່ມີບັນຊີທະນາຄານ — ຢືນຢັນບໍ່ໄດ້`,
          );
        }
        await tx.bankTransaction.create({
          data: {
            businessDayId: input.businessDayId,
            bankAccountId: payment.bankAccountId,
            type: 'WITHDRAW',
            currency: payment.currency,
            amount: payment.amount,
            refType: 'Buyback',
            refId: input.buybackId,
            note: `ຈ່າຍ Buyback ${input.code}`,
            createdById: input.actorId,
          },
        });
      }

      // เງິນທອນ LAK ທີ່ລູກຄ້າທອນຄືນຮ້ານ ຕ້ອງບັນທຶກເຂົ້າ Module Cash ເພື່ອໃຫ້ຍອດຕົງກັບຄວາມຈິງ.
      if (dec(payment.changeLak.toFixed()).gt(0)) {
        await tx.cashTransaction.create({
          data: {
            businessDayId: input.businessDayId,
            shiftId: input.shiftId,
            type: 'IN',
            currency: 'LAK',
            amount: payment.changeLak,
            refType: 'Buyback',
            refId: input.buybackId,
            note: `ເງິນທອນ Buyback ${input.code}`,
            createdById: input.actorId,
          },
        });
      }
    }
  }

  /**
   * ສົດ ແລະ ໂອນ ເປັນສອງເສັ້ນທາງແຍກກັນ: a ສົດ leg settles against the drawer
   * of the open shift, a ໂອນ leg against one named bank account. One buyback
   * may carry both, so each leg is checked on its own.
   */
  private async assertBankLegs(lines: BuybackPaymentLineDto[]) {
    const bankLegs = lines.filter((line) => line.method === 'BANK');
    if (bankLegs.length === 0) return;

    if (bankLegs.some((line) => !line.bankAccountId)) {
      throw new BadRequestException('ການຈ່າຍແບບໂອນ ຕ້ອງເລືອກທະນາຄານ');
    }

    const ids = [...new Set(bankLegs.map((line) => line.bankAccountId!))];
    const open = await this.prisma.bankAccount.findMany({
      where: { id: { in: ids }, isActive: true },
      select: { id: true },
    });
    if (open.length !== ids.length) {
      throw new BadRequestException('ບັນຊີທະນາຄານທີ່ເລືອກບໍ່ມີ ຫຼື ຖືກປິດໃຊ້ງານແລ້ວ');
    }
  }

  private resolvePayments(
    lines: BuybackPaymentLineDto[],
    payableAmount: Decimal,
    rates: Parameters<typeof PricingContextService.rateFor>[0],
  ) {
    let lakLegsTotal = dec(0);
    let foreignLakTotal = dec(0);
    let hasCashLakLeg = false;

    const resolved = lines.map((line) => {
      if (line.method === 'BANK' && !line.bankAccountId) {
        throw new BadRequestException('ກະລຸນາເລືອກທະນາຄານ');
      }

      const rawAmount = dec(line.amount);
      if (!rawAmount.isFinite() || rawAmount.lte(0)) {
        throw new BadRequestException('ຈຳນວນເງິນຕ້ອງໃຫຍ່ກວ່າ 0');
      }
      if (line.method === 'CASH' && !rawAmount.isInteger()) {
        throw new BadRequestException('ຈຳນວນເງິນສົດຕ້ອງເປັນຈຳນວນເຕັມ (ບໍ່ມີທົດສະນິຍົມ)');
      }

      const isCashLak = line.method === 'CASH' && line.currency === 'LAK';
      const amount = isCashLak ? roundDownCashLak(rawAmount) : rawAmount;
      if (amount.lte(0)) {
        throw new BadRequestException('ຈຳນວນເງິນສົດ LAK ຕ້ອງຢ່າງໜ້ອຍ 500 LAK');
      }
      if (isCashLak) hasCashLakLeg = true;

      const rate = PricingContextService.rateFor(rates, line.currency, 'buyback');
      const amountLak = amount.mul(rate);

      if (line.currency === 'LAK') {
        lakLegsTotal = lakLegsTotal.plus(amount);
      } else {
        foreignLakTotal = foreignLakTotal.plus(amountLak);
      }

      return { ...line, rate, amount, amountLak, changeLak: dec(0) };
    });

    // §5.1: total LAK paid out across all LAK legs may not exceed the amount owed.
    if (lakLegsTotal.gt(payableAmount)) {
      throw new BadRequestException(
        `ຈຳນວນເງິນ LAK (${lakLegsTotal.toFixed(0)}) ຕ້ອງບໍ່ເກີນລວມເງິນທີ່ຕ້ອງຈ່າຍ (${payableAmount.toFixed(0)})`,
      );
    }

    if (lakLegsTotal.gt(0) && foreignLakTotal.gte(payableAmount)) {
      throw new BadRequestException('ຍອດສະກຸນເງິນຕ່າງປະເທດຄົບຍອດແລ້ວ ບໍ່ຄວນຈ່າຍ LAK ເພີ່ມ');
    }

    const totalLak = resolved.reduce((sum, line) => sum.plus(line.amountLak), dec(0));
    if (totalLak.gt(payableAmount)) {
      throw new BadRequestException(
        `ຈຳນວນເງິນທີ່ຈ່າຍລວມ (${totalLak.toFixed(0)} LAK) ຕ້ອງບໍ່ເກີນລວມເງິນທີ່ຕ້ອງຈ່າຍ (${payableAmount.toFixed(0)} LAK)`,
      );
    }

    const settlement = resolveBuybackLakSettlement(payableAmount, totalLak);
    const change = settlement.changeLak;

    // Change is LAK-only and is attributed to the last foreign-currency leg (or last leg).
    if (change.gt(0) && resolved.length > 0) {
      const targetIdx =
        [...resolved].reverse().findIndex((l) => l.currency !== 'LAK');
      const idx = targetIdx >= 0 ? resolved.length - 1 - targetIdx : resolved.length - 1;
      resolved[idx]!.changeLak = change;
    }

    return {
      lines: resolved,
      totalLak,
      changeLak: change,
      appliedLak: settlement.appliedLak,
      outstandingAmount: settlement.remainingLak,
    };
  }

  /** Atomic, sequential code in Vientiane local business date: BB-YYMMDD-NNN. */
  private async nextCode(tx: Prisma.TransactionClient): Promise<string> {
    const today = BusinessDayService.toDateOnly();
    const yymmdd =
      String(today.getUTCFullYear()).slice(2) +
      String(today.getUTCMonth() + 1).padStart(2, '0') +
      String(today.getUTCDate()).padStart(2, '0');
    const prefix = `BB-${yymmdd}`;
    const scope = `BUYBACK_${yymmdd}`;

    for (let attempt = 0; attempt < 50; attempt++) {
      const rows = await tx.$queryRaw<{ next: number }[]>`
        INSERT INTO code_sequences (scope, next, "updatedAt")
        VALUES (${scope}, 2, NOW())
        ON CONFLICT (scope)
        DO UPDATE SET next = code_sequences.next + 1, "updatedAt" = NOW()
        RETURNING code_sequences.next - 1 AS next
      `;
      const seq = rows[0]?.next;
      if (seq === undefined) {
        throw new InternalServerErrorException('ອອກລະຫັດອັດຕະໂນມັດບໍ່ສຳເລັດ');
      }
      const code = `${prefix}-${String(seq).padStart(3, '0')}`;
      const taken = await tx.buyback.findUnique({ where: { code }, select: { id: true } });
      if (!taken) return code;
    }

    throw new InternalServerErrorException('ອອກລະຫັດ Buyback ບໍ່ສຳເລັດ');
  }
}
