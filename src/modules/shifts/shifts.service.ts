import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { dec, type Decimal } from '@kpv/domain';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../common/services/audit.service';
import { ApprovalService } from '../../common/services/approval.service';
import { BusinessDayService } from '../../common/services/business-day.service';
import { StockLedgerService } from '../../common/services/stock-ledger.service';
import { NotificationsService } from '../notifications/notifications.service';
import { CashService } from '../cash/cash.service';
import { StockService } from '../stock/stock.service';
import type { AuthenticatedUser } from '../../common/decorators/current-user.decorator';
import type { CloseShiftDto, ReviewShiftDto } from './dto/shift.dto';

/**
 * ເປີດກະ / ປິດກະ (TOR §4, §5).
 *
 * The rule that matters is one shift per user per business day: once closed,
 * a cashier cannot reopen and keep transacting on the same day. That is
 * enforced by the unique (userId, businessDayId) constraint plus the status
 * check below, and read at request time by ShiftGuard.
 */
@Injectable()
export class ShiftsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly approval: ApprovalService,
    private readonly businessDay: BusinessDayService,
    private readonly notifications: NotificationsService,
    private readonly stockLedger: StockLedgerService,
    private readonly cash: CashService,
    private readonly stock: StockService,
  ) {}

  /** The caller's shift for today, if any. */
  async currentFor(userId: string) {
    const day = await this.businessDay.current();
    return this.prisma.shift.findUnique({
      where: { userId_businessDayId: { userId, businessDayId: day.id } },
      include: { closingBalances: true },
    });
  }

  private formatBusinessDate(date: Date): string {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${pad(date.getUTCDate())}/${pad(date.getUTCMonth() + 1)}/${date.getUTCFullYear()}`;
  }

  /**
   * ຖ້າຜູ້ໃຊ້ລືມກົດ "ປິດກະ" ໃນມື້ກ່ອນໜ້າ, ເມື່ອເປີດກະໃໝ່ໃນມື້ຖັດໄປ
   * ຍອດເງິນຄົງເຫຼືອໃນກະເປົ໋າຈະຖືກຍົກມາໃສ່ກະໃໝ່ອັດຕະໂນມັດ ແລະ ປິດກະເກົ່າລົງ
   * ເພື່ອບໍ່ໃຫ້ຍອດຕົກຄ້າງ ຫຼື ນັບຊ້ຳ.
   */
  private async carryOverUnclosedShifts(
    tx: Prisma.TransactionClient,
    user: AuthenticatedUser,
    newShift: { id: string },
    todayBusinessDayId: string,
  ): Promise<Array<{ shiftId: string; date: string; balances: Array<{ currency: string; amount: string }> }>> {
    const priorOpenShifts = await tx.shift.findMany({
      where: {
        userId: user.id,
        id: { not: newShift.id },
        status: 'OPEN',
        closedAt: null,
      },
      include: { businessDay: { select: { date: true } } },
      orderBy: { openedAt: 'asc' },
    });

    const carriedFrom: Array<{
      shiftId: string;
      date: string;
      balances: Array<{ currency: string; amount: string }>;
    }> = [];

    for (const oldShift of priorOpenShifts) {
      await tx.$queryRaw`SELECT id FROM shifts WHERE id = ${oldShift.id} FOR UPDATE`;
      const freshOldShift = await tx.shift.findUnique({
        where: { id: oldShift.id },
        select: { id: true, status: true, closedAt: true, note: true, businessDayId: true },
      });
      if (!freshOldShift || freshOldShift.status !== 'OPEN' || freshOldShift.closedAt !== null) {
        continue;
      }

      const oldDateStr = this.formatBusinessDate(oldShift.businessDay.date);
      const oldBalances = await this.cash.calculateShiftWalletBalance(oldShift.id, tx);
      const movedLines: Array<{ currency: string; amount: string }> = [];

      for (const b of oldBalances) {
        const amt = dec(b.balance);
        if (amt.eq(0)) continue;

        const isPositive = amt.gt(0);
        const absDecimal = new Prisma.Decimal(amt.abs().toFixed());

        await tx.cashTransaction.create({
          data: {
            businessDayId: freshOldShift.businessDayId,
            shiftId: oldShift.id,
            type: isPositive ? 'OUT' : 'IN',
            currency: b.currency,
            amount: absDecimal,
            refType: 'ShiftCarryOver',
            refId: newShift.id,
            note: `ຍົກຍອດໄປກະໃໝ່ (ວັນທີ ${oldDateStr})`,
            createdById: user.id,
          },
        });

        await tx.cashTransaction.create({
          data: {
            businessDayId: todayBusinessDayId,
            shiftId: newShift.id,
            type: isPositive ? 'IN' : 'OUT',
            currency: b.currency,
            amount: absDecimal,
            refType: 'ShiftCarryOver',
            refId: oldShift.id,
            note: `ຍອດຍົກມາຈາກກະວັນທີ ${oldDateStr} (ບໍ່ໄດ້ປິດກະ)`,
            createdById: user.id,
          },
        });

        movedLines.push({ currency: b.currency, amount: amt.toFixed() });
      }

      // ຍ້າຍຄຳຮ້ອງ ເບີກ/ມອບເງິນ ທີ່ຍັງລໍຖ້າອະນຸມັດ ຫຼື ລໍຖ້າຢືນຢັນ Completed ມາກະໃໝ່
      await tx.cashRequest.updateMany({
        where: {
          shiftId: oldShift.id,
          status: { in: ['PENDING', 'APPROVED'] },
          deletedAt: null,
        },
        data: { shiftId: newShift.id },
      });

      const autoNote = 'ປິດກະອັດຕະໂນມັດ — ຍົກຍອດຄົງເຫຼືອໄປກະວັນຖັດໄປ';
      await tx.shift.update({
        where: { id: oldShift.id },
        data: {
          status: 'CLOSED',
          closedAt: new Date(),
          note: freshOldShift.note ? `${freshOldShift.note} · ${autoNote}` : autoNote,
        },
      });

      await this.audit.record(
        {
          actorId: user.id,
          action: 'UPDATE',
          entity: 'Shift',
          entityId: oldShift.id,
          before: { status: freshOldShift.status },
          after: { status: 'CLOSED', carriedToShiftId: newShift.id, balances: movedLines },
          summary: `ປິດກະວັນທີ ${oldDateStr} ອັດຕະໂນມັດ ແລະ ຍົກຍອດໄປກະໃໝ່`,
        },
        tx,
      );

      carriedFrom.push({
        shiftId: oldShift.id,
        date: oldDateStr,
        balances: movedLines,
      });
    }

    return carriedFrom;
  }

  async open(user: AuthenticatedUser) {
    const day = await this.businessDay.current();

    return this.prisma.$transaction(async (tx) => {
      // Lock ແຖວ user ເພື່ອປ້ອງກັນການກົດເປີດກະຊ້ຳຊ້ອນ ແລະ ການຍົກຍອດຊ້ຳ
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${user.id} FOR UPDATE`;

      const existing = await tx.shift.findUnique({
        where: { userId_businessDayId: { userId: user.id, businessDayId: day.id } },
      });

      if (existing) {
        if (existing.status === 'OPEN') return existing;
        throw new ConflictException('ທ່ານໄດ້ປິດກະຂອງມື້ນີ້ແລ້ວ ບໍ່ສາມາດເປີດກະໃໝ່ໄດ້');
      }

      const shift = await tx.shift.create({
        data: { userId: user.id, businessDayId: day.id, status: 'OPEN' },
      });

      const carriedFrom = await this.carryOverUnclosedShifts(tx, user, shift, day.id);

      await this.audit.record(
        {
          actorId: user.id,
          action: 'CREATE',
          entity: 'Shift',
          entityId: shift.id,
          ...(carriedFrom.length > 0 ? { after: { carriedFrom } } : {}),
          summary:
            carriedFrom.length > 0
              ? `${user.fullName} ເປີດກະ (ຍົກຍອດຈາກກະກ່ອນໜ້າ)`
              : `${user.fullName} ເປີດກະ`,
        },
        tx,
      );

      return shift;
    });
  }

  /**
   * ປິດກະ. The shift moves to PENDING_APPROVAL and a notification goes to the
   * Financial Controller; the closing cash is not recognised in Module Cash
   * until that approval lands.
   */
  async close(user: AuthenticatedUser, dto: CloseShiftDto) {
    const shift = await this.currentFor(user.id);
    if (!shift) throw new NotFoundException('ຍັງບໍ່ໄດ້ເປີດກະ');
    if (shift.status !== 'OPEN') throw new ConflictException('ກະນີ້ຖືກປິດແລ້ວ');

    const roundLines = dto.goldHandover?.lines ?? [];
    const boiledIds = dto.goldHandover?.boiledBuybackIds ?? [];
    const hasGoldHandover = roundLines.length > 0 || boiledIds.length > 0;
    if (hasGoldHandover && !['PAYMENT', 'ADMIN', 'MANAGER'].includes(user.role)) {
      throw new ForbiddenException('ມີພຽງພະນັກງານການເງິນ ຫຼື ຜູ້ຈັດການເທົ່ານັ້ນທີ່ມອບຄຳໄດ້');
    }

    const day = await this.businessDay.current();

    const updated = await this.prisma.$transaction(async (tx) => {
      if (roundLines.length > 0) {
        await this.stock.createHandoverRoundInTx(
          tx,
          { lines: roundLines, note: dto.goldHandover?.note ?? dto.note ?? null },
          user,
          shift.id,
          day.id,
        );
      }
      if (boiledIds.length > 0) {
        await this.stock.createBoiledHandoverInTx(
          tx,
          boiledIds,
          dto.goldHandover?.note ?? dto.note ?? null,
          user,
          shift.id,
          day.id,
        );
      }

      // ຄຳນວນຍອດເງິນຄົງເຫຼືອຕົວຈິງໃນກະເປົ໋າ (wallet) ຈາກລະບົບ
      const systemBalances = await this.cash.calculateShiftWalletBalance(shift.id, tx);
      const systemBalanceMap = new Map(
        systemBalances.map((b) => [b.currency, dec(b.balance)]),
      );

      // ປ້ອງກັນການແກ້ໄຂຕົວເລກ: ຖ້າສົ່ງ balances ມາ ຕ້ອງກົງກັບຍອດຄົງເຫຼືອຕົວຈິງໃນລະບົບ
      if (dto.balances && dto.balances.length > 0) {
        for (const line of dto.balances) {
          const expected = systemBalanceMap.get(line.currency) ?? dec(0);
          if (!dec(line.amount).eq(expected)) {
            throw new BadRequestException(
              `ຍອດເງິນ ${line.currency} ບໍ່ກົງກັບຍອດຄົງເຫຼືອໃນລະບົບ (ລະບົບ: ${expected.toFixed()}, ສົ່ງມາ: ${line.amount}) — ບໍ່ອະນຸຍາດໃຫ້ແກ້ໄຂຍອດນັບໄດ້`,
            );
          }
        }

        for (const [curr, expected] of systemBalanceMap.entries()) {
          if (expected.gt(0)) {
            const provided = dto.balances.find((b) => b.currency === curr);
            if (!provided) {
              throw new BadRequestException(
                `ບໍ່ພົບຍອດເງິນ ${curr} ທີ່ມີຍອດຄົງເຫຼືອໃນລະບົບ (${expected.toFixed()})`,
              );
            }
          }
        }
      }

      await tx.shiftCashBalance.deleteMany({ where: { shiftId: shift.id } });
      for (const b of systemBalances) {
        await tx.shiftCashBalance.create({
          data: {
            shiftId: shift.id,
            currency: b.currency,
            amount: new Prisma.Decimal(dec(b.balance).toFixed()),
          },
        });
      }

      const result = await tx.shift.update({
        where: { id: shift.id },
        data: { status: 'PENDING_APPROVAL', closedAt: new Date(), note: dto.note ?? null },
        include: { closingBalances: true },
      });

      await this.audit.record(
        {
          actorId: user.id, action: 'UPDATE', entity: 'Shift', entityId: shift.id,
          before: { status: shift.status }, after: { status: result.status },
          summary: `${user.fullName} ປິດກະ`,
        },
        tx,
      );

      await this.notifications.notify(
        {
          kind: 'SHIFT_CLOSE',
          recipientRole: 'FINANCIAL_CONTROLLER',
          title: 'ມີການປິດກະລໍຖ້າອະນຸມັດ',
          body: `${user.fullName} ໄດ້ປິດກະ ກະລຸນາກວດສອບ ແລະ ອະນຸມັດ`,
          refType: 'Shift',
          refId: shift.id,
        },
        tx,
      );

      return result;
    });

    return updated;
  }

  /** Financial Controller approves or rejects a shift close (TOR §6). */
  async review(id: string, dto: ReviewShiftDto, reviewer: AuthenticatedUser) {
    if (!['ADMIN', 'MANAGER', 'FINANCIAL_CONTROLLER'].includes(reviewer.role)) {
      throw new ForbiddenException('ທ່ານບໍ່ມີສິດອະນຸມັດການປິດກະ');
    }

    const shift = await this.prisma.shift.findUnique({
      where: { id },
      include: { user: true, closingBalances: true },
    });
    if (!shift) throw new NotFoundException('ບໍ່ພົບກະ');
    if (shift.status !== 'PENDING_APPROVAL') {
      throw new ConflictException('ກະນີ້ບໍ່ໄດ້ຢູ່ໃນສະຖານະລໍຖ້າອະນຸມັດ');
    }

    const day = await this.businessDay.current();

    const updated = await this.prisma.$transaction(async (tx) => {
      const result = await tx.shift.update({
        where: { id },
        data: {
          status: dto.decision === 'APPROVED' ? 'CLOSED' : 'REJECTED',
          approvedById: reviewer.id,
          approvedAt: new Date(),
          rejectReason: dto.decision === 'REJECTED' ? (dto.reason ?? null) : null,
        },
      });

      if (dto.decision === 'APPROVED') {
        // §4.1 — ຍອດ LAK, THB, USD ຈະເຂົ້າຄັງ Module Cash.
        // Posted on approval, not at close: until the Financial Controller
        // has counted it, the cashier's declared figure is a claim, not cash.
        for (const balance of shift.closingBalances) {
          if (balance.amount.lte(0)) continue;
          await tx.cashTransaction.create({
            data: {
              businessDayId: day.id,
              shiftId: shift.id,
              type: 'IN',
              currency: balance.currency,
              amount: balance.amount,
              refType: 'ShiftClose',
              refId: shift.id,
              note: `ປິດກະ ${shift.user.fullName}`,
              createdById: reviewer.id,
            },
          });
        }

        // §4.2 — ຄຳເກົ່າຈາກ Buyback ແລະ Exchange ຈະຜ່ານໜ້າ "ຄຳເກົ່າທັງໝົດ" (payment/old-gold)
        // ແລະ ລໍຖ້າ Payment ສົ່ງມອບ (GoldHandover) + ສາງກົດຮັບ ຈຶ່ງຄ່ອຍເຂົ້າ Module Stock (OLD)
        // (ບໍ່ລົງ Stock (OLD) ອັດຕະໂນມັດຕອນປິດກະ Valuer/Payment ເພື່ອບໍ່ໃຫ້ລົງຊ້ຳ ຫຼື ຂ້າມຂັ້ນຕອນສາງ).
      }

      await this.audit.record(
        {
          actorId: reviewer.id,
          action: dto.decision === 'APPROVED' ? 'APPROVE' : 'REJECT',
          entity: 'Shift',
          entityId: id,
          summary: `${dto.decision === 'APPROVED' ? 'ອະນຸມັດ' : 'ປະຕິເສດ'}ການປິດກະຂອງ ${shift.user.fullName}`,
        },
        tx,
      );

      await this.notifications.resolveByRef('Shift', id, tx, ['SHIFT_CLOSE']);

      await this.notifications.notify(
        {
          kind: 'APPROVAL_RESULT',
          recipientUserId: shift.userId,
          title: dto.decision === 'APPROVED' ? 'ການປິດກະຖືກອະນຸມັດ' : 'ການປິດກະຖືກປະຕິເສດ',
          body: dto.reason ?? undefined,
          refType: 'Shift',
          refId: id,
        },
        tx,
      );

      return result;
    });

    return updated;
  }

  /** Shifts awaiting the Financial Controller (TOR §6 Notification Center). */
  pending() {
    return this.prisma.shift.findMany({
      where: { status: 'PENDING_APPROVAL' },
      include: { user: true, closingBalances: true, businessDay: true },
      orderBy: { closedAt: 'asc' },
    });
  }
}
