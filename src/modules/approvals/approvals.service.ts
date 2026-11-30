import { Injectable } from '@nestjs/common';
import type { ApprovalStatus, Currency, PaymentMethod, Prisma } from '@prisma/client';
import { dec } from '@kpv/domain';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../common/services/audit.service';
import { HistoryRangeService, MAX_EXPORT_ROWS } from '../../common/services/history-range.service';
import type { AuthenticatedUser } from '../../common/decorators/current-user.decorator';
import type {
  ApprovalHistoryType,
  FcApprovalHistoryType,
  ListApprovalsHistoryDto,
  ListFcApprovalsHistoryDto,
  ListStockApprovalsHistoryDto,
  StockApprovalHistoryType,
} from './dto/approvals.dto';

export interface ApprovalHistoryLeg {
  id: string;
  method: PaymentMethod;
  bankAccountId: string | null;
  bankNameLo: string | null;
  currency: Currency;
  amount: string;
  amountLak: string;
  changeLak: string;
}

export interface ApprovalHistoryLine {
  id: string;
  label: string;
  weightG: string;
  quantity: number;
  amountLak: string | null;
}

export interface ApprovalHistoryRecord {
  id: string;
  type: ApprovalHistoryType;
  code: string;
  decision: 'APPROVED' | 'REJECTED' | 'CANCELLED';
  status: ApprovalStatus;
  createdAt: Date;
  approvedAt: Date | null;
  confirmedAt: Date | null;
  settledAt: Date | null;
  rejectReason: string | null;
  customerPhone: string;
  detailSummary: string;
  amountLak: string;
  sellPrice: string | null;
  downPayment: string | null;
  outstanding: string | null;
  createdById: string;
  approvedById: string | null;
  legs: ApprovalHistoryLeg[];
  lines: ApprovalHistoryLine[];
}

export interface StockApprovalHistoryLine {
  id: string;
  label: string;
  weightG: string;
  quantity: number;
  goldG: string;
  costLak: string | null;
  goldPercent: string | null;
}

export interface StockApprovalHistoryRecord {
  id: string;
  type: StockApprovalHistoryType;
  code: string;
  decision: 'APPROVED' | 'REJECTED' | 'CANCELLED';
  status: ApprovalStatus;
  createdAt: Date;
  approvedAt: Date | null;
  rejectReason: string | null;
  note: string | null;
  scope: 'NEW' | 'OLD' | null;
  partnerName: string | null;
  partnerType: string | null;
  cabinetName: string | null;
  transformType: string | null;
  goldPercent: string | null;
  expectedReturnG: string | null;
  goldTypeName: string | null;
  roundNo: number | null;
  grossWeightG: string | null;
  pureWeightG: string | null;
  glassWeightG: string | null;
  shortfallG: string | null;
  weightG: string;
  totalQuantity: number;
  amountLak: string | null;
  detailSummary: string;
  createdById: string;
  approvedById: string | null;
  lines: StockApprovalHistoryLine[];
}

export interface FcApprovalHistoryRecord {
  id: string;
  type: FcApprovalHistoryType;
  direction: 'WITHDRAW' | 'HANDOVER' | null;
  decision: 'APPROVED' | 'REJECTED';
  status: string;
  createdAt: Date;
  approvedAt: Date | null;
  completedAt: Date | null;
  openedAt: Date | null;
  closedAt: Date | null;
  businessDate: string | null;
  rejectReason: string | null;
  note: string | null;
  requesterName: string;
  requesterRole: string;
  lakAmount: string;
  thbAmount: string;
  usdAmount: string;
  lines: Array<{ currency: Currency; amount: string }>;
  createdById: string;
  approvedById: string | null;
}

function fmtWeight(v: Prisma.Decimal | string | number): string {
  const s = typeof v === 'object' && 'toFixed' in v ? v.toFixed() : String(v);
  return dec(s).toFixed();
}

function normalizeDecision(status: ApprovalStatus): 'APPROVED' | 'REJECTED' | 'CANCELLED' {
  if (status === 'REJECTED') return 'REJECTED';
  if (status === 'CANCELLED') return 'CANCELLED';
  return 'APPROVED';
}

/**
 * Unified Payment Approval History (TOR §4.2).
 *
 * Addresses the 3 gaps of querying /buyback, /exchange, /credit separately:
 *  1. Single endpoint for Buyback, Exchange, and Credit approval history.
 *  2. Filters by `approvedAt` (when Payment reviewed), falling back to `createdAt`
 *     only for legacy rows with `approvedAt = null`, so items created yesterday
 *     and approved today appear on today's history.
 *  3. Normalizes `decision` (`APPROVED` | `REJECTED`) across modules even though
 *     Buyback/Exchange use `APPROVED`/`COMPLETED` and Credit transitions to `COMPLETED`.
 */
