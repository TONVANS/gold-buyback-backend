"use strict";
var __decorate = (this && this.__decorate) || function (decorators, target, key, desc) {
    var c = arguments.length, r = c < 3 ? target : desc === null ? desc = Object.getOwnPropertyDescriptor(target, key) : desc, d;
    if (typeof Reflect === "object" && typeof Reflect.decorate === "function") r = Reflect.decorate(decorators, target, key, desc);
    else for (var i = decorators.length - 1; i >= 0; i--) if (d = decorators[i]) r = (c < 3 ? d(r) : c > 3 ? d(target, key, r) : d(target, key)) || r;
    return c > 3 && r && Object.defineProperty(target, key, r), r;
};
var __metadata = (this && this.__metadata) || function (k, v) {
    if (typeof Reflect === "object" && typeof Reflect.metadata === "function") return Reflect.metadata(k, v);
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.CashService = void 0;
const common_1 = require("@nestjs/common");
const client_1 = require("@prisma/client");
const domain_1 = require("@kpv/domain");
const prisma_service_1 = require("../../prisma/prisma.service");
const audit_service_1 = require("../../common/services/audit.service");
const approval_service_1 = require("../../common/services/approval.service");
const business_day_service_1 = require("../../common/services/business-day.service");
const history_range_service_1 = require("../../common/services/history-range.service");
const notifications_service_1 = require("../notifications/notifications.service");
const D = (value) => new client_1.Prisma.Decimal(value.toFixed());
const CURRENCIES = ['LAK', 'THB', 'USD'];
/** Counter transactions that settle inside a cashier shift wallet rather than directly against Module Cash. */
const COUNTER_WALLET_REFS = ['Buyback', 'GoldExchange', 'GoldCredit', 'ShiftCarryOver'];
const WALLET_HISTORY_REFS = ['CashRequest', 'GoldCredit', 'Buyback', 'GoldExchange', 'ShiftClose', 'ShiftCarryOver'];
const MODULE_CASH_SCOPE = {
    OR: [
        { shiftId: null },
        { refType: null },
        { refType: { notIn: COUNTER_WALLET_REFS } },
    ],
};
/** Signs for the four cash movement types (TOR §3.7). */
const CASH_SIGN = {
    IN: 1,
    OTHER_INCOME: 1,
    OUT: -1,
    OTHER_EXPENSE: -1,
};
/** Signs for the four bank movement types (TOR §3.7). */
const BANK_SIGN = {
    DEPOSIT: 1,
    INCOME: 1,
    WITHDRAW: -1,
    EXPENSE: -1,
};
/**
 * TOR §3.7 Module Cash / Module Bank, §4.1 ກະເປົ໋າເງິນສົດ and §6 approvals.
 *
 * §6's withdrawal/handover workflow:
 *
 *   - WITHDRAW (ເບີກເງິນ): payment ຢືນຢັນການເບີກເງິນ -> FC ກົດ Approve
 *       -> payment ກົດຢືນຢັນຮັບເງິນ -> COMPLETED & ຍອດເງິນເຄື່ອນໄຫວ
 *   - HANDOVER (ມອບເງິນ): payment ຢືນຢັນການມອບເງິນ -> FC ກົດ Approve
 *       -> COMPLETED & ຍອດເງິນເຄື່ອນໄຫວທັນທີ
 */
let CashService = class CashService {
    prisma;
    audit;
    approval;
    businessDay;
    notifications;
    range;
    constructor(prisma, audit, approval, businessDay, notifications, range) {
        this.prisma = prisma;
        this.audit = audit;
        this.approval = approval;
        this.businessDay = businessDay;
        this.notifications = notifications;
        this.range = range;
    }
    /* ---------------------------------------------------------------- *
     * §4.1 / §6 — ເບີກເງິນ (+) / ມອບເງິນ (-)
     * ---------------------------------------------------------------- */
    async createRequest(dto, user, shiftId) {
        const lines = dto.lines.map((line) => {
            const amount = (0, domain_1.dec)(line.amount);
            if (!amount.isFinite() || amount.lte(0)) {
                throw new common_1.BadRequestException('ຈຳນວນເງິນຕ້ອງໃຫຍ່ກວ່າ 0');
            }
            return { currency: line.currency, amount };
        });
        const seen = new Set(lines.map((l) => l.currency));
        if (seen.size !== lines.length) {
            throw new common_1.BadRequestException('ແຕ່ລະສະກຸນເງິນປ້ອນໄດ້ພຽງຄັ້ງດຽວ');
        }
        if (dto.direction === 'HANDOVER') {
            const currentWallet = await this.walletBalance(user.id);
            for (const line of lines) {
                const bal = currentWallet.balances.find((b) => b.currency === line.currency);
                const availableBal = (0, domain_1.dec)(bal?.available ?? bal?.balance ?? '0');
                if (line.amount.gt(availableBal)) {
                    throw new common_1.BadRequestException(`ຍອດເງິນ ${line.currency} ທີ່ພ້ອມໃຊ້ໃນກະເປົ໋າບໍ່ພໍສຳລັບມອບເງິນ (ພ້ອມໃຊ້ ${availableBal.toFixed()}, ຕ້ອງການມອບ ${line.amount.toFixed()})`);
                }
            }
        }
        const request = await this.prisma.$transaction(async (tx) => {
            const created = await tx.cashRequest.create({
                data: {
                    shiftId,
                    direction: dto.direction,
                    status: 'PENDING',
                    note: dto.note ?? null,
                    requestedById: user.id,
                    lines: { create: lines.map((l) => ({ currency: l.currency, amount: D(l.amount) })) },
                },
                include: { lines: true },
            });
            const label = dto.direction === 'WITHDRAW' ? 'ເບີກເງິນ' : 'ມອບເງິນ';
            await this.audit.record({
                actorId: user.id,
                action: 'CREATE',
                entity: 'CashRequest',
                entityId: created.id,
                after: { direction: dto.direction, lines: lines.map((l) => `${l.currency} ${l.amount.toFixed()}`) },
                summary: `${user.fullName} ຮ້ອງຂໍ${label}`,
            }, tx);
            await this.notifications.notify({
                kind: 'CASH_REQUEST',
                recipientRole: 'FINANCIAL_CONTROLLER',
                title: `ມີການ${label}ລໍຖ້າອະນຸມັດ`,
                body: lines.map((l) => `${l.currency} ${l.amount.toFixed(0)}`).join(' · '),
                refType: 'CashRequest',
                refId: created.id,
            }, tx);
            return created;
        });
        return request;
    }
    /**
     * Financial Controller approves or rejects (TOR §6).
     *
     * - WITHDRAW: transitions to APPROVED and waits for Payment to confirm receipt (`completeRequest`).
     * - HANDOVER: transitions straight to COMPLETED and posts the cash movement immediately.
     */
    async reviewRequest(id, dto, user) {
        const request = await this.prisma.cashRequest.findFirst({
            where: { id, deletedAt: null },
            include: { lines: true, shift: true },
        });
        if (!request)
            throw new common_1.NotFoundException('ບໍ່ພົບລາຍການ');
        const decisionStatus = dto.decision === 'APPROVED' ? 'APPROVED' : 'REJECTED';
        this.approval.assertTransition(request.status, decisionStatus);
        const completesOnApprove = dto.decision === 'APPROVED' && request.direction === 'HANDOVER';
        const next = dto.decision === 'REJECTED'
            ? 'REJECTED'
            : completesOnApprove
                ? 'COMPLETED'
                : 'APPROVED';
        if (dto.decision === 'APPROVED' && request.direction === 'WITHDRAW') {
            const [currentBalances, reservedLines] = await Promise.all([
                this.cashBalances(),
                this.prisma.cashRequestLine.findMany({
                    where: {
                        request: {
                            direction: 'WITHDRAW',
                            status: 'APPROVED',
                            deletedAt: null,
                            id: { not: id },
                        },
                    },
                    select: { currency: true, amount: true },
                }),
            ]);
            const reservedMap = new Map();
            for (const line of reservedLines) {
                const prev = reservedMap.get(line.currency) ?? (0, domain_1.dec)(0);
                reservedMap.set(line.currency, prev.plus((0, domain_1.dec)(line.amount.toFixed())));
            }
            for (const line of request.lines) {
                const bal = currentBalances.find((b) => b.currency === line.currency);
                const currentBal = (0, domain_1.dec)(bal?.balance ?? '0');
                const reserved = reservedMap.get(line.currency) ?? (0, domain_1.dec)(0);
                const available = currentBal.minus(reserved);
                const requested = (0, domain_1.dec)(line.amount.toFixed());
                if (requested.gt(available)) {
                    throw new common_1.BadRequestException(`ເງິນສົດ ${line.currency} ໃນຮ້ານ (Module Cash) ບໍ່ພໍສຳລັບການເບີກ: ມີເຫຼືອ ${available.toFixed()}, ຕ້ອງການ ${requested.toFixed()}`);
                }
            }
        }
        const day = completesOnApprove ? await this.businessDay.current() : null;
        return this.prisma.$transaction(async (tx) => {
            if (dto.decision === 'APPROVED') {
                if (request.direction === 'HANDOVER') {
                    await this.assertShiftWalletAndBankFunds(request.shiftId, request.lines.map((line) => ({
                        method: 'CASH',
                        currency: line.currency,
                        amount: line.amount,
                    })), 'ການມອບເງິນຄືນ', { excludeCashRequestId: request.id, client: tx });
                }
                else {
                    // Lock shift row and verify shift is still OPEN so WITHDRAW is not approved into a closed shift.
                    await tx.$queryRaw `SELECT id FROM shifts WHERE id = ${request.shiftId} FOR UPDATE`;
                    const shift = await tx.shift.findUnique({
                        where: { id: request.shiftId },
                        select: { status: true },
                    });
                    if (!shift || shift.status !== 'OPEN') {
                        throw new common_1.BadRequestException('ກະຂອງຜູ້ຮ້ອງຂໍບໍ່ໄດ້ເປີດຢູ່ — ບໍ່ສາມາດເບີກເງິນເຂົ້າກະທີ່ປິດແລ້ວໄດ້');
                    }
                }
            }
            const now = new Date();
            const claim = await tx.cashRequest.updateMany({
                where: { id, status: request.status, deletedAt: null },
                data: {
                    status: next,
                    approvedById: user.id,
                    approvedAt: now,
                    ...(completesOnApprove ? { completedAt: now } : {}),
                    rejectReason: dto.decision === 'REJECTED' ? (dto.reason ?? null) : null,
                },
            });
            if (claim.count !== 1) {
                throw new common_1.ConflictException('ສະຖານະລາຍການມີການປ່ຽນແປງແລ້ວ — ກະລຸນາໂຫຼດຄືນ');
            }
            if (completesOnApprove && day) {
                await this.postCashRequestTransactions(tx, request, day.id, user.id);
            }
            const updated = await tx.cashRequest.findUniqueOrThrow({ where: { id } });
            await this.audit.record({
                actorId: user.id,
                action: dto.decision === 'APPROVED' ? 'APPROVE' : 'REJECT',
                entity: 'CashRequest',
                entityId: id,
                before: { status: request.status },
                after: { status: next },
                summary: dto.decision === 'APPROVED'
                    ? `ອະນຸມັດ${request.direction === 'WITHDRAW' ? 'ເບີກເງິນ' : 'ມອບເງິນ'} — ${request.lines
                        .map((l) => `${l.currency} ${l.amount.toFixed(0)}`)
                        .join(' · ')}`
                    : `ປະຕິເສດ${request.direction === 'WITHDRAW' ? 'ເບີກເງິນ' : 'ມອບເງິນ'}`,
            }, tx);
            await this.notifications.resolveByRef('CashRequest', id, tx, ['CASH_REQUEST']);
            await this.notifications.notify({
                kind: 'APPROVAL_RESULT',
                recipientUserId: request.requestedById,
                title: dto.decision === 'REJECTED'
                    ? 'ການເບີກ/ມອບເງິນຖືກປະຕິເສດ'
                    : request.direction === 'WITHDRAW'
                        ? 'ການເບີກເງິນຖືກອະນຸມັດ — ກະລຸນາກົດຢືນຢັນຮັບເງິນ'
                        : 'ການມອບເງິນຖືກອະນຸມັດ — ສຳເລັດແລ້ວ',
                body: dto.reason ?? undefined,
                refType: 'CashRequest',
                refId: id,
            }, tx);
            return updated;
        });
    }
    async postCashRequestTransactions(tx, request, businessDayId, actorId) {
        const type = request.direction === 'WITHDRAW' ? 'OUT' : 'IN';
        for (const line of request.lines) {
            await tx.cashTransaction.create({
                data: {
                    businessDayId,
                    shiftId: request.shiftId,
                    type,
                    currency: line.currency,
                    amount: line.amount,
                    refType: 'CashRequest',
                    refId: request.id,
                    note: request.note ?? null,
                    createdById: actorId,
                },
            });
        }
    }
    /**
     * payment ກົດ 'ຢືນຢັນຮັບເງິນ' (Completed) ສຳລັບ WITHDRAW ຫຼັງ FC Approve
     * (ແລະ ຮອງຮັບລາຍການ HANDOVER ເກົ່າທີ່ອາດຄ້າງຢູ່ໃນສະຖານະ APPROVED) — the point at which cash moves.
     *
     * ເບີກເງິນ (+) takes money OUT of the shop's cash into the cashier's float;
     * ມອບເງິນ (-) returns it. Both are recorded from the shop's perspective.
     */
    async completeRequest(id, user) {
        const request = await this.prisma.cashRequest.findFirst({
            where: { id, deletedAt: null },
            include: { lines: true },
        });
        if (!request)
            throw new common_1.NotFoundException('ບໍ່ພົບລາຍການ');
        if (request.requestedById !== user.id && !['ADMIN', 'MANAGER'].includes(user.role)) {
            throw new common_1.ConflictException('ມີພຽງຜູ້ຮ້ອງຂໍເທົ່ານັ້ນທີ່ຢືນຢັນໄດ້');
        }
        this.approval.assertTransition(request.status, 'COMPLETED');
        if (request.direction === 'WITHDRAW') {
            const currentBalances = await this.cashBalances();
            for (const line of request.lines) {
                const bal = currentBalances.find((b) => b.currency === line.currency);
                const currentBal = (0, domain_1.dec)(bal?.balance ?? '0');
                const requested = (0, domain_1.dec)(line.amount.toFixed());
                if (requested.gt(currentBal)) {
                    throw new common_1.ConflictException(`ເງິນສົດ ${line.currency} ໃນຮ້ານ (Module Cash) ບໍ່ພໍສຳລັບການຈ່າຍອອກຕົວຈິງ (ມີ ${currentBal.toFixed()}, ຕ້ອງການ ${requested.toFixed()})`);
                }
            }
        }
        const day = await this.businessDay.current();
        return this.prisma.$transaction(async (tx) => {
            if (request.direction === 'HANDOVER') {
                await this.assertShiftWalletAndBankFunds(request.shiftId, request.lines.map((line) => ({
                    method: 'CASH',
                    currency: line.currency,
                    amount: line.amount,
                })), 'ການມອບເງິນຄືນ', { excludeCashRequestId: request.id, client: tx });
            }
            else {
                await tx.$queryRaw `SELECT id FROM shifts WHERE id = ${request.shiftId} FOR UPDATE`;
                const shift = await tx.shift.findUnique({
                    where: { id: request.shiftId },
                    select: { status: true },
                });
                if (!shift || shift.status !== 'OPEN') {
                    throw new common_1.BadRequestException('ກະຂອງຜູ້ຮ້ອງຂໍບໍ່ໄດ້ເປີດຢູ່ — ບໍ່ສາມາດຢືນຢັນຮັບເງິນເຂົ້າກະທີ່ປິດແລ້ວໄດ້');
                }
            }
            const claim = await tx.cashRequest.updateMany({
                where: { id, status: request.status, deletedAt: null },
                data: { status: 'COMPLETED', completedAt: new Date() },
            });
            if (claim.count !== 1) {
                throw new common_1.ConflictException('ສະຖານະລາຍການມີການປ່ຽນແປງແລ້ວ — ກະລຸນາໂຫຼດຄືນ');
            }
            await this.postCashRequestTransactions(tx, request, day.id, user.id);
            const updated = await tx.cashRequest.findUniqueOrThrow({ where: { id } });
            await this.audit.record({
                actorId: user.id,
                action: 'COMPLETE',
                entity: 'CashRequest',
                entityId: id,
                summary: `ຢືນຢັນ${request.direction === 'WITHDRAW' ? 'ຮັບເງິນ' : 'ມອບເງິນ'} — ${request.lines
                    .map((l) => `${l.currency} ${l.amount.toFixed(0)}`)
                    .join(' · ')}`,
            }, tx);
            return updated;
        });
    }
    async listRequests(status) {
        const rows = await this.prisma.cashRequest.findMany({
            where: { deletedAt: null, ...(status ? { status } : {}) },
            include: {
                lines: true,
                shift: { include: { user: { select: { id: true, fullName: true, role: true } } } },
            },
            orderBy: { createdAt: 'desc' },
            take: 200,
        });
        /*
        * ຜູ້ບັນທຶກ ຢູ່ຕາຕະລາງນີ້ຄື `requestedById` ບໍ່ແມ່ນ `createdById` —
        * ປ່ຽນຊື່ໃຫ້ກົງກັບ helper ກາງ ເພື່ອບໍ່ໃຫ້ແຕ່ລະ Module ຄຳນວນຊື່ຄົນລະແບບ.
        */
        return this.audit.withActorNames(rows.map((row) => ({ ...row, createdById: row.requestedById })));
    }
    /* ---------------------------------------------------------------- *
     * §3.7 — Module Cash
     * ---------------------------------------------------------------- */
    partitionRequestedLegs(legs) {
        const cashRequested = new Map();
        const bankRequested = new Map();
        for (const leg of legs) {
            const raw = typeof leg.amount === 'object' && leg.amount !== null && 'toFixed' in leg.amount
                ? leg.amount.toFixed()
                : leg.amount;
            const amt = (0, domain_1.dec)(raw);
            if (!amt.isFinite() || amt.lte(0))
                continue;
            if (leg.method === 'CASH') {
                cashRequested.set(leg.currency, (cashRequested.get(leg.currency) ?? (0, domain_1.dec)(0)).plus(amt));
            }
            else if (leg.method === 'BANK' && leg.bankAccountId) {
                const key = `${leg.bankAccountId}:${leg.currency}`;
                bankRequested.set(key, (bankRequested.get(key) ?? (0, domain_1.dec)(0)).plus(amt));
            }
        }
        return { cashRequested, bankRequested };
    }
    assertBankRequested(bankRequested, bankBalances, labelLo) {
        for (const [key, reqAmount] of bankRequested) {
            const [bankAccountId, currency] = key.split(':');
            const bal = bankBalances.find((b) => b.bankAccountId === bankAccountId && b.currency === currency);
            const currentBal = (0, domain_1.dec)(bal?.actual ?? '0');
            const bankName = bal?.bankNameLo ?? 'ທະນາຄານ';
            if (reqAmount.gt(currentBal)) {
                const shortage = reqAmount.minus(currentBal);
                throw new common_1.BadRequestException(`ຍອດເງິນ ${currency} ໃນບັນຊີ ${bankName} (Module Bank) ບໍ່ພໍສຳລັບ${labelLo} (ມີ ${currentBal.toFixed()} ${currency}, ຕ້ອງການຈ່າຍ ${reqAmount.toFixed()} ${currency}, ຍັງຂາດ ${shortage.toFixed()} ${currency})`);
            }
        }
    }
    /**
     * ກວດສອບວ່າຍອດເງິນສົດໃນຮ້ານ (Module Cash) ແລະ ຍອດເງິນໃນບັນຊີທະນາຄານ (Module Bank)
     * ພຽງພໍສຳລັບການຈ່າຍອອກ ຫຼື ບໍ່ — ປ້ອງກັນບໍ່ໃຫ້ຍອດຕິດລົບ.
     */
    async assertSufficientFunds(legs, labelLo = 'ການຈ່າຍເງິນ') {
        if (legs.length === 0)
            return;
        const { cashRequested, bankRequested } = this.partitionRequestedLegs(legs);
        if (cashRequested.size === 0 && bankRequested.size === 0)
            return;
        const [cashBalances, bankBalances] = await Promise.all([
            cashRequested.size > 0 ? this.cashBalances() : Promise.resolve([]),
            bankRequested.size > 0 ? this.bankBalances() : Promise.resolve([]),
        ]);
        for (const [currency, reqAmount] of cashRequested) {
            const bal = cashBalances.find((b) => b.currency === currency);
            const currentBal = (0, domain_1.dec)(bal?.balance ?? '0');
            if (reqAmount.gt(currentBal)) {
                throw new common_1.BadRequestException(`ເງິນສົດ ${currency} ໃນຮ້ານ (Module Cash) ບໍ່ພໍສຳລັບ${labelLo} (ມີ ${currentBal.toFixed()} ${currency}, ຕ້ອງການຈ່າຍ ${reqAmount.toFixed()} ${currency})`);
            }
        }
        this.assertBankRequested(bankRequested, bankBalances, labelLo);
    }
    /**
     * ຍອດເງິນສົດທີ່ຖືກຈອງໄວ້ໃນກະເປົ໋າເງິນສົດ (To Day) ຂອງກະນີ້:
     * - ລາຍການ Buyback ທີ່ອະນຸມັດແລ້ວ (APPROVED) ແຕ່ຜູ້ປະເມີນຍັງບໍ່ກົດຢືນຢັນຕັດເງິນຈິງ
     * - ຄຳຮ້ອງມອບເງິນ (HANDOVER) ທີ່ອະນຸມັດແລ້ວ (APPROVED) ແຕ່ຍັງບໍ່ກົດ Completed
     */
    async reservedShiftWalletFunds(shiftId, options) {
        const reserved = {
            LAK: (0, domain_1.dec)(0),
            THB: (0, domain_1.dec)(0),
            USD: (0, domain_1.dec)(0),
        };
        const client = options?.client ?? this.prisma;
        const shift = await client.shift.findUnique({
            where: { id: shiftId },
            select: { id: true, userId: true, openedAt: true, status: true },
        });
        if (!shift || shift.status !== 'OPEN')
            return reserved;
        const [buybackCashLegs, handoverLines] = await Promise.all([
            client.buybackPayment.findMany({
                where: {
                    method: 'CASH',
                    buyback: {
                        status: 'APPROVED',
                        deletedAt: null,
                        approvedById: shift.userId,
                        approvedAt: { gte: shift.openedAt },
                        ...(options?.excludeBuybackId ? { id: { not: options.excludeBuybackId } } : {}),
                    },
                },
                select: { currency: true, amount: true },
            }),
            client.cashRequestLine.findMany({
                where: {
                    request: {
                        shiftId: shift.id,
                        direction: 'HANDOVER',
                        status: 'APPROVED',
                        deletedAt: null,
                        ...(options?.excludeCashRequestId ? { id: { not: options.excludeCashRequestId } } : {}),
                    },
                },
                select: { currency: true, amount: true },
            }),
        ]);
        for (const row of [...buybackCashLegs, ...handoverLines]) {
            reserved[row.currency] = reserved[row.currency].plus((0, domain_1.dec)(row.amount.toFixed()));
        }
        return reserved;
    }
    /**
     * ກວດສອບຍອດກະເປົ໋າເງິນສົດ (To Day) ສຳລັບຂາເງິນສົດ (CASH) ແລະ Module Bank ສຳລັບຂາໂອນ (BANK)
     * ເພື່ອປ້ອງກັນບໍ່ໃຫ້ຍອດເງິນສົດໃນກະເປົ໋າຕິດລົບ.
     */
    async assertShiftWalletAndBankFunds(shiftId, legs, labelLo = 'ການຈ່າຍເງິນ', options) {
        if (legs.length === 0)
            return;
        const { cashRequested, bankRequested } = this.partitionRequestedLegs(legs);
        if (cashRequested.size === 0 && bankRequested.size === 0)
            return;
        const client = options?.client ?? this.prisma;
        if (cashRequested.size > 0) {
            if (!shiftId) {
                throw new common_1.BadRequestException(`ກະລຸນາເປີດກະ ແລະ ເບີກເງິນເຂົ້າກະເປົ໋າເງິນສົດ (To Day) ກ່ອນ${labelLo}`);
            }
            if (client !== this.prisma) {
                await client.$queryRaw `SELECT id FROM shifts WHERE id = ${shiftId} FOR UPDATE`;
            }
            const shift = await client.shift.findUnique({
                where: { id: shiftId },
                select: { status: true },
            });
            if (!shift || shift.status !== 'OPEN') {
                throw new common_1.BadRequestException(`ກະຂອງຜູ້ອະນຸມັດ (Payment) ບໍ່ໄດ້ເປີດຢູ່ — ບໍ່ສາມາດຕັດເງິນຈາກກະເປົ໋າເງິນສົດ (To Day) ສຳລັບ${labelLo}ໄດ້`);
            }
            const [walletBalances, reservedMap] = await Promise.all([
                this.calculateShiftWalletBalance(shiftId, client),
                this.reservedShiftWalletFunds(shiftId, { ...options, client }),
            ]);
            for (const [currency, reqAmount] of cashRequested) {
                const bal = walletBalances.find((b) => b.currency === currency);
                const currentBal = (0, domain_1.dec)(bal?.balance ?? '0');
                const reserved = reservedMap[currency] ?? (0, domain_1.dec)(0);
                const available = currentBal.minus(reserved);
                if (reqAmount.gt(available)) {
                    const shortage = reqAmount.minus(available);
                    const reservedNote = reserved.gt(0)
                        ? ` (ຄົງເຫຼືອ ${currentBal.toFixed()} − ຈອງລໍຖ້າຢືນຢັນ ${reserved.toFixed()})`
                        : '';
                    throw new common_1.BadRequestException(`ຍອດເງິນສົດ ${currency} ໃນກະເປົ໋າເງິນສົດ (To Day) ບໍ່ພໍສຳລັບ${labelLo}: ພ້ອມໃຊ້ ${available.toFixed()} ${currency}${reservedNote}, ຕ້ອງການຈ່າຍ ${reqAmount.toFixed()} ${currency} (ຍັງຂາດ ${shortage.toFixed()} ${currency})`);
                }
            }
        }
        if (bankRequested.size > 0) {
            const bankBalances = await this.bankBalances();
            this.assertBankRequested(bankRequested, bankBalances, labelLo);
        }
    }
    async createCashTransaction(dto, user) {
        const amount = (0, domain_1.dec)(dto.amount);
        if (!amount.isFinite() || amount.lte(0)) {
            throw new common_1.BadRequestException('ຈຳນວນເງິນຕ້ອງໃຫຍ່ກວ່າ 0');
        }
        if (CASH_SIGN[dto.type] === -1) {
            await this.assertSufficientFunds([{ method: 'CASH', currency: dto.currency, amount }], 'ການຈ່າຍເງິນສົດອອກ');
        }
        const day = await this.businessDay.current();
        const created = await this.prisma.cashTransaction.create({
            data: {
                businessDayId: day.id,
                type: dto.type,
                currency: dto.currency,
                amount: D(amount),
                note: dto.note ?? null,
                createdById: user.id,
            },
        });
        await this.audit.record({
            actorId: user.id,
            action: 'CREATE',
            entity: 'CashTransaction',
            entityId: created.id,
            after: { type: dto.type, currency: dto.currency, amount: amount.toFixed() },
        });
        return created;
    }
    /** ຍອດເງິນສົດຄົງເຫຼືອ per currency, for today (TOR §3.7). */
    /**
     * ຍອດເງິນສົດ ຢູ່ມື້ການຄ້າໜຶ່ງ. `asOf` ວ່າງ = ມື້ນີ້.
     *
     * ຍອດຍົກມາ ສຳຄັນ: ແຕ່ກ່ອນນັບແຕ່ທຸລະກຳຂອງມື້ນັ້ນ ສະນັ້ນພໍຂຶ້ນມື້ໃໝ່ທີ່ຍັງ
     * ບໍ່ມີການເຄື່ອນໄຫວ ຍອດຈຶ່ງເປັນ 0 ຄືກັບວ່າເງິນຫາຍ. ເງິນສົດບໍ່ໄດ້ຫາຍຕອນ
     * ທ່ຽງຄືນ — ມັນນອນຢູ່ລີ້ນຊັກຕໍ່ໄປ — ສະນັ້ນຍອດຈຶ່ງເປັນຍອດສະສົມ:
     *
     *   ຄົງເຫຼືອ = ຍົກມາ (ທຸກມື້ກ່ອນໜ້າ) + ເຂົ້າມື້ນີ້ − ອອກມື້ນີ້
     *
     * ຮັບເປັນວັນທີ ບໍ່ແມ່ນ id ຂອງມື້ການຄ້າ ເພື່ອໃຫ້ຖາມຍ້ອນຫຼັງໄດ້ ເຖິງວັນທີ່
     * ຮ້ານບໍ່ໄດ້ເປີດກະ (ມື້ນັ້ນບໍ່ມີການເຄື່ອນໄຫວ ແຕ່ຍັງມີຍອດຍົກມາ).
     */
    async cashBalances(asOf) {
        const date = asOf ?? (await this.businessDay.current()).date;
        const [today, prior] = await Promise.all([
            this.prisma.cashTransaction.groupBy({
                by: ['currency', 'type'],
                where: { deletedAt: null, businessDay: { date }, ...MODULE_CASH_SCOPE },
                _sum: { amount: true },
            }),
            this.prisma.cashTransaction.groupBy({
                by: ['currency', 'type'],
                where: { deletedAt: null, businessDay: { date: { lt: date } }, ...MODULE_CASH_SCOPE },
                _sum: { amount: true },
            }),
        ]);
        const net = (rows, currency) => {
            let inflow = (0, domain_1.dec)(0);
            let outflow = (0, domain_1.dec)(0);
            for (const row of rows) {
                if (row.currency !== currency)
                    continue;
                const amount = (0, domain_1.dec)(row._sum.amount?.toFixed() ?? 0);
                if (CASH_SIGN[row.type] === 1)
                    inflow = inflow.plus(amount);
                else
                    outflow = outflow.plus(amount);
            }
            return { inflow, outflow };
        };
        return CURRENCIES.map((currency) => {
            const day = net(today, currency);
            const before = net(prior, currency);
            const opening = before.inflow.minus(before.outflow);
            return {
                currency,
                /** ຍອດຍົກມາ ຈາກມື້ກ່ອນໜ້າ. */
                opening: opening.toFixed(),
                inflow: day.inflow.toFixed(),
                outflow: day.outflow.toFixed(),
                balance: opening.plus(day.inflow).minus(day.outflow).toFixed(),
            };
        });
    }
    isWalletDrawerInflow(refType, type) {
        if (refType === 'CashRequest') {
            // WITHDRAW from vault (shop OUT) = money INTO drawer (Inflow)
            // HANDOVER to vault (shop IN) = money OUT of drawer (Outflow)
            return type === 'OUT';
        }
        if (['Buyback', 'GoldExchange', 'GoldCredit'].includes(refType ?? '')) {
            // Payouts & change out are 'OUT' (outflow from drawer); receipts, change returned or incoming fees are 'IN' (inflow).
            return type === 'IN';
        }
        if (refType === 'ShiftClose') {
            return false;
        }
        return CASH_SIGN[type] === 1;
    }
    /**
     * ຍອດເງິນໃນກະເປົ໋າເງິນສົດຂອງຜູ້ໃຊ້ (ກະທີ່ເປີດຢູ່).
     *
     * ລູກຄ້າກຳນົດທາງເຂົ້າ-ອອກໄວ້ແຄບກວ່າຍອດເງິນສົດຂອງຮ້ານ:
     *   ເຂົ້າ  = ເບີກເງິນຈາກ Module Cash (CashRequest) + ລາຍການສິນເຊື່ອ
     *   ອອກ   = ຈ່າຍ Buyback + ຈ່າຍ ປ່ຽນເປັນເງິນ + ມອບເງິນຄືນ/ປິດກະ
     * ສະນັ້ນຈຶ່ງນັບສະເພາະ refType ເຫຼົ່ານີ້ ແລະ ສະເພາະກະນັ້ນ — ບໍ່ແມ່ນທັງມື້.
     */
    async calculateShiftWalletBalance(shiftId, client = this.prisma) {
        const rows = await client.cashTransaction.findMany({
            where: {
                shiftId,
                deletedAt: null,
                refType: { in: WALLET_HISTORY_REFS },
            },
            select: { currency: true, type: true, amount: true, refType: true },
        });
        return CURRENCIES.map((currency) => {
            let inflow = (0, domain_1.dec)(0);
            let outflow = (0, domain_1.dec)(0);
            for (const row of rows) {
                if (row.currency !== currency)
                    continue;
                const amount = (0, domain_1.dec)(row.amount.toFixed());
                if (this.isWalletDrawerInflow(row.refType, row.type))
                    inflow = inflow.plus(amount);
                else
                    outflow = outflow.plus(amount);
            }
            return {
                currency,
                inflow: inflow.toFixed(),
                outflow: outflow.toFixed(),
                balance: inflow.minus(outflow).toFixed(),
            };
        });
    }
    /**
     * ປະຫວັດເງິນສົດເຂົ້າ-ອອກທັງໝົດໃນກະເປົ໋າເງິນສົດ (To Day) ຂອງກະທີ່ເປີດຢູ່,
     * ລວມທັງ ເບີກ/ມອບເງິນ, Buyback, ປ່ຽນເປັນເງິນ, ສິນເຊື່ອ ແລະ ເງິນທອນ.
     */
    async walletHistory(userId, query, user) {
        const range = this.range.resolve(query, user);
        const day = await this.businessDay.current();
        const todayShift = await this.prisma.shift.findUnique({
            where: { userId_businessDayId: { userId, businessDayId: day.id } },
            select: { id: true, status: true },
        });
        let shiftIds = [];
        if (todayShift) {
            if (todayShift.status !== 'OPEN') {
                return this.range.page([], 0, range);
            }
            shiftIds = [todayShift.id];
        }
        else {
            const priorOpenShifts = await this.prisma.shift.findMany({
                where: { userId, closedAt: null, status: 'OPEN', businessDayId: { not: day.id } },
                select: { id: true },
            });
            shiftIds = priorOpenShifts.map((s) => s.id);
        }
        if (shiftIds.length === 0) {
            return this.range.page([], 0, range);
        }
        const hasDateFilter = Boolean(query.from_date ?? query.fromDate ?? query.to_date ?? query.toDate);
        const where = {
            shiftId: shiftIds.length === 1 ? shiftIds[0] : { in: shiftIds },
            deletedAt: null,
            refType: { in: WALLET_HISTORY_REFS },
            ...(hasDateFilter ? { createdAt: history_range_service_1.HistoryRangeService.window(range) } : {}),
        };
        const [rows, total] = await this.prisma.$transaction([
            this.prisma.cashTransaction.findMany({
                where,
                orderBy: { createdAt: 'desc' },
                skip: range.skip,
                take: range.take,
            }),
            this.prisma.cashTransaction.count({ where }),
        ]);
        const withCreators = await this.audit.withCreatorNames(rows);
        const enriched = withCreators.map((row) => ({
            ...row,
            direction: (this.isWalletDrawerInflow(row.refType, row.type) ? 'IN' : 'OUT'),
        }));
        return this.range.page(enriched, total, range);
    }
    emptyWalletBalances() {
        return CURRENCIES.map((currency) => ({
            currency,
            inflow: '0',
            outflow: '0',
            balance: '0',
            reserved: '0',
            available: '0',
        }));
    }
    async walletBalance(userId) {
        const day = await this.businessDay.current();
        const todayShift = await this.prisma.shift.findUnique({
            where: { userId_businessDayId: { userId, businessDayId: day.id } },
        });
        if (todayShift) {
            if (todayShift.status !== 'OPEN') {
                return {
                    shiftId: null,
                    openedAt: null,
                    hasUnclosedPriorShift: false,
                    balances: this.emptyWalletBalances(),
                };
            }
            const [balances, reserved] = await Promise.all([
                this.calculateShiftWalletBalance(todayShift.id, this.prisma),
                this.reservedShiftWalletFunds(todayShift.id),
            ]);
            return {
                shiftId: todayShift.id,
                openedAt: todayShift.openedAt,
                hasUnclosedPriorShift: false,
                balances: balances.map((b) => {
                    const resAmt = reserved[b.currency] ?? (0, domain_1.dec)(0);
                    const available = (0, domain_1.dec)(b.balance).minus(resAmt);
                    return {
                        ...b,
                        reserved: resAmt.toFixed(),
                        available: available.toFixed(),
                    };
                }),
            };
        }
        // ຖ້າຍັງບໍ່ໄດ້ເປີດກະມື້ນີ້ ແຕ່ມີກະກ່ອນໜ້າທີ່ລືມກົດ "ປິດກະ" (ຍັງ OPEN),
        // ສະແດງຍອດຄົງເຫຼືອທີ່ລໍຖ້າຍົກມາກະມື້ນີ້ໃຫ້ຜູ້ໃຊ້ເຫັນກ່ອນເປີດກະ.
        const priorOpenShifts = await this.prisma.shift.findMany({
            where: { userId, closedAt: null, status: 'OPEN', businessDayId: { not: day.id } },
            orderBy: { openedAt: 'asc' },
            select: { id: true },
        });
        if (priorOpenShifts.length === 0) {
            return {
                shiftId: null,
                openedAt: null,
                hasUnclosedPriorShift: false,
                balances: this.emptyWalletBalances(),
            };
        }
        const totals = new Map(CURRENCIES.map((c) => [
            c,
            { inflow: (0, domain_1.dec)(0), outflow: (0, domain_1.dec)(0), balance: (0, domain_1.dec)(0), reserved: (0, domain_1.dec)(0) },
        ]));
        await Promise.all(priorOpenShifts.map(async (shift) => {
            const [balances, reserved] = await Promise.all([
                this.calculateShiftWalletBalance(shift.id, this.prisma),
                this.reservedShiftWalletFunds(shift.id),
            ]);
            for (const b of balances) {
                const acc = totals.get(b.currency);
                acc.inflow = acc.inflow.plus((0, domain_1.dec)(b.inflow));
                acc.outflow = acc.outflow.plus((0, domain_1.dec)(b.outflow));
                acc.balance = acc.balance.plus((0, domain_1.dec)(b.balance));
                acc.reserved = acc.reserved.plus(reserved[b.currency] ?? (0, domain_1.dec)(0));
            }
        }));
        return {
            shiftId: null,
            openedAt: null,
            hasUnclosedPriorShift: true,
            balances: CURRENCIES.map((currency) => {
                const acc = totals.get(currency);
                return {
                    currency,
                    inflow: acc.inflow.toFixed(),
                    outflow: acc.outflow.toFixed(),
                    balance: acc.balance.toFixed(),
                    reserved: acc.reserved.toFixed(),
                    available: acc.balance.minus(acc.reserved).toFixed(),
                };
            }),
        };
    }
    async findOpenCounterWalletShifts(client = this.prisma) {
        return client.shift.findMany({
            where: {
                status: 'OPEN',
                closedAt: null,
                OR: [
                    { user: { role: 'PAYMENT' } },
                    {
                        user: { role: { in: ['ADMIN', 'MANAGER'] } },
                        OR: [
                            { cashRequests: { some: { deletedAt: null } } },
                            {
                                cashTransactions: {
                                    some: {
                                        deletedAt: null,
                                        refType: { in: ['CashRequest', ...COUNTER_WALLET_REFS] },
                                    },
                                },
                            },
                        ],
                    },
                ],
            },
            include: { user: { select: { id: true, role: true } } },
            orderBy: { openedAt: 'desc' },
        });
    }
    /**
     * ຊອກຫາກະທີ່ຖືກະເປົ໋າເງິນສົດ (To Day) ສຳລັບການຈ່າຍ/ຮັບເງິນສົດໜ້າຮ້ານ:
     * - PAYMENT ໃຊ້ກະຂອງຕົນເອງ
     * - VALUER ຫຼື ຜູ້ອື່ນ ຈະອ້າງອີງກະຂອງຜູ້ອະນຸມັດ (Payment) ຫຼື ກະ Payment ທີ່ເປີດຢູ່
     */
    async resolveCounterCashShiftId(options) {
        const client = options.client ?? this.prisma;
        const { actor, openShiftId, preferredUserId } = options;
        if (actor.role === 'PAYMENT' && openShiftId) {
            const own = await client.shift.findFirst({
                where: { id: openShiftId, status: 'OPEN', closedAt: null },
                select: { id: true },
            });
            if (own)
                return own.id;
        }
        if (preferredUserId) {
            const prefShift = await client.shift.findFirst({
                where: {
                    userId: preferredUserId,
                    status: 'OPEN',
                    closedAt: null,
                    user: { role: { not: 'VALUER' } },
                },
                orderBy: { openedAt: 'desc' },
                select: { id: true },
            });
            if (prefShift)
                return prefShift.id;
        }
        const counterShifts = await this.findOpenCounterWalletShifts(client);
        if (openShiftId && actor.role !== 'VALUER') {
            const match = counterShifts.find((s) => s.id === openShiftId);
            if (match)
                return match.id;
        }
        const paymentShift = counterShifts.find((s) => s.user.role === 'PAYMENT');
        if (paymentShift)
            return paymentShift.id;
        if (counterShifts[0])
            return counterShifts[0].id;
        if (openShiftId && actor.role !== 'VALUER') {
            const fallback = await client.shift.findFirst({
                where: { id: openShiftId, status: 'OPEN', closedAt: null },
                select: { id: true },
            });
            if (fallback)
                return fallback.id;
        }
        return undefined;
    }
    /**
     * ຍອດລວມໃນກະເປົ໋າເງິນສົດ (To Day) ຂອງກະ Payment ທີ່ກຳລັງເປີດຢູ່,
     * ໃຊ້ໃຫ້ Valuer ກວດສອບຍອດພ້ອມໃຊ້ກ່ອນສ້າງ/ຢືນຢັນລາຍການຈ່າຍ-ຮັບເງິນສົດ.
     */
    async counterWalletBalance() {
        const shifts = await this.findOpenCounterWalletShifts(this.prisma);
        if (shifts.length === 0) {
            return {
                shiftId: null,
                hasOpenPaymentShift: false,
                shiftCount: 0,
                openedAt: null,
                balances: CURRENCIES.map((currency) => ({
                    currency,
                    inflow: '0',
                    outflow: '0',
                    balance: '0',
                    reserved: '0',
                    available: '0',
                })),
            };
        }
        const totals = new Map(CURRENCIES.map((c) => [
            c,
            { inflow: (0, domain_1.dec)(0), outflow: (0, domain_1.dec)(0), balance: (0, domain_1.dec)(0), reserved: (0, domain_1.dec)(0) },
        ]));
        await Promise.all(shifts.map(async (shift) => {
            const [balances, reserved] = await Promise.all([
                this.calculateShiftWalletBalance(shift.id, this.prisma),
                this.reservedShiftWalletFunds(shift.id),
            ]);
            for (const b of balances) {
                const acc = totals.get(b.currency);
                acc.inflow = acc.inflow.plus((0, domain_1.dec)(b.inflow));
                acc.outflow = acc.outflow.plus((0, domain_1.dec)(b.outflow));
                acc.balance = acc.balance.plus((0, domain_1.dec)(b.balance));
                acc.reserved = acc.reserved.plus(reserved[b.currency] ?? (0, domain_1.dec)(0));
            }
        }));
        return {
            shiftId: shifts[0].id,
            hasOpenPaymentShift: true,
            shiftCount: shifts.length,
            openedAt: shifts[0].openedAt,
            balances: CURRENCIES.map((currency) => {
                const acc = totals.get(currency);
                return {
                    currency,
                    inflow: acc.inflow.toFixed(),
                    outflow: acc.outflow.toFixed(),
                    balance: acc.balance.toFixed(),
                    reserved: acc.reserved.toFixed(),
                    available: acc.balance.minus(acc.reserved).toFixed(),
                };
            }),
        };
    }
    /**
     * ຍອດເງິນສົດໃນກະເປົ໋າຂອງກະທີ່ຍັງບໍ່ທັນປິດ (OPEN / PENDING_APPROVAL) ຈົນຮອດ `asOf`,
     * ເພື່ອໃຫ້ COH Cash / Wealth ນັບລວມເງິນທີ່ຍັງຢູ່ກັບໜ້າຮ້ານກ່ອນປິດກະກັບຄືນ Module Cash.
     */
    async openShiftWalletTotals(asOf) {
        const totals = {
            LAK: (0, domain_1.dec)(0),
            THB: (0, domain_1.dec)(0),
            USD: (0, domain_1.dec)(0),
        };
        const date = asOf ?? (await this.businessDay.current()).date;
        const openShifts = await this.prisma.shift.findMany({
            where: {
                status: { in: ['OPEN', 'PENDING_APPROVAL'] },
                businessDay: { date: { lte: date } },
            },
            select: { id: true },
        });
        if (openShifts.length === 0)
            return totals;
        const results = await Promise.all(openShifts.map((s) => this.calculateShiftWalletBalance(s.id, this.prisma)));
        for (const balances of results) {
            for (const b of balances) {
                totals[b.currency] = totals[b.currency].plus((0, domain_1.dec)(b.balance));
            }
        }
        return totals;
    }
    async cashHistory(query, user) {
        const range = this.range.resolve(query, user);
        const where = {
            deletedAt: null,
            createdAt: history_range_service_1.HistoryRangeService.window(range),
            ...MODULE_CASH_SCOPE,
        };
        const [rows, total] = await this.prisma.$transaction([
            this.prisma.cashTransaction.findMany({
                where,
                orderBy: { createdAt: 'desc' },
                skip: range.skip,
                take: range.take,
            }),
            this.prisma.cashTransaction.count({ where }),
        ]);
        return this.range.page(await this.audit.withCreatorNames(rows), total, range);
    }
    /* ---------------------------------------------------------------- *
     * §3.7 — Module Bank
     * ---------------------------------------------------------------- */
    async createBankTransaction(dto, user) {
        const amount = (0, domain_1.dec)(dto.amount);
        if (!amount.isFinite() || amount.lte(0)) {
            throw new common_1.BadRequestException('ຈຳນວນເງິນຕ້ອງໃຫຍ່ກວ່າ 0');
        }
        const bank = await this.prisma.bankAccount.findUnique({ where: { id: dto.bankAccountId } });
        if (!bank)
            throw new common_1.NotFoundException('ບໍ່ພົບບັນຊີທະນາຄານ');
        if (BANK_SIGN[dto.type] === -1) {
            await this.assertSufficientFunds([{ method: 'BANK', bankAccountId: dto.bankAccountId, currency: dto.currency, amount }], 'ການຖອນ/ຈ່າຍຈາກທະນາຄານ');
        }
        const day = await this.businessDay.current();
        const created = await this.prisma.bankTransaction.create({
            data: {
                businessDayId: day.id,
                bankAccountId: dto.bankAccountId,
                type: dto.type,
                currency: dto.currency,
                amount: D(amount),
                note: dto.note ?? null,
                createdById: user.id,
            },
        });
        await this.audit.record({
            actorId: user.id,
            action: 'CREATE',
            entity: 'BankTransaction',
            entityId: created.id,
            after: { bank: bank.code, type: dto.type, currency: dto.currency, amount: amount.toFixed() },
        });
        return created;
    }
    /**
     * Per-bank, per-currency actual balance beside the ເງິນ Bank ສຸດທິ figure.
     *
     *   ຍອດເງິນຂາດດຸນ = ຍອດຕົວຈິງ − ຍອດສຸດທິ
     *
     * A non-zero variance is the shop's signal that the ledger and the bank
     * statement have diverged, so it is surfaced rather than reconciled away.
     */
    /**
     * ຍອດທະນາຄານ ຢູ່ມື້ການຄ້າໜຶ່ງ. `asOf` ວ່າງ = ມື້ນີ້.
     *
     * ປົກກະຕິ (Module Bank ຂອງ FC/Admin) ຈະຍົກຍອດຂ້າມມື້ — ເງິນໃນບັນຊີບໍ່ໄດ້ຫາຍຕອນຂຶ້ນມື້ໃໝ່.
     * ແຕ່ຖ້າ `options?.todayOnly` ເປັນ true (ໜ້າ Bank (To Day) ຂອງ Payment),
     * ຈະບໍ່ລວມຍອດຍົກມາ (opening = 0) ເພື່ອໃຫ້ລີເຊັດເປັນ 0 ເມື່ອຂຶ້ນມື້ໃໝ່
     * ແລະ ສະແດງສະເພາະຍອດສຸດທິຂອງມື້ນັ້ນ (inflow − outflow).
     */
    async bankBalances(asOf, refTypes, options) {
        const date = asOf ?? (await this.businessDay.current()).date;
        const todayOnly = options?.todayOnly ?? false;
        // ກອງຕາມທີ່ມາ ເມື່ອຜູ້ເອີ້ນລະບຸ — ໜ້າ Bank (To Day) ຂອງ payment ສະແດງ
        // ສະເພາະເງິນໜ້າຮ້ານ (Buyback / ປ່ຽນເປັນເງິນ / ສິນເຊື່ອ) ຕາມທີ່ລູກຄ້າກຳນົດ.
        const source = refTypes?.length ? { refType: { in: refTypes } } : {};
        const [accounts, rows, priorRows, netBalances] = await Promise.all([
            this.prisma.bankAccount.findMany({ orderBy: { sortOrder: 'asc' } }),
            this.prisma.bankTransaction.groupBy({
                by: ['bankAccountId', 'currency', 'type'],
                where: { deletedAt: null, businessDay: { date }, ...source },
                _sum: { amount: true },
            }),
            todayOnly
                ? Promise.resolve([])
                : this.prisma.bankTransaction.groupBy({
                    by: ['bankAccountId', 'currency', 'type'],
                    where: { deletedAt: null, businessDay: { date: { lt: date } }, ...source },
                    _sum: { amount: true },
                }),
            this.prisma.bankNetBalance.findMany({ where: { businessDay: { date } } }),
        ]);
        const netByKey = new Map(netBalances.map((n) => [`${n.bankAccountId}:${n.currency}`, (0, domain_1.dec)(n.netAmount.toFixed())]));
        const movement = (source, accountId, currency) => {
            let inflow = (0, domain_1.dec)(0);
            let outflow = (0, domain_1.dec)(0);
            for (const row of source) {
                if (row.bankAccountId !== accountId || row.currency !== currency)
                    continue;
                const amount = (0, domain_1.dec)(row._sum.amount?.toFixed() ?? 0);
                if (BANK_SIGN[row.type] === 1)
                    inflow = inflow.plus(amount);
                else
                    outflow = outflow.plus(amount);
            }
            return { inflow, outflow };
        };
        return accounts.flatMap((account) => {
            const currencyRows = CURRENCIES.map((currency) => {
                const day = movement(rows, account.id, currency);
                const before = movement(priorRows, account.id, currency);
                const opening = before.inflow.minus(before.outflow);
                // ຍອດຕົວຈິງ = ຍົກມາ + ເຂົ້າມື້ນີ້ − ອອກມື້ນີ້.
                const actual = opening.plus(day.inflow).minus(day.outflow);
                const net = netByKey.get(`${account.id}:${currency}`);
                return {
                    bankAccountId: account.id,
                    bankCode: account.code,
                    bankNameLo: account.nameLo,
                    currency,
                    /** ຍອດຍົກມາ ຈາກມື້ກ່ອນໜ້າ. */
                    opening: opening.toFixed(),
                    inflow: day.inflow.toFixed(),
                    outflow: day.outflow.toFixed(),
                    actual: actual.toFixed(),
                    net: net ? net.toFixed() : null,
                    variance: net ? actual.minus(net).toFixed() : null,
                    hasActivity: !day.inflow.isZero() ||
                        !day.outflow.isZero() ||
                        !opening.isZero() ||
                        !actual.isZero() ||
                        net !== undefined,
                };
            });
            // Keep inactive banks only while they still carry balance or today's activity
            // so COH / Wealth / Module Bank never lose deposits after soft deactivation.
            if (!account.isActive && currencyRows.every((r) => !r.hasActivity)) {
                return [];
            }
            return currencyRows.map(({ hasActivity: _hasActivity, ...row }) => row);
        });
    }
    /** ADMIN/MANAGER only — enforced by @Roles on the controller. */
    async setBankNetBalance(dto, user) {
        const bank = await this.prisma.bankAccount.findUnique({ where: { id: dto.bankAccountId } });
        if (!bank)
            throw new common_1.NotFoundException('ບໍ່ພົບບັນຊີທະນາຄານ');
        const day = await this.businessDay.current();
        const netAmount = (0, domain_1.dec)(dto.netAmount);
        const saved = await this.prisma.bankNetBalance.upsert({
            where: {
                businessDayId_bankAccountId_currency: {
                    businessDayId: day.id,
                    bankAccountId: dto.bankAccountId,
                    currency: dto.currency,
                },
            },
            update: { netAmount: D(netAmount), enteredById: user.id },
            create: {
                businessDayId: day.id,
                bankAccountId: dto.bankAccountId,
                currency: dto.currency,
                netAmount: D(netAmount),
                enteredById: user.id,
            },
        });
        await this.audit.record({
            actorId: user.id,
            action: 'UPDATE',
            entity: 'BankNetBalance',
            entityId: saved.id,
            after: { bank: bank.code, currency: dto.currency, netAmount: netAmount.toFixed() },
            summary: `ຕັ້ງເງິນ Bank ສຸດທິ ${bank.nameLo} ${dto.currency} = ${netAmount.toFixed(0)}`,
        });
        return saved;
    }
    async bankHistory(query, user, refTypes) {
        const range = this.range.resolve(query, user);
        const where = {
            deletedAt: null,
            createdAt: history_range_service_1.HistoryRangeService.window(range),
            ...(refTypes?.length ? { refType: { in: refTypes } } : {}),
        };
        const [rows, total] = await this.prisma.$transaction([
            this.prisma.bankTransaction.findMany({
                where,
                include: { bankAccount: true },
                orderBy: { createdAt: 'desc' },
                skip: range.skip,
                take: range.take,
            }),
            this.prisma.bankTransaction.count({ where }),
        ]);
        return this.range.page(await this.audit.withCreatorNames(rows), total, range);
    }
};
exports.CashService = CashService;
exports.CashService = CashService = __decorate([
    (0, common_1.Injectable)(),
    __metadata("design:paramtypes", [prisma_service_1.PrismaService,
        audit_service_1.AuditService,
        approval_service_1.ApprovalService,
        business_day_service_1.BusinessDayService,
        notifications_service_1.NotificationsService,
        history_range_service_1.HistoryRangeService])
], CashService);
//# sourceMappingURL=cash.service.js.map