@Injectable()
export class ApprovalsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly range: HistoryRangeService,
  ) {}

  async history(query: ListApprovalsHistoryDto, user?: AuthenticatedUser) {
    const range = this.range.resolve(query, user);
    const timeWin = this.range.resolveTimeWindow(range, query);
    const window = timeWin ?? HistoryRangeService.window(range);

    const statusFilter = this.resolveStatusFilter(query);
    const dateFilter = {
      OR: [
        { approvedAt: window },
        { approvedAt: null, createdAt: window },
      ],
    };

    const q = query.search?.trim();
    const matchedUserIds = q
      ? (
          await this.prisma.user.findMany({
            where: { fullName: { contains: q, mode: 'insensitive' } },
            select: { id: true },
          })
        ).map((u) => u.id)
      : [];

    const searchClause = q
      ? {
          OR: [
            { code: { contains: q, mode: 'insensitive' as const } },
            { customer: { phone: { contains: q, mode: 'insensitive' as const } } },
            { rejectReason: { contains: q, mode: 'insensitive' as const } },
            ...(matchedUserIds.length > 0
              ? [
                  { createdById: { in: matchedUserIds } },
                  { approvedById: { in: matchedUserIds } },
                ]
              : []),
          ],
        }
      : undefined;

    const fetchTake = range.all ? MAX_EXPORT_ROWS : range.skip + range.take;
    const includeBuyback = !query.type || query.type === 'BUYBACK';
    const includeExchange = !query.type || query.type === 'EXCHANGE';
    const includeCredit = !query.type || query.type === 'CREDIT';

    const [buybackRes, exchangeRes, creditRes] = await Promise.all([
      includeBuyback
        ? this.fetchBuybacks(statusFilter, dateFilter, searchClause, fetchTake)
        : Promise.resolve({ rows: [] as ApprovalHistoryRecord[], total: 0 }),
      includeExchange
        ? this.fetchExchanges(statusFilter, dateFilter, searchClause, fetchTake)
        : Promise.resolve({ rows: [] as ApprovalHistoryRecord[], total: 0 }),
      includeCredit
        ? this.fetchCredits(statusFilter, dateFilter, searchClause, fetchTake)
        : Promise.resolve({ rows: [] as ApprovalHistoryRecord[], total: 0 }),
    ]);

    const merged = [...buybackRes.rows, ...exchangeRes.rows, ...creditRes.rows].sort((a, b) => {
      const ta = (a.approvedAt ?? a.createdAt).getTime();
      const tb = (b.approvedAt ?? b.createdAt).getTime();
      return tb - ta || b.code.localeCompare(a.code);
    });

    const total = buybackRes.total + exchangeRes.total + creditRes.total;
    const sliced = merged.slice(range.skip, range.skip + range.take);
    const withActors = await this.audit.withActorNames(sliced);

    return this.range.page(withActors, total, range);
  }

  private resolveStatusFilter(query: { status?: string; decision?: string }) {
    if (query.status) {
      if (query.status === 'CANCELLED') {
        return { status: 'CANCELLED' as ApprovalStatus, approvedAt: { not: null } };
      }
      return { status: query.status as ApprovalStatus };
    }
    if (query.decision === 'APPROVED') {
      return { status: { in: ['APPROVED', 'COMPLETED'] as ApprovalStatus[] } };
    }
    if (query.decision === 'REJECTED') {
      return { status: 'REJECTED' as ApprovalStatus };
    }
    return {
      OR: [
        { status: { in: ['APPROVED', 'COMPLETED', 'REJECTED'] as ApprovalStatus[] } },
        { status: 'CANCELLED' as ApprovalStatus, approvedAt: { not: null } },
      ],
    };
  }

  private async fetchBuybacks(
    statusFilter: Prisma.BuybackWhereInput,
    dateFilter: Prisma.BuybackWhereInput,
    searchClause: Prisma.BuybackWhereInput | undefined,
    take: number,
  ): Promise<{ rows: ApprovalHistoryRecord[]; total: number }> {
    const where: Prisma.BuybackWhereInput = {
      deletedAt: null,
      AND: [statusFilter, dateFilter, ...(searchClause ? [searchClause] : [])],
    };

    const [rows, total] = await this.prisma.$transaction([
      this.prisma.buyback.findMany({
        where,
        include: {
          customer: { select: { phone: true } },
          goldType: { select: { nameLo: true } },
          goldItem: { select: { nameLo: true } },
          payments: { include: { bankAccount: { select: { nameLo: true } } } },
          lines: {
            include: {
              goldType: { select: { nameLo: true } },
              goldItem: { select: { nameLo: true } },
            },
            orderBy: { sortOrder: 'asc' },
          },
        },
        orderBy: [{ approvedAt: 'desc' }, { createdAt: 'desc' }],
        take,
      }),
      this.prisma.buyback.count({ where }),
    ]);

    return {
      total,
      rows: rows.map((r) => {
        const lineCount = r.lines.length;
        const baseSummary = `${r.goldType.nameLo} · ${fmtWeight(r.weightG)} g`;
        return {
          id: r.id,
          type: 'BUYBACK',
          code: r.code,
          decision: normalizeDecision(r.status),
          status: r.status,
          createdAt: r.createdAt,
          approvedAt: r.approvedAt,
          confirmedAt: r.confirmedAt,
          settledAt: null,
          rejectReason: r.rejectReason,
          customerPhone: r.customer.phone,
          detailSummary: lineCount > 1 ? `${baseSummary} (${lineCount} ແຖວ)` : baseSummary,
          amountLak: r.payableAmount.toFixed(),
          sellPrice: null,
          downPayment: null,
          outstanding: null,
          createdById: r.createdById,
          approvedById: r.approvedById,
          legs: r.payments.map((p) => ({
            id: p.id,
            method: p.method,
            bankAccountId: p.bankAccountId,
            bankNameLo: p.bankAccount?.nameLo ?? null,
            currency: p.currency,
            amount: p.amount.toFixed(),
            amountLak: p.amountLak.toFixed(),
            changeLak: p.changeLak.toFixed(),
          })),
          lines:
            r.lines.length > 0
              ? r.lines.map((l) => ({
                  id: l.id,
                  label: l.goldItem?.nameLo
                    ? `${l.goldType.nameLo} · ${l.goldItem.nameLo}`
                    : l.goldType.nameLo,
                  weightG: l.weightG.toFixed(),
                  quantity: l.quantity,
                  amountLak: l.payableAmount.toFixed(),
                }))
              : [
                  {
                    id: r.id,
                    label: r.goldItem?.nameLo
                      ? `${r.goldType.nameLo} · ${r.goldItem.nameLo}`
                      : r.goldType.nameLo,
                    weightG: r.weightG.toFixed(),
                    quantity: r.quantity,
                    amountLak: r.payableAmount.toFixed(),
                  },
                ],
        };
      }),
    };
  }

  private async fetchExchanges(
    statusFilter: Prisma.GoldExchangeWhereInput,
    dateFilter: Prisma.GoldExchangeWhereInput,
    searchClause: Prisma.GoldExchangeWhereInput | undefined,
    take: number,
  ): Promise<{ rows: ApprovalHistoryRecord[]; total: number }> {
    const where: Prisma.GoldExchangeWhereInput = {
      deletedAt: null,
      AND: [statusFilter, dateFilter, ...(searchClause ? [searchClause] : [])],
    };

    const [rows, total] = await this.prisma.$transaction([
      this.prisma.goldExchange.findMany({
        where,
        include: {
          customer: { select: { phone: true } },
          oldLines: {
            include: {
              goldType: { select: { nameLo: true } },
              goldItem: { select: { nameLo: true } },
            },
          },
          newLines: {
            include: {
              goldSku: { select: { fullSkuName: true } },
            },
          },
          payments: { include: { bankAccount: { select: { nameLo: true } } } },
        },
        orderBy: [{ approvedAt: 'desc' }, { createdAt: 'desc' }],
        take,
      }),
      this.prisma.goldExchange.count({ where }),
    ]);

    return {
      total,
      rows: rows.map((r) => {
        const oldW = r.oldLines.reduce(
          (sum, l) => sum.plus(dec(l.weightG.toFixed()).mul(l.quantity)),
          dec(0),
        );
        const newW = r.newLines.reduce(
          (sum, l) => sum.plus(dec(l.weightG.toFixed()).mul(l.quantity)),
          dec(0),
        );
        const txnLabel = r.txnType === 'FREE_EXCHANGE' ? 'ປ່ຽນຟຣີ' : 'ປ່ຽນເປັນເງິນ';
        const detailSummary =
          oldW.gt(0) || newW.gt(0)
            ? `${txnLabel} (${oldW.toFixed()} → ${newW.toFixed()} g)`
            : txnLabel;

        return {
          id: r.id,
          type: 'EXCHANGE',
          code: r.code,
          decision: normalizeDecision(r.status),
          status: r.status,
          createdAt: r.createdAt,
          approvedAt: r.approvedAt,
          confirmedAt: null,
          settledAt: null,
          rejectReason: r.rejectReason,
          customerPhone: r.customer.phone,
          detailSummary,
          amountLak: r.totalPayable.toFixed(),
          sellPrice: null,
          downPayment: null,
          outstanding: null,
          createdById: r.createdById,
          approvedById: r.approvedById,
          legs: r.payments.map((p) => ({
            id: p.id,
            method: p.method,
            bankAccountId: p.bankAccountId,
            bankNameLo: p.bankAccount?.nameLo ?? null,
            currency: p.currency,
            amount: p.amount.toFixed(),
            amountLak: p.amountLak.toFixed(),
            changeLak: p.changeLak.toFixed(),
          })),
          lines: [
            ...r.oldLines.map((l) => ({
              id: `old:${l.id}`,
              label: `ຄຳເກົ່າ: ${l.goldType.nameLo}${l.goldItem?.nameLo ? ` · ${l.goldItem.nameLo}` : ''}`,
              weightG: l.weightG.toFixed(),
              quantity: l.quantity,
              amountLak: l.shopBuybackPrice.toFixed(),
            })),
            ...r.newLines.map((l) => ({
              id: `new:${l.id}`,
              label: `ຄຳໃໝ່: ${l.goldSku.fullSkuName}`,
              weightG: l.weightG.toFixed(),
              quantity: l.quantity,
              amountLak: null,
            })),
          ],
        };
      }),
    };
  }

  private async fetchCredits(
    statusFilter: Prisma.GoldCreditWhereInput,
    dateFilter: Prisma.GoldCreditWhereInput,
    searchClause: Prisma.GoldCreditWhereInput | undefined,
    take: number,
  ): Promise<{ rows: ApprovalHistoryRecord[]; total: number }> {
    const where: Prisma.GoldCreditWhereInput = {
      deletedAt: null,
      AND: [statusFilter, dateFilter, ...(searchClause ? [searchClause] : [])],
    };

    const [rows, total] = await this.prisma.$transaction([
      this.prisma.goldCredit.findMany({
        where,
        include: {
          customer: { select: { phone: true } },
          goldItem: { select: { nameLo: true } },
          lines: {
            include: { goldItem: { select: { nameLo: true } } },
            orderBy: { sortOrder: 'asc' },
          },
          receipts: {
            include: { bankAccount: { select: { nameLo: true } } },
            orderBy: { createdAt: 'asc' },
          },
        },
        orderBy: [{ approvedAt: 'desc' }, { createdAt: 'desc' }],
        take,
      }),
      this.prisma.goldCredit.count({ where }),
    ]);

    return {
      total,
      rows: rows.map((r) => {
        const lineCount = r.lines.length;
        const baseSummary = `${r.goldItem.nameLo} · ${fmtWeight(r.weightG)} g`;
        return {
          id: r.id,
          type: 'CREDIT',
          code: r.code,
          decision: normalizeDecision(r.status),
          status: r.status,
          createdAt: r.createdAt,
          approvedAt: r.approvedAt,
          confirmedAt: null,
          settledAt: r.settledAt,
          rejectReason: r.rejectReason,
          customerPhone: r.customer.phone,
          detailSummary: lineCount > 1 ? `${baseSummary} (${lineCount} ແຖວ)` : baseSummary,
          amountLak: r.sellPrice.toFixed(),
          sellPrice: r.sellPrice.toFixed(),
          downPayment: r.downPayment.toFixed(),
          outstanding: r.outstanding.toFixed(),
          createdById: r.createdById,
          approvedById: r.approvedById,
          legs: r.receipts.map((rc) => ({
            id: rc.id,
            method: rc.method,
            bankAccountId: rc.bankAccountId,
            bankNameLo: rc.bankAccount?.nameLo ?? null,
            currency: rc.currency,
            amount: rc.amount.toFixed(),
            amountLak: rc.amountLak.toFixed(),
            changeLak: rc.changeLak.toFixed(),
          })),
          lines:
            r.lines.length > 0
              ? r.lines.map((l) => ({
                  id: l.id,
                  label: l.goldItem.nameLo,
                  weightG: l.weightG.toFixed(),
                  quantity: l.quantity,
                  amountLak: l.sellPrice.toFixed(),
                }))
              : [
                  {
                    id: r.id,
                    label: r.goldItem.nameLo,
                    weightG: r.weightG.toFixed(),
                    quantity: r.quantity,
                    amountLak: r.sellPrice.toFixed(),
                  },
                ],
        };
      }),
    };
  }

  /* ---------------------------------------------------------------- *
   * Stock Approval History (Stock OUT + Gold Handover)
   * ---------------------------------------------------------------- */

  async stockHistory(query: ListStockApprovalsHistoryDto, user?: AuthenticatedUser) {
    const range = this.range.resolve(query, user);
    const timeWin = this.range.resolveTimeWindow(range, query);
    const window = timeWin ?? HistoryRangeService.window(range);

    const statusFilter = this.resolveStatusFilter(query);
    const dateFilter = {
      OR: [{ approvedAt: window }, { approvedAt: null, createdAt: window }],
    };

    const q = query.search?.trim();
    const matchedUserIds = await this.findUserIdsByName(q);

    const fetchTake = range.all ? MAX_EXPORT_ROWS : range.skip + range.take;
    const canViewOut = !user || ['ADMIN', 'MANAGER'].includes(user.role);
    const includeOut = canViewOut && (!query.type || query.type === 'STOCK_OUT');
    const includeHandover = !query.type || query.type === 'HANDOVER';

    const [outRes, handoverRes] = await Promise.all([
      includeOut
        ? this.fetchStockOutHistory(statusFilter, dateFilter, q, matchedUserIds, fetchTake)
        : Promise.resolve({ rows: [] as StockApprovalHistoryRecord[], total: 0 }),
      includeHandover
        ? this.fetchHandoverHistory(statusFilter, dateFilter, q, matchedUserIds, fetchTake)
        : Promise.resolve({ rows: [] as StockApprovalHistoryRecord[], total: 0 }),
    ]);

    const merged = [...outRes.rows, ...handoverRes.rows].sort((a, b) => {
      const ta = (a.approvedAt ?? a.createdAt).getTime();
      const tb = (b.approvedAt ?? b.createdAt).getTime();
      return tb - ta || b.code.localeCompare(a.code);
    });

    const total = outRes.total + handoverRes.total;
    const sliced = merged.slice(range.skip, range.skip + range.take);
    const withActors = await this.audit.withActorNames(sliced);
    return this.range.page(withActors, total, range);
  }

  private async fetchStockOutHistory(
    statusFilter: Prisma.StockMovementWhereInput,
    dateFilter: Prisma.StockMovementWhereInput,
    q: string | undefined,
    matchedUserIds: string[],
    take: number,
  ): Promise<{ rows: StockApprovalHistoryRecord[]; total: number }> {
    const searchClause: Prisma.StockMovementWhereInput | undefined = q
      ? {
          OR: [
            { code: { contains: q, mode: 'insensitive' } },
            { note: { contains: q, mode: 'insensitive' } },
            { rejectReason: { contains: q, mode: 'insensitive' } },
            { partner: { nameLo: { contains: q, mode: 'insensitive' } } },
            ...(matchedUserIds.length > 0
              ? [{ createdById: { in: matchedUserIds } }, { approvedById: { in: matchedUserIds } }]
              : []),
          ],
        }
      : undefined;

    const where: Prisma.StockMovementWhereInput = {
      deletedAt: null,
      type: 'OUT',
      AND: [statusFilter, dateFilter, ...(searchClause ? [searchClause] : [])],
    };

    const [rows, total] = await this.prisma.$transaction([
      this.prisma.stockMovement.findMany({
        where,
        include: {
          partner: true,
          cabinet: true,
          lines: {
            include: {
              goldSku: { select: { fullSkuName: true } },
              goldType: { select: { nameLo: true } },
              goldItem: { select: { nameLo: true } },
            },
          },
        },
        orderBy: [{ approvedAt: 'desc' }, { createdAt: 'desc' }],
        take,
      }),
      this.prisma.stockMovement.count({ where }),
    ]);

    return {
      total,
      rows: rows.map((m) => {
        const lines: StockApprovalHistoryLine[] = m.lines.map((l) => {
          const parts = [l.goldSku?.fullSkuName, l.goldType?.nameLo, l.goldItem?.nameLo].filter(
            Boolean,
          );
          return {
            id: l.id,
            label: parts.join(' · ') || (m.scope === 'NEW' ? 'ຄຳໃໝ່' : 'ຄຳເກົ່າ'),
            weightG: l.weightG.toFixed(),
            quantity: l.quantity,
            goldG: l.goldG.toFixed(),
            costLak: l.cost.toFixed(),
            goldPercent: null,
          };
        });
        const firstLabel = lines[0]?.label ?? (m.scope === 'NEW' ? 'ຄຳໃໝ່' : 'ຄຳເກົ່າ');
        const detailSummary =
          lines.length > 1
            ? `${firstLabel} (+${lines.length - 1} ແຖວ)`
            : `${firstLabel} · ${fmtWeight(m.totalGoldG)} g`;

        return {
          id: m.id,
          type: 'STOCK_OUT',
          code: m.code,
          decision: normalizeDecision(m.status),
          status: m.status,
          createdAt: m.createdAt,
          approvedAt: m.approvedAt,
          rejectReason: m.rejectReason,
          note: m.note,
          scope: m.scope,
          partnerName: m.partner?.nameLo ?? null,
          partnerType: m.partner?.type ?? (m.partner?.code === 'FACTORY' ? 'FACTORY' : null),
          cabinetName: m.cabinet?.nameLo ?? null,
          transformType: m.transformType,
          goldPercent: m.goldPercent ? m.goldPercent.toFixed() : null,
          expectedReturnG: m.expectedReturnG ? m.expectedReturnG.toFixed() : null,
          goldTypeName: null,
          roundNo: null,
          grossWeightG: null,
          pureWeightG: null,
          glassWeightG: null,
          shortfallG: null,
          weightG: m.totalGoldG.toFixed(),
          totalQuantity: m.totalQuantity,
          amountLak: m.totalCost.toFixed(),
          detailSummary,
          createdById: m.createdById,
          approvedById: m.approvedById,
          lines,
        };
      }),
    };
  }

  private async fetchHandoverHistory(
    statusFilter: Prisma.GoldHandoverWhereInput,
    dateFilter: Prisma.GoldHandoverWhereInput,
    q: string | undefined,
    matchedUserIds: string[],
    take: number,
  ): Promise<{ rows: StockApprovalHistoryRecord[]; total: number }> {
    const searchClause: Prisma.GoldHandoverWhereInput | undefined = q
      ? {
          OR: [
            { code: { contains: q, mode: 'insensitive' } },
            { note: { contains: q, mode: 'insensitive' } },
            { rejectReason: { contains: q, mode: 'insensitive' } },
            { goldType: { nameLo: { contains: q, mode: 'insensitive' } } },
            { shift: { user: { fullName: { contains: q, mode: 'insensitive' } } } },
            ...(matchedUserIds.length > 0
              ? [{ createdById: { in: matchedUserIds } }, { approvedById: { in: matchedUserIds } }]
              : []),
          ],
        }
      : undefined;

    const where: Prisma.GoldHandoverWhereInput = {
      deletedAt: null,
      AND: [statusFilter, dateFilter, ...(searchClause ? [searchClause] : [])],
    };

    const [rows, total] = await this.prisma.$transaction([
      this.prisma.goldHandover.findMany({
        where,
        include: {
          goldType: { select: { nameLo: true } },
          shift: { include: { user: { select: { fullName: true } } } },
          items: {
            include: {
              buyback: {
                select: {
                  code: true,
                  goldItem: { select: { nameLo: true } },
                },
              },
            },
          },
        },
        orderBy: [{ approvedAt: 'desc' }, { createdAt: 'desc' }],
        take,
      }),
      this.prisma.goldHandover.count({ where }),
    ]);

    return {
      total,
      rows: rows.map((h) => {
        const stockInG =
          h.pureWeightG !== null && h.glassWeightG !== null
            ? dec(h.pureWeightG.toFixed()).plus(dec(h.glassWeightG.toFixed())).toFixed()
            : h.weightG.toFixed();
        const lines: StockApprovalHistoryLine[] = h.items.map((it) => ({
          id: it.id,
          label: `${it.buyback.code}${it.buyback.goldItem?.nameLo ? ` · ${it.buyback.goldItem.nameLo}` : ''}`,
          weightG: it.weightG.toFixed(),
          quantity: it.quantity,
          goldG: it.weightG.toFixed(),
          costLak: it.payableAmount.toFixed(),
          goldPercent: it.goldPercent ? it.goldPercent.toFixed() : null,
        }));
        const totalQty = h.items.reduce((sum, it) => sum + it.quantity, 0);
        const detailSummary =
          h.items.length > 0
            ? `${h.goldType.nameLo} (${h.items.length} ບິນ)`
            : `${h.goldType.nameLo}${h.roundNo ? ` · ຮອບ ${h.roundNo}` : ''}`;

        return {
          id: h.id,
          type: 'HANDOVER',
          code: h.code,
          decision: normalizeDecision(h.status),
          status: h.status,
          createdAt: h.createdAt,
          approvedAt: h.approvedAt,
          rejectReason: h.rejectReason,
          note: h.note,
          scope: 'OLD',
          partnerName: h.shift.user.fullName,
          partnerType: 'HANDOVER',
          cabinetName: null,
          transformType: null,
          goldPercent: null,
          expectedReturnG: null,
          goldTypeName: h.goldType.nameLo,
          roundNo: h.roundNo,
          grossWeightG: h.grossWeightG ? h.grossWeightG.toFixed() : null,
          pureWeightG: h.pureWeightG ? h.pureWeightG.toFixed() : null,
          glassWeightG: h.glassWeightG ? h.glassWeightG.toFixed() : null,
          shortfallG: h.shortfallG ? h.shortfallG.toFixed() : null,
          weightG: stockInG,
          totalQuantity: totalQty,
          amountLak: h.warehouseCost ? h.warehouseCost.toFixed() : null,
          detailSummary,
          createdById: h.createdById,
          approvedById: h.approvedById,
          lines,
        };
      }),
    };
  }

  /* ---------------------------------------------------------------- *
   * FC Approval History (Cash Requests + Shift Closes)
   * ---------------------------------------------------------------- */

  async fcHistory(query: ListFcApprovalsHistoryDto, user?: AuthenticatedUser) {
    const range = this.range.resolve(query, user);
    const timeWin = this.range.resolveTimeWindow(range, query);
    const window = timeWin ?? HistoryRangeService.window(range);

    const dateFilter = {
      OR: [{ approvedAt: window }, { approvedAt: null, createdAt: window }],
    };

    const q = query.search?.trim();
    const matchedUserIds = await this.findUserIdsByName(q);

    const fetchTake = range.all ? MAX_EXPORT_ROWS : range.skip + range.take;
    const includeCash = !query.type || query.type === 'CASH_REQUEST';
    const includeShift = !query.type || query.type === 'SHIFT_CLOSE';

    const [cashRes, shiftRes] = await Promise.all([
      includeCash
        ? this.fetchCashRequestHistory(query, dateFilter, q, matchedUserIds, fetchTake)
        : Promise.resolve({ rows: [] as FcApprovalHistoryRecord[], total: 0 }),
      includeShift
        ? this.fetchShiftCloseHistory(query, window, q, matchedUserIds, fetchTake)
        : Promise.resolve({ rows: [] as FcApprovalHistoryRecord[], total: 0 }),
    ]);

    const merged = [...cashRes.rows, ...shiftRes.rows].sort((a, b) => {
      const ta = (a.approvedAt ?? a.createdAt).getTime();
      const tb = (b.approvedAt ?? b.createdAt).getTime();
      return tb - ta;
    });

    const total = cashRes.total + shiftRes.total;
    const sliced = merged.slice(range.skip, range.skip + range.take);
    const withActors = await this.audit.withActorNames(sliced);
    return this.range.page(withActors, total, range);
  }

  private async fetchCashRequestHistory(
    query: ListFcApprovalsHistoryDto,
    dateFilter: Prisma.CashRequestWhereInput,
    q: string | undefined,
    matchedUserIds: string[],
    take: number,
  ): Promise<{ rows: FcApprovalHistoryRecord[]; total: number }> {
    if (query.status === 'CLOSED') {
      return { rows: [], total: 0 };
    }

    const statusFilter: Prisma.CashRequestWhereInput = query.status
      ? { status: query.status as ApprovalStatus }
      : query.decision === 'APPROVED'
        ? { status: { in: ['APPROVED', 'COMPLETED'] } }
        : query.decision === 'REJECTED'
          ? { status: 'REJECTED' }
          : { status: { in: ['APPROVED', 'COMPLETED', 'REJECTED'] } };

    const searchClause: Prisma.CashRequestWhereInput | undefined = q
      ? {
          OR: [
            { note: { contains: q, mode: 'insensitive' } },
            { rejectReason: { contains: q, mode: 'insensitive' } },
            { shift: { user: { fullName: { contains: q, mode: 'insensitive' } } } },
            ...(matchedUserIds.length > 0
              ? [
                  { requestedById: { in: matchedUserIds } },
                  { approvedById: { in: matchedUserIds } },
                ]
              : []),
          ],
        }
      : undefined;

    const where: Prisma.CashRequestWhereInput = {
      deletedAt: null,
      AND: [statusFilter, dateFilter, ...(searchClause ? [searchClause] : [])],
    };

    const [rows, total] = await this.prisma.$transaction([
      this.prisma.cashRequest.findMany({
        where,
        include: {
          lines: true,
          shift: { include: { user: { select: { fullName: true, role: true } } } },
        },
        orderBy: [{ approvedAt: 'desc' }, { createdAt: 'desc' }],
        take,
      }),
      this.prisma.cashRequest.count({ where }),
    ]);

    return {
      total,
      rows: rows.map((r) => {
        const amountOf = (c: Currency) =>
          r.lines.find((l) => l.currency === c)?.amount.toFixed() ?? '0';
        return {
          id: r.id,
          type: 'CASH_REQUEST',
          direction: r.direction,
          decision: r.status === 'REJECTED' ? 'REJECTED' : 'APPROVED',
          status: r.status,
          createdAt: r.createdAt,
          approvedAt: r.approvedAt,
          completedAt: r.completedAt,
          openedAt: null,
          closedAt: null,
          businessDate: null,
          rejectReason: r.rejectReason,
          note: r.note,
          requesterName: r.shift.user.fullName,
          requesterRole: r.shift.user.role,
          lakAmount: amountOf('LAK'),
          thbAmount: amountOf('THB'),
          usdAmount: amountOf('USD'),
          lines: r.lines.map((l) => ({ currency: l.currency, amount: l.amount.toFixed() })),
          createdById: r.requestedById,
          approvedById: r.approvedById,
        };
      }),
    };
  }

  private async fetchShiftCloseHistory(
    query: ListFcApprovalsHistoryDto,
    window: { gte: Date; lt: Date },
    q: string | undefined,
    matchedUserIds: string[],
    take: number,
  ): Promise<{ rows: FcApprovalHistoryRecord[]; total: number }> {
    if (query.status === 'APPROVED' || query.status === 'COMPLETED') {
      return { rows: [], total: 0 };
    }

    const statusFilter: Prisma.ShiftWhereInput =
      query.status === 'CLOSED' || query.decision === 'APPROVED'
        ? { status: 'CLOSED' }
        : query.status === 'REJECTED' || query.decision === 'REJECTED'
          ? { status: 'REJECTED' }
          : { status: { in: ['CLOSED', 'REJECTED'] } };

    const searchClause: Prisma.ShiftWhereInput | undefined = q
      ? {
          OR: [
            { note: { contains: q, mode: 'insensitive' } },
            { rejectReason: { contains: q, mode: 'insensitive' } },
            { user: { fullName: { contains: q, mode: 'insensitive' } } },
            ...(matchedUserIds.length > 0
              ? [{ userId: { in: matchedUserIds } }, { approvedById: { in: matchedUserIds } }]
              : []),
          ],
        }
      : undefined;

    const where: Prisma.ShiftWhereInput = {
      approvedAt: { not: null, ...window },
      AND: [statusFilter, ...(searchClause ? [searchClause] : [])],
    };

    const [rows, total] = await this.prisma.$transaction([
      this.prisma.shift.findMany({
        where,
        include: {
          user: { select: { fullName: true, role: true } },
          closingBalances: true,
          businessDay: { select: { date: true } },
        },
        orderBy: [{ approvedAt: 'desc' }, { closedAt: 'desc' }],
        take,
      }),
      this.prisma.shift.count({ where }),
    ]);

    return {
      total,
      rows: rows.map((s) => {
        const amountOf = (c: Currency) =>
          s.closingBalances.find((b) => b.currency === c)?.amount.toFixed() ?? '0';
        return {
          id: s.id,
          type: 'SHIFT_CLOSE',
          direction: null,
          decision: s.status === 'REJECTED' ? 'REJECTED' : 'APPROVED',
          status: s.status,
          createdAt: s.closedAt ?? s.openedAt,
          approvedAt: s.approvedAt,
          completedAt: null,
          openedAt: s.openedAt,
          closedAt: s.closedAt,
          businessDate: s.businessDay.date.toISOString().slice(0, 10),
          rejectReason: s.rejectReason,
          note: s.note,
          requesterName: s.user.fullName,
          requesterRole: s.user.role,
          lakAmount: amountOf('LAK'),
          thbAmount: amountOf('THB'),
          usdAmount: amountOf('USD'),
          lines: s.closingBalances.map((b) => ({
            currency: b.currency,
            amount: b.amount.toFixed(),
          })),
          createdById: s.userId,
          approvedById: s.approvedById,
        };
      }),
    };
  }

  private async findUserIdsByName(q: string | undefined): Promise<string[]> {
    if (!q) return [];
    const users = await this.prisma.user.findMany({
      where: { fullName: { contains: q, mode: 'insensitive' } },
      select: { id: true },
    });
    return users.map((u) => u.id);
  }
}
