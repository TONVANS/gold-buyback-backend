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
exports.StockService = void 0;
const common_1 = require("@nestjs/common");
const client_1 = require("@prisma/client");
const domain_1 = require("@kpv/domain");
const prisma_service_1 = require("../../prisma/prisma.service");
const audit_service_1 = require("../../common/services/audit.service");
const approval_service_1 = require("../../common/services/approval.service");
const business_day_service_1 = require("../../common/services/business-day.service");
const history_range_service_1 = require("../../common/services/history-range.service");
const stock_ledger_service_1 = require("../../common/services/stock-ledger.service");
const apar_posting_service_1 = require("../../common/services/apar-posting.service");
const notifications_service_1 = require("../notifications/notifications.service");
const D = (value) => new client_1.Prisma.Decimal(value.toFixed());
const toDec = (value) => (0, domain_1.dec)(value?.toFixed() ?? 0);
/**
 * TOR §7.1 / §7.2 / §7.3 — the warehouse.
 *
 * Two rules shape this module:
 *
 *  1. A Stock OUT does not take effect when it is created. It waits for
 *     Admin/Manager approval, because an unapproved OUT that had already
 *     deducted stock would let anyone move gold out of the shop.
 *
 *  2. An OUT to FACTORY does not take effect even when approved. It parks in
 *     `FactoryOutTracking` until the factory reports the assessed weight
 *     (§7.3) — the shop does not know how much gold it has actually parted
 *     with until then.
 */
let StockService = class StockService {
    prisma;
    audit;
    approval;
    businessDay;
    stockLedger;
    apar;
    notifications;
    range;
    constructor(prisma, audit, approval, businessDay, stockLedger, apar, notifications, range) {
        this.prisma = prisma;
        this.audit = audit;
        this.approval = approval;
        this.businessDay = businessDay;
        this.stockLedger = stockLedger;
        this.apar = apar;
        this.notifications = notifications;
        this.range = range;
    }
    /* ---------------------------------------------------------------- *
     * Stock IN — §7.1 (NEW) and §7.2 (OLD)
     * ---------------------------------------------------------------- */
    /**
     * Stock IN takes effect immediately: the gold is physically in the shop, so
     * withholding it from the ledger would understate what the shop holds.
     */
    async stockIn(dto, user) {
        /*
         * ຄຳເກົ່າເຂົ້າສາງ ມາຈາກ Cashier ສະເໝີ (TOR §7.1 ຕາມທີ່ລູກຄ້າແຈ້ງ): ມັນຄື
         * ຄຳທີ່ຮັບຊື້ຄືນໜ້າຮ້ານ. ບັງຄັບຢູ່ server ບໍ່ແມ່ນແຕ່ຢູ່ຟອມ, ເພື່ອບໍ່ໃຫ້
         * ຄຳເກົ່າຖືກບັນທຶກເປັນໜີ້ຕ້ອງສົ່ງຄືນໃຫ້ຜູ້ສະໜອງໂດຍບັງເອີນ.
         */
        const partner = dto.scope === 'OLD'
            ? await this.prisma.partnerSource.findFirst({
                where: { code: 'CASHIER', deletedAt: null },
            })
            : dto.partnerId
                ? await this.prisma.partnerSource.findFirst({
                    where: { id: dto.partnerId, deletedAt: null },
                })
                : null;
        if (!partner)
            throw new common_1.NotFoundException('ບໍ່ພົບແຫຼ່ງທີ່ມາ');
        const partnerId = partner.id;
        const lines = dto.lines.map((line) => ({
            ...line,
            goldG: (0, domain_1.lineGoldWeight)(line.weightG, line.quantity),
        }));
        const totalGoldG = lines.reduce((sum, l) => sum.plus(l.goldG), (0, domain_1.dec)(0));
        const totalQuantity = lines.reduce((sum, l) => sum + l.quantity, 0);
        const totalCost = (0, domain_1.dec)(dto.totalCost);
        if (totalGoldG.lte(0))
            throw new common_1.BadRequestException('ນ້ຳໜັກລວມຕ້ອງໃຫຍ່ກວ່າ 0');
        // ລາຄາ/g = ຕົ້ນທຶນຄໍາ / GOLD (g)
        const perG = totalCost.div(totalGoldG);
        const day = await this.businessDay.current();
        // ຄ່າແຮງ ມີແຕ່ຝັ່ງ Stock (NEW); ຖ້າ client ເກົ່າສົ່ງມາກັບ OLD ກໍຖິ້ມ.
        const laborFeeThb = dto.scope === 'NEW' ? (0, domain_1.dec)(dto.laborFeeThb ?? 0) : (0, domain_1.dec)(0);
        if (dto.scope === 'NEW' && laborFeeThb.gt(0) && !partner.tracksCashApAr) {
            throw new common_1.BadRequestException(`ແຫຼ່ງ "${partner.nameLo}" ບໍ່ໄດ້ເປີດຕິດຕາມ AP/AR (Cash) — ບໍ່ສາມາດບັນທຶກຄ່າແຮງຊ່າງໄດ້`);
        }
        return this.prisma.$transaction(async (tx) => {
            const movement = await tx.stockMovement.create({
                data: {
                    code: await this.nextCode(tx, 'IN'),
                    scope: dto.scope,
                    type: 'IN',
                    partnerId,
                    totalQuantity,
                    totalGoldG: D(totalGoldG),
                    totalCost: D(totalCost),
                    pricePerG: D(perG),
                    pricePerBaht: D((0, domain_1.pricePerBaht)(perG)),
                    laborFeeThb: D(laborFeeThb),
                    status: 'COMPLETED',
                    note: dto.note ?? null,
                    createdById: user.id,
                    approvedById: user.id,
                    approvedAt: new Date(),
                    lines: {
                        create: lines.map((line) => ({
                            goldSkuId: line.goldSkuId ?? null,
                            goldTypeId: line.goldTypeId ?? null,
                            goldItemId: line.goldItemId ?? null,
                            oldCategory: dto.scope === 'OLD' ? (line.oldCategory ?? null) : null,
                            weightG: D((0, domain_1.dec)(line.weightG)),
                            quantity: line.quantity,
                            goldG: D(line.goldG),
                            cost: D(line.goldG.mul(perG)),
                        })),
                    },
                },
                include: { lines: true },
            });
            if (dto.scope === 'NEW') {
                await this.stockLedger.postNew(tx, {
                    businessDayId: day.id,
                    goldInG: totalGoldG,
                    priceIn: totalCost,
                    partnerLabel: partner.nameLo,
                    typeLabel: `IN — ${movement.code}`,
                    movementId: movement.id,
                    createdById: user.id,
                });
                await this.refreshSkuBalances(tx, day.id, lines, 'IN');
            }
            else {
                for (const line of lines) {
                    if (!line.goldTypeId)
                        continue;
                    await this.stockLedger.postOld(tx, {
                        goldTypeId: line.goldTypeId,
                        businessDayId: day.id,
                        goldInG: line.goldG,
                        priceIn: line.goldG.mul(perG),
                        partnerLabel: partner.nameLo,
                        typeLabel: `IN — ${movement.code}`,
                        movementId: movement.id,
                        createdById: user.id,
                    });
                }
            }
            // §8.3 — gold received creates or settles an obligation to the partner.
            await this.apar.postGold(tx, {
                scope: dto.scope,
                type: 'IN',
                partnerId,
                weightG: totalGoldG,
                cost: totalCost,
                movementId: movement.id,
                refType: 'STOCK_IN',
                createdById: user.id,
            });
            // §9.2 — ຄ່າແຮງຊ່າງ on a Stock IN is a cash payable until settled.
            if (laborFeeThb.gt(0)) {
                await this.apar.postCash(tx, {
                    reason: 'LABOR_PAYABLE',
                    currency: 'THB',
                    amount: laborFeeThb,
                    refId: movement.id,
                    partnerId,
                    note: `ຄ່າແຮງຊ່າງ ${movement.code}`,
                    createdById: user.id,
                });
            }
            await this.audit.record({
                actorId: user.id,
                action: 'CREATE',
                entity: 'StockMovement',
                entityId: movement.id,
                after: { code: movement.code, totalGoldG: totalGoldG.toFixed(), scope: dto.scope },
                summary: `Stock IN ${movement.code} — ${totalGoldG.toFixed()} g ຈາກ ${partner.nameLo}`,
            }, tx);
            return movement;
        });
    }
    /* ---------------------------------------------------------------- *
     * Stock OUT — requires Admin/Manager approval
     * ---------------------------------------------------------------- */
    async stockOut(dto, user) {
        const partner = await this.prisma.partnerSource.findFirst({
            where: { id: dto.partnerId, deletedAt: null },
        });
        if (!partner)
            throw new common_1.NotFoundException('ບໍ່ພົບແຫຼ່ງສົ່ງອອກ');
        const lines = dto.lines.map((line) => ({
            ...line,
            goldG: (0, domain_1.lineGoldWeight)(line.weightG, line.quantity),
        }));
        const totalGoldG = lines.reduce((sum, l) => sum.plus(l.goldG), (0, domain_1.dec)(0));
        const totalQuantity = lines.reduce((sum, l) => sum + l.quantity, 0);
        if (totalGoldG.lte(0))
            throw new common_1.BadRequestException('ນ້ຳໜັກລວມຕ້ອງໃຫຍ່ກວ່າ 0');
        // ⚠ §7.2: never let an OUT exceed what the bucket actually holds.
        if (dto.scope === 'OLD') {
            const byType = new Map();
            for (const line of lines) {
                if (!line.goldTypeId)
                    continue;
                byType.set(line.goldTypeId, (byType.get(line.goldTypeId) ?? (0, domain_1.dec)(0)).plus(line.goldG));
            }
            for (const [goldTypeId, requested] of byType) {
                const available = await this.stockLedger.availableOldWeight(goldTypeId);
                const check = (0, domain_1.checkStockOut)(available, requested);
                if (!check.allowed)
                    throw new common_1.BadRequestException(check.messageLo);
            }
        }
        else {
            const position = await this.stockLedger.newPosition();
            const check = (0, domain_1.checkStockOut)(position.weightG, totalGoldG);
            if (!check.allowed)
                throw new common_1.BadRequestException(check.messageLo);
        }
        // For Stock OUT:
        // If scope is OLD, cost is based on the specific gold type balance from stockOldTypeBalance.
        // If scope is NEW, cost is based on WAC.
        let perG;
        let totalCost;
        const lineCosts = [];
        if (dto.scope === 'OLD') {
            let accumulatedCost = (0, domain_1.dec)(0);
            for (const line of lines) {
                if (!line.goldTypeId) {
                    lineCosts.push((0, domain_1.dec)(0));
                    continue;
                }
                const balance = await this.prisma.stockOldTypeBalance.findFirst({
                    where: { goldTypeId: line.goldTypeId },
                    orderBy: { updatedAt: 'desc' },
                });
                const closingWeight = toDec(balance?.closingWeightG);
                const closingCost = toDec(balance?.closingCost);
                let typeRate = (0, domain_1.dec)(0);
                if (closingWeight.gt(0) && closingCost.gt(0)) {
                    typeRate = closingCost.div(closingWeight);
                }
                else {
                    const opWeight = toDec(balance?.openingWeightG);
                    const opCost = toDec(balance?.openingCost);
                    if (opWeight.gt(0) && opCost.gt(0)) {
                        typeRate = opCost.div(opWeight);
                    }
                    else {
                        typeRate = (await this.stockLedger.currentWac()).pricePerG;
                    }
                }
                const lineCost = line.goldG.mul(typeRate);
                lineCosts.push(lineCost);
                accumulatedCost = accumulatedCost.plus(lineCost);
            }
            totalCost = accumulatedCost;
            perG = totalGoldG.gt(0) ? totalCost.div(totalGoldG) : (0, domain_1.dec)(0);
        }
        else {
            const newPos = await this.stockLedger.newPosition();
            perG = newPos.weightG.gt(0) ? newPos.cost.div(newPos.weightG) : (0, domain_1.dec)(0);
            totalCost = totalGoldG.mul(perG);
            for (const line of lines) {
                lineCosts.push(line.goldG.mul(perG));
            }
        }
        const isFactory = dto.scope === 'OLD' &&
            (partner.type === 'FACTORY' || (!partner.type && partner.code === 'FACTORY'));
        const effectiveGoldPercent = isFactory ? null : (dto.goldPercent ? (0, domain_1.dec)(dto.goldPercent) : null);
        const movement = await this.prisma.stockMovement.create({
            data: {
                code: await this.nextCode(this.prisma, 'OUT'),
                scope: dto.scope,
                type: 'OUT',
                partnerId: dto.partnerId,
                cabinetId: dto.cabinetId ?? null,
                transformType: dto.transformType ?? null,
                goldPercent: effectiveGoldPercent ? D(effectiveGoldPercent) : null,
                expectedReturnG: effectiveGoldPercent ? D((0, domain_1.expectedReturnWeight)(totalGoldG, effectiveGoldPercent)) : null,
                totalQuantity,
                totalGoldG: D(totalGoldG),
                totalCost: D(totalCost),
                pricePerG: D(perG),
                pricePerBaht: D((0, domain_1.pricePerBaht)(perG)),
                status: 'PENDING',
                note: dto.note ?? null,
                createdById: user.id,
                lines: {
                    create: lines.map((line, idx) => ({
                        goldSkuId: line.goldSkuId ?? null,
                        goldTypeId: line.goldTypeId ?? null,
                        weightG: D((0, domain_1.dec)(line.weightG)),
                        quantity: line.quantity,
                        goldG: D(line.goldG),
                        cost: D(lineCosts[idx]),
                    })),
                },
            },
            include: { lines: true },
        });
        await this.audit.record({
            actorId: user.id,
            action: 'CREATE',
            entity: 'StockMovement',
            entityId: movement.id,
            after: { code: movement.code, totalGoldG: totalGoldG.toFixed() },
            summary: `ຮ້ອງຂໍ Stock OUT ${movement.code} — ${totalGoldG.toFixed()} g ໄປ ${partner.nameLo}`,
        });
        /*
         * ທັງ Admin ແລະ Manager ອະນຸມັດ Stock OUT ໄດ້ (TOR §7.2) ແຕ່ການແຈ້ງເຕືອນ
         * ຮັບໄດ້ Role ດຽວຕໍ່ແຖວ — ສົ່ງສອງແຖວ, ບໍ່ດັ່ງນັ້ນ Manager ຈະບໍ່ເຫັນກະດິ່ງ
         * ແລະ ລາຍການຈະຄ້າງລໍຖ້າໂດຍບໍ່ມີໃຜຮູ້.
         */
        for (const recipientRole of ['ADMIN', 'MANAGER']) {
            await this.notifications.notify({
                kind: 'STOCK_OUT_APPROVAL',
                recipientRole,
                title: 'ມີ Stock OUT ລໍຖ້າອະນຸມັດ',
                body: `${movement.code} — ${totalGoldG.toFixed()} g ໄປ ${partner.nameLo}`,
                refType: 'StockMovement',
                refId: movement.id,
            });
        }
        return movement;
    }
    /**
     * Admin/Manager approves a Stock OUT.
     *
     * For every destination except FACTORY the stock moves here. For FACTORY it
     * does NOT: the row is parked in FactoryOutTracking until the assessed
     * weight comes back (§7.3).
     */
    async reviewOut(id, dto, user) {
        const movement = await this.prisma.stockMovement.findFirst({
            where: { id, deletedAt: null },
            include: { lines: true, partner: true },
        });
        if (!movement)
            throw new common_1.NotFoundException('ບໍ່ພົບລາຍການ');
        if (!movement.partner)
            throw new common_1.BadRequestException('ລາຍການນີ້ບໍ່ມີແຫຼ່ງສົ່ງອອກ');
        const next = dto.decision === 'APPROVED' ? 'APPROVED' : 'REJECTED';
        this.approval.assertTransition(movement.status, next);
        const day = await this.businessDay.current();
        const isFactory = movement.scope === 'OLD' &&
            (movement.partner.type === 'FACTORY' ||
                (!movement.partner.type && movement.partner.code === 'FACTORY'));
        return this.prisma.$transaction(async (tx) => {
            if (dto.decision === 'APPROVED') {
                if (isFactory) {
                    // §7.3 — park it; nothing is deducted yet.
                    await tx.factoryOutTracking.create({
                        data: {
                            movementId: movement.id,
                            partnerId: movement.partnerId,
                            goldOutG: movement.totalGoldG,
                            cost: movement.totalCost,
                            status: 'AWAITING_ASSESSMENT',
                        },
                    });
                    await this.notifications.notify({
                        kind: 'FACTORY_ASSESSMENT',
                        recipientRole: 'WAREHOUSE',
                        title: 'ລໍຖ້າ FACTORY ປະເມີນນ້ຳໜັກ',
                        body: `${movement.code} — ${movement.totalGoldG.toFixed()} g`,
                        refType: 'StockMovement',
                        refId: movement.id,
                    }, tx);
                }
                else {
                    await this.applyOut(tx, movement, day.id, user.id);
                }
            }
            const updated = await tx.stockMovement.update({
                where: { id },
                data: {
                    // A FACTORY OUT stays APPROVED until §7.3 completes it.
                    status: dto.decision === 'APPROVED' ? (isFactory ? 'APPROVED' : 'COMPLETED') : 'REJECTED',
                    approvedById: user.id,
                    approvedAt: new Date(),
                    rejectReason: dto.decision === 'REJECTED' ? (dto.reason ?? null) : null,
                },
            });
            await this.audit.record({
                actorId: user.id,
                action: dto.decision === 'APPROVED' ? 'APPROVE' : 'REJECT',
                entity: 'StockMovement',
                entityId: id,
                before: { status: movement.status },
                after: { status: updated.status },
                summary: `${dto.decision === 'APPROVED' ? 'ອະນຸມັດ' : 'ປະຕິເສດ'} Stock OUT ${movement.code}`,
            }, tx);
            await this.notifications.resolveByRef('StockMovement', id, tx, ['STOCK_OUT_APPROVAL']);
            // Notify creator of the review outcome unless a FACTORY_ASSESSMENT alert was
            // already sent to Warehouse for this same approval.
            if (movement.createdById &&
                movement.createdById !== user.id &&
                !(dto.decision === 'APPROVED' && isFactory)) {
                await this.notifications.notify({
                    kind: 'APPROVAL_RESULT',
                    recipientUserId: movement.createdById,
                    title: dto.decision === 'APPROVED'
                        ? `Stock OUT ${movement.code} ຖືກອະນຸມັດແລ້ວ`
                        : `Stock OUT ${movement.code} ຖືກປະຕິເສດ`,
                    body: dto.reason ??
                        `${movement.totalGoldG.toFixed()} g${movement.partner ? ` ໄປ ${movement.partner.nameLo}` : ''}`,
                    refType: 'StockMovement',
                    refId: id,
                }, tx);
            }
            return updated;
        });
    }
    /** Deduct the stock and post the AP/AR (GOLD) side of an approved OUT. */
    async applyOut(tx, movement, businessDayId, userId) {
        const totalGoldG = toDec(movement.totalGoldG);
        const totalCost = toDec(movement.totalCost);
        if (movement.scope === 'NEW') {
            await this.stockLedger.postNew(tx, {
                businessDayId,
                goldOutG: totalGoldG,
                priceOut: totalCost,
                partnerLabel: movement.partner?.nameLo,
                typeLabel: `OUT — ${movement.code}`,
                movementId: movement.id,
                createdById: userId,
            });
            await this.refreshSkuBalances(tx, businessDayId, movement.lines.map((l) => ({
                goldSkuId: l.goldSkuId ?? undefined,
                quantity: l.quantity,
                weightG: l.weightG.toFixed(),
            })), 'OUT');
        }
        else {
            for (const line of movement.lines) {
                if (!line.goldTypeId)
                    continue;
                await this.stockLedger.postOld(tx, {
                    goldTypeId: line.goldTypeId,
                    businessDayId,
                    goldOutG: toDec(line.goldG),
                    priceOut: toDec(line.cost),
                    partnerLabel: movement.partner?.nameLo,
                    typeLabel: `OUT — ${movement.code}`,
                    movementId: movement.id,
                    createdById: userId,
                });
            }
        }
        if (movement.partnerId) {
            const aparWeight = movement.expectedReturnG
                ? toDec(movement.expectedReturnG)
                : totalGoldG;
            await this.apar.postGold(tx, {
                scope: movement.scope,
                type: 'OUT',
                partnerId: movement.partnerId,
                weightG: aparWeight,
                cost: totalCost,
                movementId: movement.id,
                refType: 'STOCK_OUT',
                createdById: userId,
            });
        }
    }
    /* ---------------------------------------------------------------- *
     * §7.3 — ຕິດຕາມ Stock Out ໄປ FACTORY
     * ---------------------------------------------------------------- */
    /**
     * ລາຍການຕິດຕາມ FACTORY (TOR §7.3).
     *
     * ສົ່ງ ປະເພດຄຳ ແລະ ຜູ້ອັບເດດ ມານຳ: ແຖວໜຶ່ງອາດມີຫຼາຍປະເພດຄຳ (OUT ຮັບຫຼາຍ
     * ປະເພດໃນລາຍການດຽວ), ສະນັ້ນສົ່ງເປັນລາຍການ ບໍ່ແມ່ນຄ່າດຽວ. ຊື່ຜູ້ອັບເດດ
     * ດຶງເປັນ query ດຽວຕໍ່ໜ້າ ບໍ່ແມ່ນ join ຕໍ່ແຖວ.
     */
    async listFactoryTracking(query, user) {
        const range = this.range.resolve(query, user);
        /*
         * ຄິວລໍຖ້າປະເມີນ ບໍ່ແມ່ນລາຍການປະຫວັດ — ມັນຍັງຄ້າງຢູ່ຈົນກວ່າ FACTORY ຈະຕອບ,
         * ເຊິ່ງອາດເປັນອາທິດ. ຖ້າເອົາຊ່ວງວັນທີເລີ່ມຕົ້ນ (= ມື້ນີ້) ມາກອງມັນ ແຖວທີ່
         * ອະນຸມັດມື້ວານຈະຫາຍໄປທັນທີທີ່ຂຶ້ນມື້ໃໝ່ ທັງທີ່ຍັງບໍ່ທັນໄດ້ເຮັດ.
         *
         * ສະນັ້ນ: ຂໍຄິວມາລ້າໆ (`status=AWAITING_ASSESSMENT` ບໍ່ມີວັນທີ) = ເອົາທຸກແຖວ
         * ທີ່ຍັງຄ້າງ. ຖ້າຜູ້ໃຊ້ລະບຸວັນທີເອງ ກໍ່ກອງຕາມນັ້ນ — ບໍ່ມີການມິດງຽບ.
         */
        const explicitRange = Boolean(query.from_date ?? query.fromDate ?? query.to_date ?? query.toDate);
        const openQueue = query.status === 'AWAITING_ASSESSMENT' && !explicitRange;
        const where = {
            ...(openQueue ? {} : { createdAt: history_range_service_1.HistoryRangeService.window(range) }),
            ...(query.status ? { status: query.status } : {}),
        };
        const [rows, total] = await this.prisma.$transaction([
            this.prisma.factoryOutTracking.findMany({
                where,
                include: {
                    movement: {
                        include: { lines: { include: { goldType: true } }, partner: true },
                    },
                    partner: true,
                },
                orderBy: { createdAt: 'desc' },
                skip: range.skip,
                take: range.take,
            }),
            this.prisma.factoryOutTracking.count({ where }),
        ]);
        /*
         * ຜູ້ບັນທຶກ = ຜູ້ທີ່ສ້າງລາຍການສົ່ງຄຳອອກ FACTORY (ຢູ່ຕາຕະລາງ StockMovement),
         * ສ່ວນ ຜູ້ແກ້ໄຂ = ຜູ້ປ້ອນນ້ຳໜັກທີ່ FACTORY ປະເມີນ. ສອງຄົນນີ້ມັກຕ່າງກັນ
         * ຈຶ່ງສະແດງທັງສອງ.
         */
        const actorIds = [
            ...new Set(rows
                .flatMap((r) => [r.updatedById, r.movement.createdById])
                .filter((id) => Boolean(id))),
        ];
        const actors = actorIds.length
            ? await this.prisma.user.findMany({
                where: { id: { in: actorIds } },
                select: { id: true, fullName: true },
            })
            : [];
        const nameById = new Map(actors.map((u) => [u.id, u.fullName]));
        return this.range.page(rows.map((row) => ({
            ...row,
            createdBy: nameById.get(row.movement.createdById) ?? '—',
            updatedBy: row.updatedById ? (nameById.get(row.updatedById) ?? '—') : '—',
            goldTypesLo: [
                ...new Set(row.movement.lines
                    .map((l) => l.goldType?.nameLo)
                    .filter((n) => Boolean(n))),
            ].join(', '),
        })), total, range);
    }
    /**
     * ອັບເດດ ນໍ້າໜັກg FACTORY ປະເມີນ.
     *
     * This is where a FACTORY OUT finally takes effect: Stock (OLD) is deducted
     * at the weight KPV sent, and AP/AR (GOLD) is booked at the weight FACTORY
     * acknowledged. The two differ by the melt loss, which is precisely the
     * discrepancy the shop needs visible.
     *
     * Once COMPLETED only ADMIN/MANAGER may edit — enforced on the controller.
     */
    async recordFactoryAssessment(id, dto, user) {
        const tracking = await this.prisma.factoryOutTracking.findUnique({
            where: { id },
            include: { movement: { include: { lines: true, partner: true } } },
        });
        if (!tracking)
            throw new common_1.NotFoundException('ບໍ່ພົບລາຍການຕິດຕາມ');
        const assessed = (0, domain_1.dec)(dto.factoryAssessedG);
        if (assessed.gt(toDec(tracking.goldOutG))) {
            throw new common_1.BadRequestException(`ນ້ຳໜັກທີ່ FACTORY ປະເມີນ (${assessed.toFixed()} g) ຕ້ອງບໍ່ເກີນ ຄຳເກົ່າອອກລວມ (${toDec(tracking.goldOutG).toFixed()} g)`);
        }
        if (!assessed.isFinite() || assessed.lte(0)) {
            throw new common_1.BadRequestException('ນ້ຳໜັກທີ່ FACTORY ປະເມີນຕ້ອງໃຫຍ່ກວ່າ 0');
        }
        if (assessed.gt(toDec(tracking.goldOutG))) {
            throw new common_1.BadRequestException(`ນ້ຳໜັກທີ່ FACTORY ປະເມີນ (${assessed.toFixed()} g) ຕ້ອງບໍ່ເກີນ ຄຳເກົ່າອອກລວມ (${toDec(tracking.goldOutG).toFixed()} g)`);
        }
        const wasCompleted = tracking.status === 'COMPLETED';
        const day = await this.businessDay.current();
        return this.prisma.$transaction(async (tx) => {
            // Only the first completion posts; later edits by Admin correct the
            // recorded figure without double-deducting the stock.
            if (!wasCompleted) {
                for (const line of tracking.movement.lines) {
                    if (!line.goldTypeId)
                        continue;
                    await this.stockLedger.postOld(tx, {
                        goldTypeId: line.goldTypeId,
                        businessDayId: day.id,
                        goldOutG: toDec(line.goldG),
                        priceOut: toDec(line.cost),
                        partnerLabel: tracking.movement.partner?.nameLo ?? 'FACTORY',
                        typeLabel: `OUT FACTORY — ${tracking.movement.code}`,
                        movementId: tracking.movementId,
                        createdById: user.id,
                    });
                }
                await this.apar.postGold(tx, {
                    scope: 'OLD',
                    type: 'OUT',
                    partnerId: tracking.partnerId,
                    weightG: assessed,
                    cost: toDec(tracking.cost),
                    movementId: tracking.movementId,
                    refType: 'FACTORY_ASSESSED',
                    note: `FACTORY ປະເມີນ ${assessed.toFixed()} g ຈາກ ${tracking.goldOutG.toFixed()} g`,
                    createdById: user.id,
                });
                await tx.stockMovement.update({
                    where: { id: tracking.movementId },
                    data: { status: 'COMPLETED' },
                });
            }
            const updated = await tx.factoryOutTracking.update({
                where: { id },
                data: {
                    factoryAssessedG: D(assessed),
                    status: 'COMPLETED',
                    completedAt: tracking.completedAt ?? new Date(),
                    updatedById: user.id,
                },
            });
            await this.audit.record({
                actorId: user.id,
                action: wasCompleted ? 'UPDATE' : 'COMPLETE',
                entity: 'FactoryOutTracking',
                entityId: id,
                before: { factoryAssessedG: tracking.factoryAssessedG?.toFixed() ?? null },
                after: { factoryAssessedG: assessed.toFixed() },
                summary: wasCompleted
                    ? `ແກ້ໄຂນ້ຳໜັກ FACTORY ປະເມີນ ${tracking.movement.code} = ${assessed.toFixed()} g`
                    : `FACTORY ປະເມີນ ${tracking.movement.code} = ${assessed.toFixed()} g`,
            }, tx);
            await this.notifications.resolveByRef('StockMovement', tracking.movementId, tx, [
                'FACTORY_ASSESSMENT',
            ]);
            return updated;
        });
    }
    /* ---------------------------------------------------------------- *
     * Transfer NEW <-> OLD (§7.1, §7.2)
     * ---------------------------------------------------------------- */
    async transfer(dto, user) {
        const totalGoldG = dto.lines.reduce((sum, line) => sum.plus((0, domain_1.lineGoldWeight)(line.weightG, line.quantity)), (0, domain_1.dec)(0));
        if (totalGoldG.lte(0))
            throw new common_1.BadRequestException('ນ້ຳໜັກລວມຕ້ອງໃຫຍ່ກວ່າ 0');
        const from = dto.direction === 'NEW_TO_OLD' ? 'NEW' : 'OLD';
        if (from === 'OLD') {
            const available = await this.stockLedger.availableOldWeight(dto.goldTypeId);
            const check = (0, domain_1.checkStockOut)(available, totalGoldG);
            if (!check.allowed)
                throw new common_1.BadRequestException(check.messageLo);
        }
        else {
            const position = await this.stockLedger.newPosition();
            const check = (0, domain_1.checkStockOut)(position.weightG, totalGoldG);
            if (!check.allowed)
                throw new common_1.BadRequestException(check.messageLo);
        }
        let perG;
        let totalCost;
        if (from === 'OLD') {
            const balance = await this.prisma.stockOldTypeBalance.findFirst({
                where: { goldTypeId: dto.goldTypeId },
                orderBy: { updatedAt: 'desc' },
            });
            const closingWeight = toDec(balance?.closingWeightG);
            const closingCost = toDec(balance?.closingCost);
            if (closingWeight.gt(0) && closingCost.gt(0)) {
                perG = closingCost.div(closingWeight);
            }
            else {
                const opWeight = toDec(balance?.openingWeightG);
                const opCost = toDec(balance?.openingCost);
                if (opWeight.gt(0) && opCost.gt(0)) {
                    perG = opCost.div(opWeight);
                }
                else {
                    perG = (await this.stockLedger.currentWac()).pricePerG;
                }
            }
            totalCost = totalGoldG.mul(perG);
        }
        else {
            const newPos = await this.stockLedger.newPosition();
            perG = newPos.weightG.gt(0) ? newPos.cost.div(newPos.weightG) : (0, domain_1.dec)(0);
            totalCost = totalGoldG.mul(perG);
        }
        const day = await this.businessDay.current();
        return this.prisma.$transaction(async (tx) => {
            const movement = await tx.stockMovement.create({
                data: {
                    code: await this.nextCode(tx, 'TR'),
                    scope: from,
                    type: 'TRANSFER',
                    totalQuantity: dto.lines.reduce((sum, l) => sum + l.quantity, 0),
                    totalGoldG: D(totalGoldG),
                    totalCost: D(totalCost),
                    pricePerG: D(perG),
                    pricePerBaht: D((0, domain_1.pricePerBaht)(perG)),
                    status: 'COMPLETED',
                    note: dto.note ?? null,
                    createdById: user.id,
                    approvedById: user.id,
                    approvedAt: new Date(),
                    lines: {
                        create: dto.lines.map((line) => ({
                            goldSkuId: line.goldSkuId ?? null,
                            goldTypeId: dto.goldTypeId,
                            weightG: D((0, domain_1.dec)(line.weightG)),
                            quantity: line.quantity,
                            goldG: D((0, domain_1.lineGoldWeight)(line.weightG, line.quantity)),
                            cost: D((0, domain_1.lineGoldWeight)(line.weightG, line.quantity).mul(perG)),
                        })),
                    },
                },
            });
            // A transfer is one movement with two legs: out of one warehouse and
            // into the other, at the same weight and cost, so total holdings are
            // unchanged.
            if (from === 'NEW') {
                await this.stockLedger.postNew(tx, {
                    businessDayId: day.id,
                    goldOutG: totalGoldG,
                    priceOut: totalCost,
                    typeLabel: `Transfer NEW→OLD — ${movement.code}`,
                    movementId: movement.id,
                    createdById: user.id,
                });
                await this.refreshSkuBalances(tx, day.id, dto.lines, 'OUT');
                await this.stockLedger.postOld(tx, {
                    goldTypeId: dto.goldTypeId,
                    businessDayId: day.id,
                    goldInG: totalGoldG,
                    priceIn: totalCost,
                    typeLabel: `Transfer NEW→OLD — ${movement.code}`,
                    movementId: movement.id,
                    createdById: user.id,
                });
            }
            else {
                await this.stockLedger.postOld(tx, {
                    goldTypeId: dto.goldTypeId,
                    businessDayId: day.id,
                    goldOutG: totalGoldG,
                    priceOut: totalCost,
                    typeLabel: `Transfer OLD→NEW — ${movement.code}`,
                    movementId: movement.id,
                    createdById: user.id,
                });
                await this.stockLedger.postNew(tx, {
                    businessDayId: day.id,
                    goldInG: totalGoldG,
                    priceIn: totalCost,
                    typeLabel: `Transfer OLD→NEW — ${movement.code}`,
                    movementId: movement.id,
                    createdById: user.id,
                });
                await this.refreshSkuBalances(tx, day.id, dto.lines, 'IN');
            }
            await this.audit.record({
                actorId: user.id,
                action: 'CREATE',
                entity: 'StockMovement',
                entityId: movement.id,
                summary: `Transfer ${dto.direction} ${movement.code} — ${totalGoldG.toFixed()} g`,
            }, tx);
            return movement;
        });
    }
    /* ---------------------------------------------------------------- *
     * §4.3 — ມອບຄຳລະຫວ່າງມື້
     * ---------------------------------------------------------------- */
    /**
     * ມອບຄຳລະຫວ່າງມື້ — ສອງຮູບແບບ ຕາມທີ່ລູກຄ້າໃຊ້ຢູ່ໜ້າຮ້ານ:
     *
     *  ຄຳດີ / ຄຳຫຍຸບ / ແທ່ງ — ຊັ່ງເປັນຮອບ: ນ້ຳໜັກອອກ ແຍກເປັນ ເນື້ອລ້ວນ + ມີແກ້ວ,
     *  ສ່ວນທີ່ເຫຼືອເປັນ ຂາດດຸ. ຂາດດຸ ຄຳນວນຢູ່ server ບໍ່ແມ່ນຮັບມາຈາກຟອມ, ຈຶ່ງ
     *  ບໍ່ມີທາງທີ່ຕົວເລກໃນບິນຈະບໍ່ກົງກັບສູດ.
     *
     *  ຄຳຕົ້ມ — ມອບເປັນລາຍການ: ເລືອກ Buyback ຄຳຕົ້ມ ທີ່ຍັງບໍ່ໄດ້ມອບ ຫຼາຍລາຍການ
     *  ຕໍ່ຄັ້ງ ແລະ ບໍ່ໄລ່ເປັນຮອບ (ຕາມທີ່ລູກຄ້າແຈ້ງ).
     */
    /**
     * ມອບຄຳລະຫວ່າງມື້ / ຕອນປິດກະ (TOR §4.2).
     *
     * ທັງໜ້າ "ຄຳເກົ່າ" ແລະ form "ປິດກະ" ເອີ້ນຜ່ານ helper ດຽວກັນເພື່ອໃຫ້ຮອບທີ,
     * ການກວດນ້ຳໜັກ/ຕົ້ນທຶນ ແລະ ການແຈ້ງເຕືອນຫາສາງຄືກັນທຸກຈຸດ.
     */
    async createHandover(dto, user, shiftId) {
        if (dto.lines?.length && dto.buybackIds?.length) {
            throw new common_1.BadRequestException('ບໍ່ສາມາດສົ່ງທັງ lines ແລະ buybackIds ພ້ອມກັນໄດ້');
        }
        // ຮອບດຽວມອບ ຄຳດີ + ຄຳຫຍຸບ + ແທ່ງ ພ້ອມກັນໄດ້ (TOR §4.2 ຕາມແບບທີ່ລູກຄ້າໃຫ້).
        if (dto.lines?.length)
            return this.createHandoverRound(dto, user, shiftId);
        if (!dto.goldTypeId)
            throw new common_1.BadRequestException('ຕ້ອງເລືອກປະເພດຄຳ');
        const goldType = await this.prisma.goldType.findFirst({
            where: { id: dto.goldTypeId, deletedAt: null },
        });
        if (!goldType)
            throw new common_1.NotFoundException('ບໍ່ພົບປະເພດຄຳທີ່ເລືອກ');
        /*
         * ຮູບແບບເກົ່າ (ປະເພດດຽວ, ນ້ຳໜັກຢູ່ລະດັບເທິງ) ຖືກແປງເປັນຮອບທີ່ມີແຖວດຽວ —
         * ກົດການກວດ ແລະ ການຄິດຕົ້ນທຶນຈຶ່ງມີຊຸດດຽວ ບໍ່ແມ່ນສອງຊຸດທີ່ຂັດກັນ.
         */
        if (goldType.code !== 'BOILED') {
            return this.createHandoverRound({
                ...dto,
                lines: [
                    {
                        goldTypeId: goldType.id,
                        outWeightG: dto.grossWeightG ?? dto.weightG ?? '0',
                        pureWeightG: dto.pureWeightG,
                        glassWeightG: dto.glassWeightG,
                    },
                ],
            }, user, shiftId);
        }
        const day = await this.businessDay.current();
        return this.prisma.$transaction((tx) => this.createBoiledHandoverInTx(tx, dto.buybackIds ?? [], dto.note ?? null, user, shiftId, day.id, goldType));
    }
    /** ສ້າງໃບມອບຄຳຕົ້ມພາຍໃນ transaction ທີ່ເປີດຢູ່ (ໃຊ້ຮ່ວມກັບປິດກະ). */
    async createBoiledHandoverInTx(tx, buybackIds, note, user, shiftId, businessDayId, knownGoldType) {
        const goldType = knownGoldType ??
            (await tx.goldType.findFirst({
                where: { code: 'BOILED', deletedAt: null },
                select: { id: true, nameLo: true },
            }));
        if (!goldType)
            throw new common_1.NotFoundException('ບໍ່ພົບປະເພດຄຳຕົ້ມ');
        const ids = [...new Set(buybackIds)];
        const { items, weightG, warehouseCost } = await this.buildBoiledHandoverItems(tx, goldType.id, ids);
        const handover = await tx.goldHandover.create({
            data: {
                code: await this.nextCode(tx, 'HO'),
                shiftId,
                businessDayId,
                goldTypeId: goldType.id,
                roundNo: null,
                weightG: D(weightG),
                warehouseCost: D(warehouseCost),
                note: note?.trim() || null,
                status: 'PENDING',
                createdById: user.id,
                items: { create: items },
            },
            include: { items: true, goldType: true },
        });
        await this.notifications.notify({
            kind: 'GOLD_HANDOVER',
            recipientRole: 'WAREHOUSE',
            title: 'ມີການມອບຄຳລະຫວ່າງມື້',
            body: `${handover.code} — ${goldType.nameLo} ${items.length} ລາຍການ — ${weightG.toFixed()} g`,
            refType: 'GoldHandover',
            refId: handover.id,
        }, tx);
        return handover;
    }
    /**
     * ຕົ້ນທຶນຄຳເກົ່າຈາກ Buyback (LAK): ອີງຈາກ "ລວມເງິນທີ່ຕ້ອງຈ່າຍ (LAK)" (`payableAmount`)
     * ເພາະເປັນຍອດເງິນທີ່ຮ້ານຕ້ອງຈ່າຍໃຫ້ລູກຄ້າຈິງ (ຫຼີກເວັ້ນຄວາມຄາດເຄື່ອນຈາກອັດຕາແລກປ່ຽນຕ່າງປະເທດ,
     * ການປັດເສດ 500 ກີບ ຫຼື ການຊຳລະເປັນງວດ).
     */
    buybackPayableCost(buyback) {
        const payable = toDec(buyback.payableAmount);
        return payable.gt(0) ? payable : (0, domain_1.dec)(0);
    }
    buybackLineCostShare(input) {
        const targetTotal = input.billPayable.gt(0) ? input.billPayable : input.totalLinePayable;
        if (targetTotal.lte(0))
            return (0, domain_1.dec)(0);
        if (input.totalLinePayable.gt(0)) {
            if (targetTotal.eq(input.totalLinePayable))
                return input.linePayable;
            return targetTotal.mul(input.linePayable).div(input.totalLinePayable);
        }
        if (input.totalWeight.gt(0)) {
            return targetTotal.mul(input.lineWeight).div(input.totalWeight);
        }
        return (0, domain_1.dec)(0);
    }
    /**
     * ຕົ້ນທຶນຄຳເກົ່າຈາກ Exchange (LAK):
     * - ຄຳດີ / ຄຳຫຍຸບ = (ນ້ຳໜັກຄຳເກົ່າ × ຈຳນວນ) ÷ 15 × ລາຄາຊື້ຄືນຮູບປະພັນ 1 ບາດ (ຈາກ snapshot ຂອງບິນ)
     * - ຄຳແທ່ງ        = (ນ້ຳໜັກຄຳເກົ່າ × ຈຳນວນ) ÷ 15 × ລາຄາຊື້ຄືນຄຳແທ່ງ 1 ບາດ (ຈາກ snapshot ຂອງບິນ)
     */
    exchangeOldLineCost(input) {
        if (input.weightG.lte(0))
            return (0, domain_1.dec)(0);
        const jwLine = input.snapshotLines?.find((l) => l.tierCode === domain_1.TierCode.JW_BAHT_1);
        const barLine = input.snapshotLines?.find((l) => l.tierCode === domain_1.TierCode.BAR_BAHT_1);
        const jewelry1Baht = jwLine
            ? toDec(jwLine.buybackPrice)
            : input.fallbackRates.buyback1BahtForGoldType('GOOD');
        const bar1Baht = barLine
            ? toDec(barLine.buybackPrice)
            : jwLine
                ? jewelry1Baht
                : input.fallbackRates.buyback1BahtForGoldType('BAR');
        const price1Baht = input.goldTypeCode === 'BAR' ? bar1Baht : jewelry1Baht;
        return input.weightG.div(domain_1.GRAMS_PER_BAHT).mul(price1Baht);
    }
    /**
     * ດຶງລາຄາຊື້ຄືນ 1 ບາດ ຈາກ /admin/products (PriceSnapshot ລ່າສຸດ) ແລະ ຄຳນວນຕົ້ນທຶນ:
     *   ຕົ້ນທຶນ = (ນ້ຳໜັກ ÷ 15) × ລາຄາຊື້ຄືນ 1 ບາດ
     * ຄືນ 0 ຖ້າຍັງບໍ່ໄດ້ຕັ້ງລາຄາ ເພື່ອບໍ່ໃຫ້ໜ້າສະຫຼຸບ crash ເທິງຖານຂໍ້ມູນໃໝ່.
     */
    async loadProductBuybackRates(client = this.prisma) {
        const snapshot = await client.priceSnapshot.findFirst({
            orderBy: { effectiveAt: 'desc' },
            include: { lines: true },
        });
        const jewelryLine = snapshot?.lines.find((l) => l.tierCode === domain_1.TierCode.JW_BAHT_1);
        const barLine = snapshot?.lines.find((l) => l.tierCode === domain_1.TierCode.BAR_BAHT_1);
        const jewelry1Baht = jewelryLine ? toDec(jewelryLine.buybackPrice) : (0, domain_1.dec)(0);
        const bar1Baht = barLine ? toDec(barLine.buybackPrice) : jewelry1Baht;
        const jewelryPerG = jewelry1Baht.div(domain_1.GRAMS_PER_BAHT);
        const barPerG = bar1Baht.div(domain_1.GRAMS_PER_BAHT);
        const buyback1BahtForGoldType = (goldTypeCode) => goldTypeCode === 'BAR' ? bar1Baht : jewelry1Baht;
        return {
            jewelry1Baht,
            bar1Baht,
            jewelryPerG,
            barPerG,
            buyback1BahtForGoldType,
            perGramForGoldType: (goldTypeCode) => goldTypeCode === 'BAR' ? barPerG : jewelryPerG,
            perGramForSkuItem: (goldItemCode) => goldItemCode === 'GOLD_BAR' ? barPerG : jewelryPerG,
            costByBahtPrice: (weightG, goldTypeCode) => weightG.div(domain_1.GRAMS_PER_BAHT).mul(buyback1BahtForGoldType(goldTypeCode)),
        };
    }
    /**
     * ແຍກສ່ວນນ້ຳໜັກ ແລະ ຕົ້ນທຶນຂອງປະເພດຄຳທີ່ຕ້ອງການ (ເຊັ່ນ ຄຳຕົ້ມ) ອອກຈາກບິນ Buyback
     * ທີ່ອາດມີຫຼາຍປະເພດຄຳໃນບິນດຽວ — ກົງກັບ loadTodayReceivedByType.
     */
    boiledShareOfBuyback(buyback, targetGoldTypeId, boiledTypeIds) {
        const billPayable = this.buybackPayableCost(buyback);
        if (buyback.lines.length === 0) {
            return {
                weightG: toDec(buyback.weightG),
                quantity: buyback.quantity,
                goldPercent: buyback.goldPercent,
                payableAmount: billPayable,
            };
        }
        const totalPayable = buyback.lines.reduce((sum, l) => sum.plus(toDec(l.payableAmount)), (0, domain_1.dec)(0));
        const totalWeight = buyback.lines.reduce((sum, l) => sum.plus(toDec(l.weightG).mul(l.quantity)), (0, domain_1.dec)(0));
        const matchingLines = buyback.lines.filter((l) => targetGoldTypeId
            ? l.goldTypeId === targetGoldTypeId
            : boiledTypeIds
                ? boiledTypeIds.has(l.goldTypeId)
                : true);
        const weightG = matchingLines.reduce((sum, l) => sum.plus(toDec(l.weightG).mul(l.quantity)), (0, domain_1.dec)(0));
        const quantity = matchingLines.reduce((sum, l) => sum + l.quantity, 0);
        const matchingPayable = matchingLines.reduce((sum, l) => sum.plus(toDec(l.payableAmount)), (0, domain_1.dec)(0));
        const payableAmount = this.buybackLineCostShare({
            billPayable,
            totalLinePayable: totalPayable,
            totalWeight,
            linePayable: matchingPayable,
            lineWeight: weightG,
        });
        const goldPercent = matchingLines.find((l) => l.goldPercent !== null)?.goldPercent ?? buyback.goldPercent;
        return { weightG, quantity, goldPercent, payableAmount };
    }
    /**
     * ກວດ ແລະ ກຽມລາຍການ Buyback ຄຳຕົ້ມ ສຳລັບການສ້າງ ຫຼື ແກ້ໄຂໃບມອບຄຳ.
     */
    async buildBoiledHandoverItems(client, goldTypeId, rawIds, currentHandoverId) {
        const ids = [...new Set(rawIds)];
        if (ids.length === 0) {
            throw new common_1.BadRequestException('ຄຳຕົ້ມ ຕ້ອງເລືອກລາຍການຄຳເກົ່າທີ່ຮັບຊື້ຄືນ');
        }
        const rows = await client.buyback.findMany({
            where: {
                id: { in: ids },
                deletedAt: null,
                status: 'COMPLETED',
                AND: [
                    { OR: [{ goldTypeId }, { lines: { some: { goldTypeId } } }] },
                    currentHandoverId
                        ? { OR: [{ handoverItem: null }, { handoverItem: { handoverId: currentHandoverId } }] }
                        : { handoverItem: null },
                ],
            },
            select: {
                id: true,
                goldTypeId: true,
                weightG: true,
                quantity: true,
                goldPercent: true,
                payableAmount: true,
                lines: {
                    select: {
                        goldTypeId: true,
                        weightG: true,
                        quantity: true,
                        goldPercent: true,
                        payableAmount: true,
                    },
                },
            },
        });
        if (rows.length !== ids.length) {
            throw new common_1.BadRequestException('ມີລາຍການທີ່ມອບແລ້ວ ຫຼື ບໍ່ຢູ່ໃນເງື່ອນໄຂ — ກະລຸນາໂຫຼດລາຍການຄືນ');
        }
        const items = rows.map((r) => {
            const share = this.boiledShareOfBuyback(r, goldTypeId);
            return {
                buybackId: r.id,
                weightG: D(share.weightG),
                quantity: share.quantity,
                goldPercent: share.goldPercent,
                payableAmount: D(share.payableAmount),
            };
        });
        const weightG = items.reduce((sum, i) => sum.plus(toDec(i.weightG)), (0, domain_1.dec)(0));
        const warehouseCost = items.reduce((sum, i) => sum.plus(toDec(i.payableAmount)), (0, domain_1.dec)(0));
        return { items, weightG, warehouseCost };
    }
    /** ກວດສອບ ແລະ ຄຳນວນຕົວເລກຂອງແຖວມອບຄຳແບບຮອບ (ຄຳດີ / ຄຳຫຍຸບ / ແທ່ງ). */
    parseHandoverRoundLine(goldType, input, costFor) {
        if (goldType.code === 'BOILED') {
            throw new common_1.BadRequestException('ຄຳຕົ້ມ ມອບເປັນລາຍການ ບໍ່ແມ່ນເປັນຮອບ');
        }
        const out = (0, domain_1.dec)(input.outWeightG);
        if (!out.isFinite() || out.lte(0)) {
            throw new common_1.BadRequestException(`${goldType.nameLo}: ນ້ຳໜັກລວມອອກຕ້ອງໃຫຍ່ກວ່າ 0`);
        }
        // ຄຳແທ່ງ (BAR) ບໍ່ແຍກ ເນື້ອລ້ວນ / ມີແກ້ວ; ປະເພດອື່ນ (ຄຳດີ / ຄຳຫຍຸບ) ຕ້ອງປ້ອນຄົບ.
        const split = goldType.code !== 'BAR';
        if (!split) {
            return {
                goldType,
                out,
                stockIn: out,
                pure: null,
                glass: null,
                shortfall: null,
                cost: costFor(goldType, out),
            };
        }
        if (input.pureWeightG === undefined || input.glassWeightG === undefined) {
            throw new common_1.BadRequestException(`${goldType.nameLo}: ຕ້ອງປ້ອນ ເນື້ອລ້ວນ ແລະ ມີແກ້ວ`);
        }
        const pure = (0, domain_1.dec)(input.pureWeightG);
        const glass = (0, domain_1.dec)(input.glassWeightG);
        if (!pure.isFinite() || pure.isNegative() || !glass.isFinite() || glass.isNegative()) {
            throw new common_1.BadRequestException(`${goldType.nameLo}: ເນື້ອລ້ວນ ແລະ ມີແກ້ວ ຕ້ອງບໍ່ຕິດລົບ`);
        }
        // ນ້ຳໜັກຕົວຈິງທີ່ເຂົ້າ Stock (OLD) ແມ່ນ ເນື້ອລ້ວນ + ມີແກ້ວ (ຫຼາຍກວ່າ ນ້ຳໜັກລວມອອກ ໄດ້ ແຕ່ນ້ອຍກວ່າບໍ່ໄດ້).
        const stockIn = pure.plus(glass);
        if (stockIn.lt(out)) {
            throw new common_1.BadRequestException(`${goldType.nameLo}: ເນື້ອລ້ວນ + ມີແກ້ວ (${stockIn.toFixed()} g) ນ້ອຍກວ່ານ້ຳໜັກລວມອອກ (${out.toFixed()} g)`);
        }
        return {
            goldType,
            out,
            stockIn,
            pure,
            glass,
            shortfall: out.minus(stockIn),
            cost: costFor(goldType, out),
        };
    }
    localDateKey(at) {
        const pad = (n) => String(n).padStart(2, '0');
        return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
    }
    /**
     * ຍອດຄຳເກົ່າ ແລະ ຕົ້ນທຶນທີ່ຮັບເຂົ້າໃນຊ່ວງເວລາ ແຍກຕາມວັນທີທ້ອງຖິ່ນ ແລະ ປະເພດຄຳ:
     * - ນ້ຳໜັກ Buyback + ນ້ຳໜັກຄຳເກົ່າເຕັມຈຳນວນຈາກການປ່ຽນ (`oldLines`).
     * - ຕົ້ນທຶນ Buyback = ລວມເງິນທີ່ຕ້ອງຈ່າຍ (LAK); ຕົ້ນທຶນ Exchange = ນ້ຳໜັກຄຳເກົ່າ ÷ 15 × ລາຄາຊື້ຄືນ 1 ບາດ (ຮູບປະພັນ ຫຼື ຄຳແທ່ງ).
     * - ຂ້າມບິນເກົ່າທີ່ເຄີຍລົງ `StockOldLedger` ໂດຍກົງກ່ອນມີລະບົບ Handover.
     */
    async loadReceivedByDateAndType(start, end, preloadedRates, client = this.prisma) {
        const [buybacks, exchanges, transfers, productRates] = await Promise.all([
            client.buyback.findMany({
                where: {
                    deletedAt: null,
                    status: 'COMPLETED',
                    OR: [
                        { confirmedAt: { gte: start, lt: end } },
                        { confirmedAt: null, approvedAt: { gte: start, lt: end } },
                        { confirmedAt: null, approvedAt: null, createdAt: { gte: start, lt: end } },
                    ],
                },
                select: {
                    code: true,
                    confirmedAt: true,
                    approvedAt: true,
                    createdAt: true,
                    goldTypeId: true,
                    weightG: true,
                    quantity: true,
                    payableAmount: true,
                    lines: {
                        select: { goldTypeId: true, weightG: true, quantity: true, payableAmount: true },
                    },
                },
            }),
            client.goldExchange.findMany({
                where: {
                    deletedAt: null,
                    status: { in: ['APPROVED', 'COMPLETED'] },
                    OR: [
                        { approvedAt: { gte: start, lt: end } },
                        { approvedAt: null, createdAt: { gte: start, lt: end } },
                    ],
                },
                select: {
                    code: true,
                    approvedAt: true,
                    createdAt: true,
                    snapshot: {
                        select: {
                            lines: {
                                where: { tierCode: { in: [domain_1.TierCode.JW_BAHT_1, domain_1.TierCode.BAR_BAHT_1] } },
                                select: { tierCode: true, buybackPrice: true },
                            },
                        },
                    },
                    oldLines: {
                        select: {
                            goldTypeId: true,
                            weightG: true,
                            quantity: true,
                            goldType: { select: { code: true } },
                        },
                    },
                    newLines: {
                        select: {
                            weightG: true,
                            quantity: true,
                        },
                    },
                },
            }),
            client.oldGoldTransfer.findMany({
                where: {
                    deletedAt: null,
                    createdAt: { gte: start, lt: end },
                },
                select: {
                    createdAt: true,
                    fromGoldTypeId: true,
                    toGoldTypeId: true,
                    weightG: true,
                    cost: true,
                },
            }),
            preloadedRates ? Promise.resolve(preloadedRates) : this.loadProductBuybackRates(client),
        ]);
        const legacyLabels = [
            ...buybacks.map((b) => `Buyback ${b.code}`),
            ...exchanges.map((e) => `Exchange ${e.code}`),
        ];
        const legacyPosted = legacyLabels.length
            ? await client.stockOldLedger.findMany({
                where: {
                    deletedAt: null,
                    typeLabel: { in: legacyLabels },
                },
                select: { typeLabel: true },
            })
            : [];
        const legacySet = new Set(legacyPosted.map((r) => r.typeLabel));
        const byDateAndType = new Map();
        const ensure = (dateKey, goldTypeId) => {
            let dayMap = byDateAndType.get(dateKey);
            if (!dayMap) {
                dayMap = new Map();
                byDateAndType.set(dateKey, dayMap);
            }
            let entry = dayMap.get(goldTypeId);
            if (!entry) {
                entry = { receivedG: (0, domain_1.dec)(0), receivedPaid: (0, domain_1.dec)(0), newWeightG: (0, domain_1.dec)(0), quantity: 0 };
                dayMap.set(goldTypeId, entry);
            }
            return entry;
        };
        for (const buyback of buybacks) {
            if (legacySet.has(`Buyback ${buyback.code}`))
                continue;
            const dateKey = this.localDateKey(buyback.confirmedAt ?? buyback.approvedAt ?? buyback.createdAt);
            const billPayable = this.buybackPayableCost(buyback);
            const lines = buyback.lines.length > 0
                ? buyback.lines.map((l) => ({
                    goldTypeId: l.goldTypeId,
                    weightG: toDec(l.weightG).mul(l.quantity),
                    quantity: l.quantity,
                    payableAmount: toDec(l.payableAmount),
                }))
                : [
                    {
                        goldTypeId: buyback.goldTypeId,
                        weightG: toDec(buyback.weightG),
                        quantity: buyback.quantity,
                        payableAmount: toDec(buyback.payableAmount),
                    },
                ];
            const totalPayable = lines.reduce((sum, l) => sum.plus(l.payableAmount), (0, domain_1.dec)(0));
            const totalWeight = lines.reduce((sum, l) => sum.plus(l.weightG), (0, domain_1.dec)(0));
            for (const line of lines) {
                const entry = ensure(dateKey, line.goldTypeId);
                entry.receivedG = entry.receivedG.plus(line.weightG);
                entry.quantity += line.quantity;
                const costShare = this.buybackLineCostShare({
                    billPayable,
                    totalLinePayable: totalPayable,
                    totalWeight,
                    linePayable: line.payableAmount,
                    lineWeight: line.weightG,
                });
                entry.receivedPaid = entry.receivedPaid.plus(costShare);
            }
        }
        for (const exchange of exchanges) {
            if (legacySet.has(`Exchange ${exchange.code}`))
                continue;
            const dateKey = this.localDateKey(exchange.approvedAt ?? exchange.createdAt);
            const oldTotal = exchange.oldLines.reduce((sum, l) => sum.plus(toDec(l.weightG).mul(l.quantity)), (0, domain_1.dec)(0));
            if (oldTotal.lte(0))
                continue;
            const newTotal = exchange.newLines.reduce((sum, l) => sum.plus(toDec(l.weightG).mul(l.quantity)), (0, domain_1.dec)(0));
            for (const line of exchange.oldLines) {
                const w = toDec(line.weightG).mul(line.quantity);
                const ratio = w.div(oldTotal);
                const entry = ensure(dateKey, line.goldTypeId);
                entry.receivedG = entry.receivedG.plus(w);
                entry.quantity += line.quantity;
                entry.newWeightG = entry.newWeightG.plus(ratio.mul(newTotal));
                entry.receivedPaid = entry.receivedPaid.plus(this.exchangeOldLineCost({
                    weightG: w,
                    goldTypeCode: line.goldType.code,
                    snapshotLines: exchange.snapshot?.lines,
                    fallbackRates: productRates,
                }));
            }
        }
        for (const transfer of transfers) {
            const dateKey = this.localDateKey(transfer.createdAt);
            const w = toDec(transfer.weightG);
            const cost = toDec(transfer.cost);
            const fromEntry = ensure(dateKey, transfer.fromGoldTypeId);
            fromEntry.receivedG = fromEntry.receivedG.minus(w);
            fromEntry.receivedPaid = fromEntry.receivedPaid.minus(cost);
            const toEntry = ensure(dateKey, transfer.toGoldTypeId);
            toEntry.receivedG = toEntry.receivedG.plus(w);
            toEntry.receivedPaid = toEntry.receivedPaid.plus(cost);
        }
        return byDateAndType;
    }
    /**
     * ສະຫຼຸບຍອດຄຳເກົ່າ (ຍົກມາ + ຮັບມື້ນີ້ − ມອບເຂົ້າສາງ) ແຍກຕາມປະເພດຄຳ.
     * ໃຊ້ຮ່ວມກັນລະຫວ່າງ `oldGoldSummary` ແລະ `buildRoundCostResolver` ເພື່ອໃຫ້
     * ຕົ້ນທຶນຮັບມາ, ຕົ້ນທຶນມອບເຂົ້າສາງ ແລະ ຕົ້ນທຶນຄົງເຫຼືອຕົງກັນ 100%.
     */
    async computeOldGoldPoolState(client = this.prisma, excludeHandoverId) {
        // ທຽບກັບຖັນ timestamp ຈຶ່ງໃຊ້ທ່ຽງຄືນ "ທ້ອງຖິ່ນ" — ທ່ຽງຄືນ UTC ຈະຕັດເອົາ
        // ການຮັບຊື້ຊ່ວງ 00:00–07:00 ຂອງມື້ນີ້ໄປນັບເປັນມື້ວານ.
        const businessDate = business_day_service_1.BusinessDayService.localMidnight();
        const tomorrow = new Date(businessDate);
        tomorrow.setDate(tomorrow.getDate() + 1);
        const todayKey = this.localDateKey(businessDate);
        const windowStart = new Date(businessDate);
        windowStart.setDate(windowStart.getDate() - 60);
        const productRates = await this.loadProductBuybackRates(client);
        const [goldTypes, receivedByDateAndType, handovers] = await Promise.all([
            client.goldType.findMany({
                where: { isStockType: true, deletedAt: null },
                orderBy: { sortOrder: 'asc' },
            }),
            this.loadReceivedByDateAndType(windowStart, tomorrow, productRates, client),
            // ມອບແລ້ວ = ສິ່ງທີ່ອອກຈາກມືຜູ້ປະເມີນເຂົ້າສາງ. ນັບແຖວທີ່ຍັງບໍ່ຖືກ
            // ປະຕິເສດ: ລໍຖ້າສາງຮັບ ກໍຖືວ່າ ຄຳບໍ່ຢູ່ກັບຜູ້ປະເມີນອີກແລ້ວ.
            client.goldHandover.findMany({
                where: {
                    deletedAt: null,
                    status: { in: ['PENDING', 'APPROVED', 'COMPLETED'] },
                    createdAt: { gte: windowStart, lt: tomorrow },
                    ...(excludeHandoverId ? { id: { not: excludeHandoverId } } : {}),
                },
                select: {
                    createdAt: true,
                    goldTypeId: true,
                    weightG: true,
                    grossWeightG: true,
                    warehouseCost: true,
                    items: { select: { payableAmount: true } },
                },
            }),
        ]);
        const goldTypeById = new Map(goldTypes.map((gt) => [gt.id, gt]));
        const handedByDateAndType = new Map();
        for (const h of handovers) {
            const dateKey = this.localDateKey(h.createdAt);
            const gt = goldTypeById.get(h.goldTypeId);
            const bahtPrice = gt ? productRates.buyback1BahtForGoldType(gt.code) : (0, domain_1.dec)(0);
            const handedOutG = toDec(h.grossWeightG ?? h.weightG);
            const hCost = h.warehouseCost !== null
                ? toDec(h.warehouseCost)
                : gt && gt.code !== 'BOILED' && bahtPrice.gt(0)
                    ? productRates.costByBahtPrice(handedOutG, gt.code)
                    : h.items.reduce((s, i) => s.plus(toDec(i.payableAmount)), (0, domain_1.dec)(0));
            let dayMap = handedByDateAndType.get(dateKey);
            if (!dayMap) {
                dayMap = new Map();
                handedByDateAndType.set(dateKey, dayMap);
            }
            const prev = dayMap.get(h.goldTypeId) ?? { weightG: (0, domain_1.dec)(0), paid: (0, domain_1.dec)(0) };
            dayMap.set(h.goldTypeId, {
                weightG: prev.weightG.plus(handedOutG),
                paid: prev.paid.plus(hCost),
            });
        }
        const priorDateKeys = Array.from(new Set([
            ...receivedByDateAndType.keys(),
            ...handedByDateAndType.keys(),
        ]))
            .filter((k) => k < todayKey)
            .sort();
        const rows = goldTypes.map((goldType) => {
            const bahtPrice = productRates.buyback1BahtForGoldType(goldType.code);
            // ຍົກຍອດຄົງເຫຼືອຈາກມື້ກ່ອນໜ້າ (ທີ່ຍັງບໍ່ໄດ້ມອບເຂົ້າສາງ) ມາວັນນີ້
            let carryG = (0, domain_1.dec)(0);
            let carryPaid = (0, domain_1.dec)(0);
            for (const dateKey of priorDateKeys) {
                const entry = receivedByDateAndType.get(dateKey)?.get(goldType.id);
                const dayRecG = entry?.receivedG ?? (0, domain_1.dec)(0);
                const dayRecPaid = entry?.receivedPaid ?? (0, domain_1.dec)(0);
                const dayHand = handedByDateAndType.get(dateKey)?.get(goldType.id);
                const dayHandG = dayHand?.weightG ?? (0, domain_1.dec)(0);
                const dayHandPaid = dayHand?.paid ?? (0, domain_1.dec)(0);
                carryG = carryG.plus(dayRecG).minus(dayHandG);
                if (carryG.isNegative())
                    carryG = (0, domain_1.dec)(0);
                carryPaid = carryPaid.plus(dayRecPaid).minus(dayHandPaid);
                if (carryPaid.isNegative())
                    carryPaid = (0, domain_1.dec)(0);
            }
            const todayEntry = receivedByDateAndType.get(todayKey)?.get(goldType.id);
            const todayReceivedG = todayEntry?.receivedG ?? (0, domain_1.dec)(0);
            const todayReceivedPaid = todayEntry?.receivedPaid ?? (0, domain_1.dec)(0);
            const quantity = todayEntry?.quantity ?? 0;
            const newWeightG = todayEntry?.newWeightG ?? (0, domain_1.dec)(0);
            const rawReceivedG = carryG.plus(todayReceivedG);
            const receivedG = rawReceivedG.isNegative() ? (0, domain_1.dec)(0) : rawReceivedG;
            // ຕົ້ນທຶນຮັບມາ (①) = ລວມເງິນທີ່ຕ້ອງຈ່າຍ (Buyback) / ຕົ້ນທຶນ Exchange (+ ຍອດຍົກມາ / ໂອນປະເພດ)
            const rawReceivedPaid = carryPaid.plus(todayReceivedPaid);
            const receivedPaid = rawReceivedPaid.isNegative() ? (0, domain_1.dec)(0) : rawReceivedPaid;
            const todayHand = handedByDateAndType.get(todayKey)?.get(goldType.id);
            const handedG = todayHand?.weightG ?? (0, domain_1.dec)(0);
            const handedPaid = todayHand?.paid ?? (0, domain_1.dec)(0);
            const remainingG = receivedG.minus(handedG);
            const shownRemainingG = remainingG.isNegative() ? (0, domain_1.dec)(0) : remainingG;
            const remainingPaid = receivedPaid.minus(handedPaid);
            const shownRemainingPaid = remainingPaid.isNegative() ? (0, domain_1.dec)(0) : remainingPaid;
            return {
                goldType,
                bahtPrice,
                carryG,
                carryPaid,
                receivedG,
                receivedPaid,
                handedG,
                handedPaid,
                shownRemainingG,
                shownRemainingPaid,
                quantity,
                newWeightG,
            };
        });
        return { rows, productRates };
    }
    /**
     * ຄຳນວນຕົ້ນທຶນເຂົ້າສາງ ຈາກຍອດຄົງເຫຼືອຫຼັງມອບ (ຕົ້ນທຶນຄົງເຫຼືອ ÷ ນ້ຳໜັກຄົງເຫຼືອ)
     * ເພື່ອໃຫ້ເມື່ອມອບຄົບຍອດຄົງເຫຼືອ ຕົ້ນທຶນຄົງເຫຼືອຈະເປັນ 0 ພໍດີ ແລະ ຕົງກັບຕົ້ນທຶນຈິງທີ່ຮັບມາ.
     */
    async buildRoundCostResolver(excludeHandoverId, client = this.prisma) {
        const { rows, productRates } = await this.computeOldGoldPoolState(client, excludeHandoverId);
        const byTypeId = new Map(rows.map((r) => [r.goldType.id, r]));
        return (goldType, outWeightG) => {
            const row = byTypeId.get(goldType.id);
            if (row) {
                if (row.shownRemainingG.gt(0)) {
                    if (outWeightG.gte(row.shownRemainingG))
                        return row.shownRemainingPaid;
                    return outWeightG.mul(row.shownRemainingPaid.div(row.shownRemainingG));
                }
                if (row.receivedG.gt(0) && row.receivedPaid.gt(0)) {
                    return outWeightG.mul(row.receivedPaid.div(row.receivedG));
                }
            }
            const bahtPrice = productRates.buyback1BahtForGoldType(goldType.code);
            return bahtPrice.gt(0) ? productRates.costByBahtPrice(outWeightG, goldType.code) : null;
        };
    }
    /**
     * ມອບຄຳເປັນ "ຮອບ" — ຮອບດຽວມີໄດ້ຫຼາຍປະເພດຄຳ.
     *
     * ເກັບເປັນແຖວລະປະເພດຄຳ ແຕ່ແບ່ງ ຮອບທີ ອັນດຽວກັນ: ສາງຮັບ/ປະຕິເສດເປັນລາຍ
     * ປະເພດໄດ້ ແລະ ການລົງສາງກໍຍັງແຍກຕາມປະເພດຄຳຄືເກົ່າ, ແຕ່ໃບພິມ ແລະ ຕາຕະລາງ
     * ຍັງອ່ານເປັນຮອບດຽວ ຕາມແບບທີ່ລູກຄ້າໃຫ້ມາ.
     */
    async createHandoverRound(dto, user, shiftId) {
        const day = await this.businessDay.current();
        return this.prisma.$transaction((tx) => this.createHandoverRoundInTx(tx, { lines: dto.lines ?? [], note: dto.note ?? null }, user, shiftId, day.id));
    }
    /**
     * ມອບຄຳເປັນ "ຮອບ" ພາຍໃນ transaction (ໃຊ້ຮ່ວມກັນລະຫວ່າງໜ້າ "ຄຳເກົ່າ" ແລະ "ປິດກະ").
     */
    async createHandoverRoundInTx(tx, input, user, shiftId, businessDayId) {
        const lines = input.lines;
        const ids = lines.map((l) => l.goldTypeId);
        if (ids.length === 0) {
            throw new common_1.BadRequestException('ຕ້ອງເລືອກປະເພດຄຳຢ່າງໜ້ອຍ 1 ປະເພດ');
        }
        if (new Set(ids).size !== ids.length) {
            throw new common_1.BadRequestException('ປະເພດຄຳຊ້ຳກັນໃນຮອບດຽວບໍ່ໄດ້');
        }
        const goldTypes = await tx.goldType.findMany({
            where: { id: { in: ids }, deletedAt: null },
        });
        if (goldTypes.length !== new Set(ids).size) {
            throw new common_1.NotFoundException('ບໍ່ພົບປະເພດຄຳທີ່ເລືອກ');
        }
        const byId = new Map(goldTypes.map((t) => [t.id, t]));
        const costFor = await this.buildRoundCostResolver(undefined, tx);
        const prepared = lines.map((line) => {
            const goldType = byId.get(line.goldTypeId);
            return this.parseHandoverRoundLine(goldType, line, costFor);
        });
        const last = await tx.goldHandover.aggregate({
            where: { businessDayId, roundNo: { not: null } },
            _max: { roundNo: true },
        });
        const roundNo = (last._max.roundNo ?? 0) + 1;
        const rows = [];
        for (const line of prepared) {
            rows.push(await tx.goldHandover.create({
                data: {
                    code: await this.nextCode(tx, 'HO'),
                    shiftId,
                    businessDayId,
                    goldTypeId: line.goldType.id,
                    roundNo,
                    weightG: D(line.stockIn),
                    grossWeightG: D(line.out),
                    pureWeightG: line.pure ? D(line.pure) : null,
                    glassWeightG: line.glass ? D(line.glass) : null,
                    shortfallG: line.shortfall ? D(line.shortfall) : null,
                    warehouseCost: line.cost ? D(line.cost) : null,
                    note: input.note?.trim() || null,
                    status: 'PENDING',
                    createdById: user.id,
                },
                include: { items: true, goldType: true },
            }));
        }
        const totalG = prepared.reduce((sum, l) => sum.plus(l.stockIn), (0, domain_1.dec)(0));
        await this.notifications.notify({
            kind: 'GOLD_HANDOVER',
            recipientRole: 'WAREHOUSE',
            title: 'ມີການມອບຄຳລະຫວ່າງມື້',
            body: `ຮອບທີ ${rows[0].roundNo} — ${prepared.map((l) => l.goldType.nameLo).join(', ')} — ${totalG.toFixed()} g`,
            refType: 'GoldHandover',
            refId: rows[0].id,
        }, tx);
        return { roundNo: rows[0].roundNo, rows };
    }
    /**
     * Warehouse approves Payment's handover; Buyback and Exchange old gold enter
     * Stock (OLD) here (skipping any legacy rows that were already posted
     * directly to StockOldLedger before handover-based posting).
     */
    async reviewHandover(id, dto, user) {
        const handover = await this.prisma.goldHandover.findFirst({
            where: { id, deletedAt: null },
            include: {
                goldType: true,
                items: {
                    include: {
                        buyback: { select: { code: true } },
                    },
                },
            },
        });
        if (!handover)
            throw new common_1.NotFoundException('ບໍ່ພົບລາຍການມອບຄຳ');
        const next = dto.decision === 'APPROVED' ? 'APPROVED' : 'REJECTED';
        this.approval.assertTransition(handover.status, next);
        const day = await this.businessDay.current();
        return this.prisma.$transaction(async (tx) => {
            /*
             * ປະຕິເສດແລ້ວ ລາຍການຄຳຕົ້ມຕ້ອງກັບໄປຢູ່ "ລໍຖ້າມອບ" ເພື່ອມອບໃໝ່ໄດ້.
             *
             * "ຍັງບໍ່ໄດ້ມອບ" ອ່ານຈາກການບໍ່ມີ GoldHandoverItem ແລະ `buybackId` ເປັນ
             * unique — ຖ້າປະແຖວນັ້ນໄວ້ ຄຳຈະຄ້າງ: ມອບຄືນບໍ່ໄດ້ຕະຫຼອດໄປ. ຫົວບິນການ
             * ມອບຍັງຢູ່ຄົບ (ລະຫັດ, ສະຖານະ, ເຫດຜົນ, ນ້ຳໜັກ) ສຳລັບການກວດສອບ.
             */
            if (dto.decision === 'REJECTED') {
                await tx.goldHandoverItem.deleteMany({ where: { handoverId: id } });
            }
            const claim = await tx.goldHandover.updateMany({
                where: { id, status: handover.status, deletedAt: null },
                data: {
                    status: next,
                    approvedById: user.id,
                    approvedAt: new Date(),
                    rejectReason: dto.decision === 'REJECTED' ? (dto.reason ?? null) : null,
                },
            });
            if (claim.count !== 1) {
                throw new common_1.BadRequestException('ສະຖານະລາຍການມີການປ່ຽນແປງແລ້ວ — ກະລຸນາໂຫຼດຄືນ');
            }
            if (dto.decision === 'APPROVED') {
                await this.postHandoverOldGold(tx, handover, day.id, user.id);
            }
            const updated = await tx.goldHandover.findUniqueOrThrow({ where: { id } });
            await this.audit.record({
                actorId: user.id,
                action: dto.decision === 'APPROVED' ? 'APPROVE' : 'REJECT',
                entity: 'GoldHandover',
                entityId: id,
                summary: `${dto.decision === 'APPROVED' ? 'ຮັບ' : 'ປະຕິເສດ'}ການມອບຄຳ ${handover.code}`,
            }, tx);
            await this.notifications.resolveByRef('GoldHandover', id, tx, ['GOLD_HANDOVER']);
            await this.notifications.notify({
                kind: 'APPROVAL_RESULT',
                recipientUserId: handover.createdById,
                title: dto.decision === 'APPROVED'
                    ? `ການມອບຄຳ ${handover.code} ຖືກຮັບແລ້ວ`
                    : `ການມອບຄຳ ${handover.code} ຖືກປະຕິເສດ`,
                refType: 'GoldHandover',
                refId: id,
            }, tx);
            return updated;
        });
    }
    /**
     * Post unposted Buyback + Exchange old gold for `handover` into Stock (OLD)
     * when Warehouse approves Payment's handover.
     */
    async postHandoverOldGold(tx, handover, businessDayId, actorId) {
        // 1. Boiled gold handover (BOILED): items link directly to each Buyback record.
        if (handover.goldType.code === 'BOILED' || handover.items.length > 0) {
            if (handover.items.length === 0)
                return;
            const buybackLabels = handover.items.map((item) => `Buyback ${item.buyback.code}`);
            const legacyPosted = await tx.stockOldLedger.findMany({
                where: {
                    goldTypeId: handover.goldTypeId,
                    deletedAt: null,
                    typeLabel: { in: buybackLabels },
                },
                select: { typeLabel: true },
            });
            const legacySet = new Set(legacyPosted.map((r) => r.typeLabel));
            let postWeight = (0, domain_1.dec)(0);
            let postCost = (0, domain_1.dec)(0);
            for (const item of handover.items) {
                if (legacySet.has(`Buyback ${item.buyback.code}`))
                    continue;
                postWeight = postWeight.plus(toDec(item.weightG));
                postCost = postCost.plus(toDec(item.payableAmount));
            }
            if (postWeight.lte(0))
                return;
            await this.stockLedger.postOld(tx, {
                goldTypeId: handover.goldTypeId,
                businessDayId,
                goldInG: postWeight,
                priceIn: postCost,
                partnerLabel: 'Cashier',
                typeLabel: `Handover ${handover.code}`,
                createdById: actorId,
            });
            return;
        }
        // 2. Round handover (GOOD / HUMP / BAR): aggregate all unposted Buyback + Exchange
        //    old gold (plus/minus OldGoldTransfer) for this gold type, minus what earlier Handovers already posted.
        const [buybackRows, exchangeRows, transferRows] = await Promise.all([
            tx.buyback.findMany({
                where: {
                    deletedAt: null,
                    status: 'COMPLETED',
                    OR: [
                        { goldTypeId: handover.goldTypeId },
                        { lines: { some: { goldTypeId: handover.goldTypeId } } },
                    ],
                },
                select: {
                    code: true,
                    goldTypeId: true,
                    weightG: true,
                    quantity: true,
                    goldPercent: true,
                    payableAmount: true,
                    lines: {
                        select: {
                            goldTypeId: true,
                            weightG: true,
                            quantity: true,
                            goldPercent: true,
                            payableAmount: true,
                        },
                    },
                },
            }),
            tx.goldExchange.findMany({
                where: {
                    deletedAt: null,
                    status: { in: ['APPROVED', 'COMPLETED'] },
                    oldLines: { some: { goldTypeId: handover.goldTypeId } },
                },
                select: {
                    code: true,
                    snapshot: {
                        select: {
                            lines: {
                                where: { tierCode: { in: [domain_1.TierCode.JW_BAHT_1, domain_1.TierCode.BAR_BAHT_1] } },
                                select: { tierCode: true, buybackPrice: true },
                            },
                        },
                    },
                    oldLines: {
                        where: { goldTypeId: handover.goldTypeId },
                        select: { weightG: true, quantity: true, goldType: { select: { code: true } } },
                    },
                },
            }),
            tx.oldGoldTransfer.findMany({
                where: {
                    deletedAt: null,
                    OR: [
                        { fromGoldTypeId: handover.goldTypeId },
                        { toGoldTypeId: handover.goldTypeId },
                    ],
                },
                select: {
                    fromGoldTypeId: true,
                    toGoldTypeId: true,
                    weightG: true,
                    cost: true,
                },
            }),
        ]);
        if (buybackRows.length === 0 && exchangeRows.length === 0 && transferRows.length === 0)
            return;
        const legacyLabels = [
            ...buybackRows.map((b) => `Buyback ${b.code}`),
            ...exchangeRows.map((e) => `Exchange ${e.code}`),
        ];
        const legacyPosted = legacyLabels.length
            ? await tx.stockOldLedger.findMany({
                where: {
                    goldTypeId: handover.goldTypeId,
                    deletedAt: null,
                    typeLabel: { in: legacyLabels },
                },
                select: { typeLabel: true },
            })
            : [];
        const legacySet = new Set(legacyPosted.map((r) => r.typeLabel));
        let totalLegacyWeight = (0, domain_1.dec)(0);
        let unhandedSourceWeight = (0, domain_1.dec)(0);
        let unhandedSourceCost = (0, domain_1.dec)(0);
        for (const b of buybackRows) {
            const share = this.boiledShareOfBuyback(b, handover.goldTypeId);
            if (legacySet.has(`Buyback ${b.code}`)) {
                totalLegacyWeight = totalLegacyWeight.plus(share.weightG);
                continue;
            }
            unhandedSourceWeight = unhandedSourceWeight.plus(share.weightG);
            unhandedSourceCost = unhandedSourceCost.plus(share.payableAmount);
        }
        const fallbackExchangeRates = exchangeRows.length > 0 ? await this.loadProductBuybackRates(tx) : null;
        for (const ex of exchangeRows) {
            const exWeight = ex.oldLines.reduce((sum, line) => sum.plus(toDec(line.weightG).mul(line.quantity)), (0, domain_1.dec)(0));
            if (legacySet.has(`Exchange ${ex.code}`)) {
                totalLegacyWeight = totalLegacyWeight.plus(exWeight);
                continue;
            }
            unhandedSourceWeight = unhandedSourceWeight.plus(exWeight);
            for (const line of ex.oldLines) {
                const w = toDec(line.weightG).mul(line.quantity);
                unhandedSourceCost = unhandedSourceCost.plus(this.exchangeOldLineCost({
                    weightG: w,
                    goldTypeCode: line.goldType.code,
                    snapshotLines: ex.snapshot?.lines,
                    fallbackRates: fallbackExchangeRates,
                }));
            }
        }
        for (const tf of transferRows) {
            const w = toDec(tf.weightG);
            const c = toDec(tf.cost);
            if (tf.toGoldTypeId === handover.goldTypeId) {
                unhandedSourceWeight = unhandedSourceWeight.plus(w);
                unhandedSourceCost = unhandedSourceCost.plus(c);
            }
            if (tf.fromGoldTypeId === handover.goldTypeId) {
                unhandedSourceWeight = unhandedSourceWeight.minus(w);
                unhandedSourceCost = unhandedSourceCost.minus(c);
            }
        }
        // ນ້ຳໜັກຕົວຈິງທີ່ເຂົ້າ Stock (OLD): ຄຳດີ/ຄຳຫຍຸບ = ເນື້ອລ້ວນ + ມີແກ້ວ (ຫຼາຍກວ່ານ້ຳໜັກອອກໄດ້, ນ້ອຍກວ່າບໍ່ໄດ້);
        // ຄຳແທ່ງ = ນ້ຳໜັກອອກ.
        const outWeight = toDec(handover.grossWeightG ?? handover.weightG);
        const stockInWeight = handover.pureWeightG !== null && handover.glassWeightG !== null
            ? toDec(handover.pureWeightG).plus(toDec(handover.glassWeightG))
            : toDec(handover.weightG);
        let skippedLegacy = (0, domain_1.dec)(0);
        if (totalLegacyWeight.gt(0)) {
            const previousHandovers = await tx.goldHandover.findMany({
                where: {
                    id: { not: handover.id },
                    goldTypeId: handover.goldTypeId,
                    deletedAt: null,
                    status: { in: ['APPROVED', 'COMPLETED'] },
                },
                select: { weightG: true, grossWeightG: true },
            });
            const totalPreviousHandedOut = previousHandovers.reduce((sum, h) => sum.plus(toDec(h.grossWeightG ?? h.weightG)), (0, domain_1.dec)(0));
            const remainingLegacyWeight = totalLegacyWeight.minus(totalPreviousHandedOut);
            if (remainingLegacyWeight.gt(0)) {
                skippedLegacy = outWeight.lt(remainingLegacyWeight) ? outWeight : remainingLegacyWeight;
            }
        }
        const postWeight = stockInWeight.minus(skippedLegacy);
        if (postWeight.lte(0))
            return;
        const handoverPostedAgg = await tx.stockOldLedger.aggregate({
            where: {
                goldTypeId: handover.goldTypeId,
                deletedAt: null,
                typeLabel: { startsWith: 'Handover ' },
            },
            _sum: { priceIn: true },
        });
        const remainingSourceCost = unhandedSourceCost.minus(toDec(handoverPostedAgg._sum.priceIn));
        const warehouseCost = handover.warehouseCost !== null ? toDec(handover.warehouseCost) : (0, domain_1.dec)(0);
        const postCost = warehouseCost.gt(0)
            ? skippedLegacy.gt(0) && outWeight.gt(0)
                ? warehouseCost.mul(outWeight.minus(skippedLegacy)).div(outWeight)
                : warehouseCost
            : (() => {
                const safeRemainingCost = remainingSourceCost.gt(0) ? remainingSourceCost : (0, domain_1.dec)(0);
                if (unhandedSourceWeight.lte(0))
                    return (0, domain_1.dec)(0);
                const ratioWeight = outWeight.minus(skippedLegacy);
                return ratioWeight.gte(unhandedSourceWeight)
                    ? safeRemainingCost
                    : safeRemainingCost.mul(ratioWeight).div(unhandedSourceWeight);
            })();
        await this.stockLedger.postOld(tx, {
            goldTypeId: handover.goldTypeId,
            businessDayId,
            goldInG: postWeight,
            priceIn: postCost,
            partnerLabel: 'Cashier',
            typeLabel: `Handover ${handover.code}`,
            createdById: actorId,
        });
    }
    /* ---------------------------------------------------------------- *
     * Reads
     * ---------------------------------------------------------------- */
    /** ລາຍການເຂົ້າ-ອອກສາງ ພ້ອມຊື່ຜູ້ບັນທຶກ ແລະ ຜູ້ອະນຸມັດ. */
    async listMovements(scope, status) {
        const rows = await this.prisma.stockMovement.findMany({
            where: { deletedAt: null, ...(scope ? { scope } : {}), ...(status ? { status } : {}) },
            include: {
                lines: {
                    include: {
                        goldSku: { select: { id: true, fullSkuName: true, weightG: true } },
                        goldType: { select: { id: true, nameLo: true } },
                        goldItem: { select: { id: true, nameLo: true } },
                    },
                },
                partner: true,
                cabinet: true,
            },
            orderBy: { createdAt: 'desc' },
            take: 200,
        });
        return this.audit.withActorNames(rows);
    }
    async newHistory(query, user) {
        const range = this.range.resolve(query, user);
        const timeWin = this.range.resolveTimeWindow(range, query);
        const q = query.search?.trim();
        // businessDate is a DATE column, so the inclusive end is the day itself.
        // ເມື່ອມີ start_time / end_time ໃຫ້ກອງຕາມ timestamp createdAt ພາຍໃນຊ່ວງທີ່ລະບຸ.
        const where = {
            deletedAt: null,
            ...(timeWin
                ? { createdAt: timeWin }
                : { businessDate: history_range_service_1.HistoryRangeService.dayWindow(range) }),
            ...(q
                ? {
                    OR: [
                        { partnerLabel: { contains: q, mode: 'insensitive' } },
                        { typeLabel: { contains: q, mode: 'insensitive' } },
                        { movement: { code: { contains: q, mode: 'insensitive' } } },
                        {
                            movement: {
                                lines: {
                                    some: { goldSku: { fullSkuName: { contains: q, mode: 'insensitive' } } },
                                },
                            },
                        },
                    ],
                }
                : {}),
        };
        const [rows, total] = await this.prisma.$transaction([
            this.prisma.stockNewLedger.findMany({
                where,
                include: {
                    movement: {
                        include: {
                            lines: {
                                include: {
                                    goldSku: { include: { goldItem: true } },
                                    goldType: true,
                                },
                            },
                            partner: true,
                        },
                    },
                },
                orderBy: [{ businessDate: 'desc' }, { sequence: 'desc' }],
                skip: range.skip,
                take: range.take,
            }),
            this.prisma.stockNewLedger.count({ where }),
        ]);
        // ຜູ້ບັນທຶກ — ລູກຄ້າຂໍໃຫ້ເຫັນທຸກ Module ທີ່ມີການລົງລາຍການ.
        return this.range.page(await this.audit.withCreatorNames(rows), total, range);
    }
    async oldHistory(query, user) {
        const range = this.range.resolve(query, user);
        const timeWin = this.range.resolveTimeWindow(range, query);
        const q = (query.q ?? query.search)?.trim();
        const where = {
            deletedAt: null,
            ...(timeWin
                ? { createdAt: timeWin }
                : { businessDate: history_range_service_1.HistoryRangeService.dayWindow(range) }),
            ...(query.goldTypeId ? { goldTypeId: query.goldTypeId } : {}),
            ...(q
                ? {
                    OR: [
                        { partnerLabel: { contains: q, mode: 'insensitive' } },
                        { typeLabel: { contains: q, mode: 'insensitive' } },
                        { goldType: { nameLo: { contains: q, mode: 'insensitive' } } },
                        { movement: { code: { contains: q, mode: 'insensitive' } } },
                    ],
                }
                : {}),
        };
        const [rows, total] = await this.prisma.$transaction([
            this.prisma.stockOldLedger.findMany({
                where,
                include: {
                    goldType: true,
                    movement: {
                        select: {
                            id: true,
                            code: true,
                            scope: true,
                            type: true,
                            status: true,
                            partnerId: true,
                            transformType: true,
                            goldPercent: true,
                            expectedReturnG: true,
                            totalQuantity: true,
                            totalGoldG: true,
                            totalCost: true,
                            pricePerG: true,
                            pricePerBaht: true,
                            laborFeeThb: true,
                            note: true,
                            createdAt: true,
                            partner: true,
                        },
                    },
                },
                orderBy: [{ businessDate: 'desc' }, { sequence: 'desc' }],
                skip: range.skip,
                take: range.take,
            }),
            this.prisma.stockOldLedger.count({ where }),
        ]);
        return this.range.page(await this.audit.withCreatorNames(rows), total, range);
    }
    async oldBalances() {
        const day = await this.businessDay.current();
        await this.ensureOldTypeBalancesForDay(day.id);
        return this.prisma.stockOldTypeBalance.findMany({
            where: {
                businessDayId: day.id,
                goldType: { isStockType: true, deletedAt: null, isActive: true },
            },
            include: { goldType: true },
            orderBy: { goldType: { sortOrder: 'asc' } },
        });
    }
    async newBalances() {
        const day = await this.businessDay.current();
        await this.ensureSkuBalancesForDay(day.id);
        return this.prisma.stockNewSkuBalance.findMany({
            where: {
                businessDayId: day.id,
                goldSku: { deletedAt: null, isActive: true },
            },
            include: { goldSku: { include: { goldItem: true } } },
            orderBy: { goldSku: { fullSkuName: 'asc' } },
        });
    }
    async ensureSkuBalancesForDay(businessDayId) {
        const activeSkus = await this.prisma.goldSku.findMany({
            where: { deletedAt: null, isActive: true },
        });
        if (activeSkus.length === 0)
            return;
        const existingBalances = await this.prisma.stockNewSkuBalance.findMany({
            where: { businessDayId },
            select: { goldSkuId: true },
        });
        const existingSkuIds = new Set(existingBalances.map((b) => b.goldSkuId));
        const missingSkus = activeSkus.filter((s) => !existingSkuIds.has(s.id));
        if (missingSkus.length === 0)
            return;
        const latestPrev = await this.prisma.stockNewSkuBalance.findFirst({
            where: { businessDayId: { not: businessDayId } },
            orderBy: { businessDay: { date: 'desc' } },
            select: { businessDayId: true },
        });
        const prevBalancesMap = new Map();
        if (latestPrev) {
            const prevBalances = await this.prisma.stockNewSkuBalance.findMany({
                where: {
                    businessDayId: latestPrev.businessDayId,
                    goldSkuId: { in: missingSkus.map((s) => s.id) },
                },
            });
            for (const b of prevBalances) {
                prevBalancesMap.set(b.goldSkuId, {
                    balanceQty: b.balanceQty,
                    totalWeightG: b.totalWeightG,
                });
            }
        }
        for (const sku of missingSkus) {
            const prev = prevBalancesMap.get(sku.id);
            const openingQty = prev?.balanceQty ?? 0;
            const totalWeightG = prev?.totalWeightG ??
                new client_1.Prisma.Decimal((0, domain_1.dec)(sku.weightG.toFixed()).mul(openingQty).toFixed());
            await this.prisma.stockNewSkuBalance.upsert({
                where: {
                    businessDayId_goldSkuId: {
                        businessDayId,
                        goldSkuId: sku.id,
                    },
                },
                update: {},
                create: {
                    businessDayId,
                    goldSkuId: sku.id,
                    openingQty,
                    inQty: 0,
                    outQty: 0,
                    balanceQty: openingQty,
                    totalWeightG,
                },
            });
        }
    }
    async ensureOldTypeBalancesForDay(businessDayId) {
        const activeTypes = await this.prisma.goldType.findMany({
            where: { deletedAt: null, isActive: true, isStockType: true },
        });
        if (activeTypes.length === 0)
            return;
        const existingBalances = await this.prisma.stockOldTypeBalance.findMany({
            where: { businessDayId },
            select: { goldTypeId: true },
        });
        const existingTypeIds = new Set(existingBalances.map((b) => b.goldTypeId));
        const missingTypes = activeTypes.filter((t) => !existingTypeIds.has(t.id));
        if (missingTypes.length === 0)
            return;
        const latestPrev = await this.prisma.stockOldTypeBalance.findFirst({
            where: { businessDayId: { not: businessDayId } },
            orderBy: { businessDay: { date: 'desc' } },
            select: { businessDayId: true },
        });
        const prevBalancesMap = new Map();
        if (latestPrev) {
            const prevBalances = await this.prisma.stockOldTypeBalance.findMany({
                where: {
                    businessDayId: latestPrev.businessDayId,
                    goldTypeId: { in: missingTypes.map((t) => t.id) },
                },
            });
            for (const b of prevBalances) {
                prevBalancesMap.set(b.goldTypeId, {
                    closingWeightG: b.closingWeightG,
                    closingCost: b.closingCost,
                });
            }
        }
        for (const type of missingTypes) {
            const prev = prevBalancesMap.get(type.id);
            const openingWeightG = prev?.closingWeightG ?? new client_1.Prisma.Decimal(0);
            const openingCost = prev?.closingCost ?? new client_1.Prisma.Decimal(0);
            await this.prisma.stockOldTypeBalance.upsert({
                where: {
                    businessDayId_goldTypeId: {
                        businessDayId,
                        goldTypeId: type.id,
                    },
                },
                update: {},
                create: {
                    businessDayId,
                    goldTypeId: type.id,
                    openingWeightG,
                    openingCost,
                    inG: new client_1.Prisma.Decimal(0),
                    outG: new client_1.Prisma.Decimal(0),
                    priceIn: new client_1.Prisma.Decimal(0),
                    priceOut: new client_1.Prisma.Decimal(0),
                    closingWeightG: openingWeightG,
                    closingCost: openingCost,
                },
            });
        }
    }
    /**
     * TOR §4.2 — ສະຫຼຸບປະເພດຄຳ for the day.
     *
     * ຍອດຄົງເຫຼືອຈາກມື້ກ່ອນໜ້າທີ່ຍັງບໍ່ໄດ້ມອບເຂົ້າສາງ ຈະຖືກຍົກມາໃສ່ຍອດຮັບຂອງມື້ນີ້ໂດຍອັດຕະໂນມັດ.
     */
    async oldGoldSummary(client = this.prisma) {
        const { rows, productRates } = await this.computeOldGoldPoolState(client);
        return rows
            .filter((r) => r.goldType.isActive ||
            r.carryG.gt(0) ||
            r.receivedG.gt(0) ||
            r.handedG.gt(0) ||
            r.shownRemainingG.gt(0))
            .map((r) => {
            const receivedAverage = (0, domain_1.goldTypeAverage)(r.receivedPaid, r.receivedG, (0, domain_1.dec)(0), true);
            const average = (0, domain_1.goldTypeAverage)(r.shownRemainingPaid, r.shownRemainingG, (0, domain_1.dec)(0), true);
            return {
                goldTypeId: r.goldType.id,
                goldTypeCode: r.goldType.code,
                goldTypeNameLo: r.goldType.nameLo,
                /** ຕາຕະລາງ 1 — ຮັບມາຈາກຜູ້ປະເມີນ (ລວມຍອດຍົກມາຈາກມື້ກ່ອນ). */
                carriedInG: r.carryG.toFixed(),
                carriedInPaid: r.carryPaid.toFixed(),
                receivedG: r.receivedG.toFixed(),
                receivedBahtWeight: (0, domain_1.gramsToBaht)(r.receivedG).toFixed(),
                receivedPaid: r.receivedPaid.toFixed(),
                receivedAveragePerGram: receivedAverage.perGram ? receivedAverage.perGram.toFixed() : null,
                receivedAveragePerBaht: receivedAverage.perBaht ? receivedAverage.perBaht.toFixed() : null,
                receivedAverageMessageLo: receivedAverage.messageLo,
                /** ຕາຕະລາງ 2 — ຫຼັງສົ່ງມອບເຂົ້າສາງແລ້ວ. */
                handedG: r.handedG.toFixed(),
                handedPaid: r.handedPaid.toFixed(),
                weightG: r.shownRemainingG.toFixed(),
                bahtWeight: (0, domain_1.gramsToBaht)(r.shownRemainingG).toFixed(),
                totalPaid: r.shownRemainingPaid.toFixed(),
                averagePerGram: average.perGram ? average.perGram.toFixed() : null,
                averagePerBaht: average.perBaht ? average.perBaht.toFixed() : null,
                averageMessageLo: average.messageLo,
                quantity: r.quantity,
                /** ນ້ຳໜັກຄຳໃໝ່ທີ່ຈ່າຍອອກໃນການປ່ຽນ — ໄວ້ໃຫ້ລາຍງານອື່ນໃຊ້. */
                newWeightG: r.newWeightG.toFixed(),
                /** ລາຄາຊື້ຄືນ 1 ບາດ ຈາກ /admin/products. */
                productBuyback1Baht: r.bahtPrice.toFixed(),
                /** ລາຄາຊື້ຄືນ/g ຈາກ /admin/products (ລາຄາຊື້ຄືນ 1 ບາດ ÷ 15). */
                productBuybackPerGram: productRates.perGramForGoldType(r.goldType.code).toFixed(),
            };
        });
    }
    /**
     * ປ່ຽນປະເພດຄຳເກົ່າລະຫວ່າງປະເພດ (ເຊັ່ນ: ຄຳດີ → ຄຳຫຍຸບ) ໃນໜ້າ "ຄຳເກົ່າທັງໝົດ".
     *
     * ປ້ອງກັນນ້ຳໜັກຕິດລົບດ້ວຍການ lock ແຖວປະເພດຄຳໃນ transaction ແລະ ກວດສອບ
     * ນ້ຳໜັກຄົງເຫຼືອຫຼັງຫັກການມອບຄຳເຂົ້າສາງທຸກຄັ້ງກ່ອນບັນທຶກ.
     */
    async transferOldGold(dto, user, shiftId) {
        if (dto.fromGoldTypeId === dto.toGoldTypeId) {
            throw new common_1.BadRequestException('ປະເພດຄຳຕົ້ນທາງ ແລະ ປາຍທາງຕ້ອງຕ່າງກັນ');
        }
        const weight = (0, domain_1.dec)(dto.weightG);
        if (!weight.isFinite() || weight.lte(0)) {
            throw new common_1.BadRequestException('ນ້ຳໜັກທີ່ຕ້ອງການປ່ຽນຕ້ອງຫຼາຍກວ່າ 0');
        }
        const goldTypes = await this.prisma.goldType.findMany({
            where: {
                id: { in: [dto.fromGoldTypeId, dto.toGoldTypeId] },
                isStockType: true,
                deletedAt: null,
            },
        });
        const byId = new Map(goldTypes.map((t) => [t.id, t]));
        const fromType = byId.get(dto.fromGoldTypeId);
        const toType = byId.get(dto.toGoldTypeId);
        if (!fromType || !toType) {
            throw new common_1.NotFoundException('ບໍ່ພົບປະເພດຄຳທີ່ເລືອກ');
        }
        const allowedTransferCodes = new Set(['GOOD', 'HUMP']);
        if (!allowedTransferCodes.has(fromType.code) || !allowedTransferCodes.has(toType.code)) {
            throw new common_1.BadRequestException('ສາມາດປ່ຽນປະເພດຄຳໄດ້ສະເພາະ ຄຳດີ ແລະ ຄຳຫຍຸບ ເທົ່ານັ້ນ');
        }
        const day = await this.businessDay.current();
        return this.prisma.$transaction(async (tx) => {
            const lockIds = [fromType.id, toType.id].sort();
            await tx.$queryRaw `SELECT id FROM gold_types WHERE id IN (${client_1.Prisma.join(lockIds)}) FOR UPDATE`;
            const summary = await this.oldGoldSummary(tx);
            const fromSummary = summary.find((r) => r.goldTypeId === fromType.id);
            const available = fromSummary ? (0, domain_1.dec)(fromSummary.weightG) : (0, domain_1.dec)(0);
            if (available.lte(0)) {
                throw new common_1.BadRequestException(`ບໍ່ມີຍອດ ${fromType.nameLo} ຄົງເຫຼືອໃຫ້ປ່ຽນປະເພດ (ຄົງເຫຼືອ 0 g)`);
            }
            if (weight.gt(available)) {
                throw new common_1.BadRequestException(`ນ້ຳໜັກ ${fromType.nameLo} ຄົງເຫຼືອບໍ່ພໍ (ຄົງເຫຼືອ ${available.toFixed()} g, ຕ້ອງການປ່ຽນ ${weight.toFixed()} g)`);
            }
            const avgPerG = fromSummary?.averagePerGram
                ? (0, domain_1.dec)(fromSummary.averagePerGram)
                : fromSummary?.receivedAveragePerGram
                    ? (0, domain_1.dec)(fromSummary.receivedAveragePerGram)
                    : (0, domain_1.dec)(fromSummary?.productBuybackPerGram ?? 0);
            const transferCost = fromSummary && weight.eq(available)
                ? (0, domain_1.dec)(fromSummary.totalPaid)
                : weight.mul(avgPerG);
            const transfer = await tx.oldGoldTransfer.create({
                data: {
                    code: await this.nextCode(tx, 'TF'),
                    shiftId,
                    businessDayId: day.id,
                    fromGoldTypeId: fromType.id,
                    toGoldTypeId: toType.id,
                    weightG: D(weight),
                    cost: D(transferCost),
                    note: dto.note?.trim() || null,
                    createdById: user.id,
                },
                include: {
                    fromGoldType: { select: { id: true, code: true, nameLo: true } },
                    toGoldType: { select: { id: true, code: true, nameLo: true } },
                },
            });
            await this.audit.record({
                actorId: user.id,
                action: 'CREATE',
                entity: 'OldGoldTransfer',
                entityId: transfer.id,
                after: {
                    code: transfer.code,
                    from: fromType.code,
                    to: toType.code,
                    weightG: weight.toFixed(),
                },
                summary: `ປ່ຽນປະເພດຄຳເກົ່າ ${fromType.nameLo} → ${toType.nameLo} ${weight.toFixed()} g (${transfer.code})`,
            }, tx);
            const [enriched] = await this.audit.withCreatorNames([transfer]);
            return enriched;
        });
    }
    /** ປະຫວັດການປ່ຽນປະເພດຄຳເກົ່າ — ຄ່າເລີ່ມຕົ້ນ = ມື້ນີ້, ກວ້າງອອກໄດ້ຕາມສິດ. */
    async listOldGoldTransfers(query, user) {
        const range = this.range.resolve(query, user);
        const q = query.q?.trim();
        const where = {
            deletedAt: null,
            createdAt: history_range_service_1.HistoryRangeService.window(range),
            ...(query.goldTypeId
                ? { OR: [{ fromGoldTypeId: query.goldTypeId }, { toGoldTypeId: query.goldTypeId }] }
                : {}),
            ...(q
                ? {
                    OR: [
                        { code: { contains: q, mode: 'insensitive' } },
                        { note: { contains: q, mode: 'insensitive' } },
                        { fromGoldType: { nameLo: { contains: q, mode: 'insensitive' } } },
                        { toGoldType: { nameLo: { contains: q, mode: 'insensitive' } } },
                    ],
                }
                : {}),
        };
        const [rows, total] = await this.prisma.$transaction([
            this.prisma.oldGoldTransfer.findMany({
                where,
                include: {
                    fromGoldType: { select: { id: true, code: true, nameLo: true } },
                    toGoldType: { select: { id: true, code: true, nameLo: true } },
                },
                orderBy: { createdAt: 'desc' },
                skip: range.skip,
                take: range.take,
            }),
            this.prisma.oldGoldTransfer.count({ where }),
        ]);
        return this.range.page(await this.audit.withCreatorNames(rows), total, range);
    }
    /**
     * ປະຫວັດການຮັບເຂົ້າຄຳເກົ່າທີ່ຮັບຈາກ Buyback ແລະ ປ່ຽນເປັນເງິນ (Exchange)
     * ສຳລັບໜ້າ "ຄຳເກົ່າທັງໝົດ" (payment/old-gold).
     */
    async oldGoldReceivedHistory(query, user) {
        const range = this.range.resolve(query, user);
        const timeWin = this.range.resolveTimeWindow(range, query);
        const window = timeWin ?? history_range_service_1.HistoryRangeService.window(range);
        const q = query.search?.trim();
        const matchedUserIds = q
            ? (await this.prisma.user.findMany({
                where: { fullName: { contains: q, mode: 'insensitive' } },
                select: { id: true },
            })).map((u) => u.id)
            : [];
        const includeBuyback = !query.sourceType || query.sourceType === 'BUYBACK';
        const includeExchange = !query.sourceType || query.sourceType === 'EXCHANGE';
        const fetchTake = range.all ? history_range_service_1.MAX_EXPORT_ROWS : range.skip + range.take;
        const productRates = includeExchange ? await this.loadProductBuybackRates() : null;
        const [buybacks, exchanges] = await Promise.all([
            includeBuyback
                ? this.prisma.buyback.findMany({
                    where: {
                        deletedAt: null,
                        status: 'COMPLETED',
                        OR: [
                            { confirmedAt: window },
                            { confirmedAt: null, approvedAt: window },
                            { confirmedAt: null, approvedAt: null, createdAt: window },
                        ],
                        ...(query.goldTypeId
                            ? {
                                OR: [
                                    { goldTypeId: query.goldTypeId },
                                    { lines: { some: { goldTypeId: query.goldTypeId } } },
                                ],
                            }
                            : {}),
                        ...(q
                            ? {
                                OR: [
                                    { code: { contains: q, mode: 'insensitive' } },
                                    { customer: { phone: { contains: q, mode: 'insensitive' } } },
                                    { goldItem: { nameLo: { contains: q, mode: 'insensitive' } } },
                                    { lines: { some: { goldItem: { nameLo: { contains: q, mode: 'insensitive' } } } } },
                                    ...(matchedUserIds.length > 0
                                        ? [
                                            { createdById: { in: matchedUserIds } },
                                            { approvedById: { in: matchedUserIds } },
                                        ]
                                        : []),
                                ],
                            }
                            : {}),
                    },
                    select: {
                        id: true,
                        code: true,
                        confirmedAt: true,
                        approvedAt: true,
                        createdAt: true,
                        createdById: true,
                        approvedById: true,
                        goldTypeId: true,
                        weightG: true,
                        quantity: true,
                        goldPercent: true,
                        payableAmount: true,
                        customer: { select: { phone: true } },
                        goldType: { select: { id: true, code: true, nameLo: true } },
                        goldItem: { select: { nameLo: true } },
                        lines: {
                            select: {
                                id: true,
                                goldTypeId: true,
                                weightG: true,
                                quantity: true,
                                goldPercent: true,
                                payableAmount: true,
                                goldType: { select: { id: true, code: true, nameLo: true } },
                                goldItem: { select: { nameLo: true } },
                            },
                            orderBy: { sortOrder: 'asc' },
                        },
                    },
                    orderBy: [{ confirmedAt: 'desc' }, { approvedAt: 'desc' }, { createdAt: 'desc' }],
                    take: fetchTake,
                })
                : Promise.resolve([]),
            includeExchange
                ? this.prisma.goldExchange.findMany({
                    where: {
                        deletedAt: null,
                        status: { in: ['APPROVED', 'COMPLETED'] },
                        OR: [{ approvedAt: window }, { approvedAt: null, createdAt: window }],
                        ...(query.goldTypeId
                            ? { oldLines: { some: { goldTypeId: query.goldTypeId } } }
                            : {}),
                        ...(q
                            ? {
                                OR: [
                                    { code: { contains: q, mode: 'insensitive' } },
                                    { customer: { phone: { contains: q, mode: 'insensitive' } } },
                                    { oldLines: { some: { goldItem: { nameLo: { contains: q, mode: 'insensitive' } } } } },
                                    ...(matchedUserIds.length > 0
                                        ? [
                                            { createdById: { in: matchedUserIds } },
                                            { approvedById: { in: matchedUserIds } },
                                        ]
                                        : []),
                                ],
                            }
                            : {}),
                    },
                    select: {
                        id: true,
                        code: true,
                        approvedAt: true,
                        createdAt: true,
                        createdById: true,
                        approvedById: true,
                        customer: { select: { phone: true } },
                        snapshot: {
                            select: {
                                lines: {
                                    where: { tierCode: { in: [domain_1.TierCode.JW_BAHT_1, domain_1.TierCode.BAR_BAHT_1] } },
                                    select: { tierCode: true, buybackPrice: true },
                                },
                            },
                        },
                        oldLines: {
                            select: {
                                id: true,
                                goldTypeId: true,
                                weightG: true,
                                quantity: true,
                                goldType: { select: { id: true, code: true, nameLo: true } },
                                goldItem: { select: { nameLo: true } },
                            },
                        },
                    },
                    orderBy: [{ approvedAt: 'desc' }, { createdAt: 'desc' }],
                    take: fetchTake,
                })
                : Promise.resolve([]),
        ]);
        const entries = [];
        for (const bb of buybacks) {
            const receivedAt = bb.confirmedAt ?? bb.approvedAt ?? bb.createdAt;
            const billPayable = this.buybackPayableCost(bb);
            const rawLines = bb.lines.length > 0
                ? bb.lines.map((l) => ({
                    id: l.id,
                    goldType: l.goldType,
                    goldItem: l.goldItem,
                    weightG: toDec(l.weightG).mul(l.quantity),
                    quantity: l.quantity,
                    goldPercent: l.goldPercent,
                    payableAmount: toDec(l.payableAmount),
                }))
                : [
                    {
                        id: bb.id,
                        goldType: bb.goldType,
                        goldItem: bb.goldItem,
                        weightG: toDec(bb.weightG),
                        quantity: bb.quantity,
                        goldPercent: bb.goldPercent,
                        payableAmount: toDec(bb.payableAmount),
                    },
                ];
            const totalPayable = rawLines.reduce((sum, l) => sum.plus(l.payableAmount), (0, domain_1.dec)(0));
            const totalWeight = rawLines.reduce((sum, l) => sum.plus(l.weightG), (0, domain_1.dec)(0));
            for (const line of rawLines) {
                if (query.goldTypeId && line.goldType.id !== query.goldTypeId)
                    continue;
                const costLak = this.buybackLineCostShare({
                    billPayable,
                    totalLinePayable: totalPayable,
                    totalWeight,
                    linePayable: line.payableAmount,
                    lineWeight: line.weightG,
                });
                entries.push({
                    id: `bb:${bb.id}:${line.id}`,
                    refId: bb.id,
                    sourceType: 'BUYBACK',
                    code: bb.code,
                    receivedAt,
                    customerPhone: bb.customer.phone,
                    goldType: line.goldType,
                    goldItem: line.goldItem,
                    weightG: line.weightG.toFixed(),
                    quantity: line.quantity,
                    goldPercent: line.goldPercent ? line.goldPercent.toFixed() : null,
                    costLak: costLak.toFixed(),
                    createdById: bb.createdById,
                    approvedById: bb.approvedById,
                });
            }
        }
        for (const ex of exchanges) {
            const receivedAt = ex.approvedAt ?? ex.createdAt;
            for (const line of ex.oldLines) {
                if (query.goldTypeId && line.goldType.id !== query.goldTypeId)
                    continue;
                const w = toDec(line.weightG).mul(line.quantity);
                if (w.lte(0))
                    continue;
                const costLak = this.exchangeOldLineCost({
                    weightG: w,
                    goldTypeCode: line.goldType.code,
                    snapshotLines: ex.snapshot?.lines,
                    fallbackRates: productRates,
                });
                entries.push({
                    id: `ex:${ex.id}:${line.id}`,
                    refId: ex.id,
                    sourceType: 'EXCHANGE',
                    code: ex.code,
                    receivedAt,
                    customerPhone: ex.customer.phone,
                    goldType: line.goldType,
                    goldItem: line.goldItem,
                    weightG: w.toFixed(),
                    quantity: line.quantity,
                    goldPercent: null,
                    costLak: costLak.toFixed(),
                    createdById: ex.createdById,
                    approvedById: ex.approvedById,
                });
            }
        }
        entries.sort((a, b) => b.receivedAt.getTime() - a.receivedAt.getTime() || b.code.localeCompare(a.code));
        const total = entries.length;
        const sliced = range.all ? entries : entries.slice(range.skip, range.skip + range.take);
        const withActors = await this.audit.withActorNames(sliced);
        return this.range.page(withActors, total, range);
    }
    /** History ມອບຄຳ — ຄ່າເລີ່ມຕົ້ນ = ມື້ນີ້, ກວ້າງອອກໄດ້ຕາມສິດ. */
    async listHandovers(status, query, user, filters) {
        const range = this.range.resolve(query, user);
        const q = filters?.q?.trim();
        const where = {
            deletedAt: null,
            createdAt: history_range_service_1.HistoryRangeService.window(range),
            ...(status ? { status } : {}),
            ...(filters?.goldTypeId ? { goldTypeId: filters.goldTypeId } : {}),
            // ຄົ້ນຫາ: ລະຫັດການມອບ · ລະຫັດ/ຊື່ລາຍການຄຳຕົ້ມ · ຊື່ຜູ້ມອບ.
            ...(q
                ? {
                    OR: [
                        { code: { contains: q, mode: 'insensitive' } },
                        { items: { some: { buyback: { code: { contains: q, mode: 'insensitive' } } } } },
                        {
                            items: {
                                some: { buyback: { goldItem: { nameLo: { contains: q, mode: 'insensitive' } } } },
                            },
                        },
                        { shift: { user: { fullName: { contains: q, mode: 'insensitive' } } } },
                    ],
                }
                : {}),
        };
        const [rows, total] = await this.prisma.$transaction([
            this.prisma.goldHandover.findMany({
                where,
                include: {
                    goldType: true,
                    shift: { include: { user: true } },
                    items: {
                        include: {
                            buyback: {
                                select: {
                                    code: true,
                                    goldType: { select: { nameLo: true } },
                                    goldItem: { select: { nameLo: true } },
                                },
                            },
                        },
                    },
                },
                orderBy: { createdAt: 'desc' },
                skip: range.skip,
                take: range.take,
            }),
            this.prisma.goldHandover.count({ where }),
        ]);
        return this.range.page(await this.audit.withActorNames(rows), total, range);
    }
    /**
     * ລາຍການຄຳເກົ່າ (ຄຳຕົ້ມ) ທີ່ຮັບຊື້ຄືນແລ້ວ ແຕ່ຍັງບໍ່ໄດ້ມອບເຂົ້າສາງ.
     *
     * ອ່ານຈາກການບໍ່ມີ GoldHandoverItem — ບໍ່ແມ່ນ flag ຢູ່ Buyback — ສະນັ້ນ
     * ລາຍການຈະຫຼຸດອອກຈາກລາຍການເລືອກທັນທີທີ່ມອບ ແລະ ບໍ່ມີທາງມອບສອງຄັ້ງ.
     */
    async pendingOldGoldItems(goldTypeId) {
        const boiledTypeIds = goldTypeId
            ? undefined
            : new Set((await this.prisma.goldType.findMany({
                where: { code: 'BOILED', deletedAt: null },
                select: { id: true },
            })).map((t) => t.id));
        const rows = await this.prisma.buyback.findMany({
            where: {
                deletedAt: null,
                status: 'COMPLETED',
                handoverItem: null,
                // ບິນທີ່ "ມີແຖວ" ເປັນຄຳຕົ້ມ — ບໍ່ແມ່ນອີງແຕ່ປະເພດຂອງຫົວບິນ,
                // ເພາະບິນດຽວປະສົມຫຼາຍປະເພດໄດ້ແລ້ວ.
                ...(goldTypeId
                    ? { OR: [{ goldTypeId }, { lines: { some: { goldTypeId } } }] }
                    : {
                        OR: [
                            { goldType: { code: 'BOILED' } },
                            { lines: { some: { goldType: { code: 'BOILED' } } } },
                        ],
                    }),
            },
            select: {
                id: true, code: true, goldTypeId: true, weightG: true, quantity: true,
                goldPercent: true, payableAmount: true, createdAt: true,
                goldItem: { select: { nameLo: true } },
                goldType: { select: { nameLo: true } },
                customer: { select: { phone: true } },
                lines: {
                    select: {
                        goldTypeId: true,
                        weightG: true,
                        quantity: true,
                        goldPercent: true,
                        payableAmount: true,
                    },
                },
            },
            orderBy: { createdAt: 'asc' },
            take: 500,
        });
        return rows
            .map((r) => {
            const share = this.boiledShareOfBuyback(r, goldTypeId, boiledTypeIds);
            return { r, share };
        })
            .filter(({ share }) => share.weightG.gt(0))
            .map(({ r, share }) => ({
            id: r.id,
            code: r.code,
            weightG: share.weightG.toFixed(),
            quantity: share.quantity,
            goldPercent: share.goldPercent ? share.goldPercent.toFixed() : null,
            payableAmount: share.payableAmount.toFixed(),
            paidAmount: share.payableAmount.toFixed(),
            totalWeightG: share.weightG.toFixed(),
            createdAt: r.createdAt,
            goldItem: r.goldItem,
            goldType: r.goldType,
            customer: r.customer,
        }));
    }
    /** ລາຍລະອຽດໃບມອບຄຳໜຶ່ງລາຍການ ພ້ອມລາຍການຄຳຕົ້ມ ແລະ ປະຫວັດ Audit. */
    async getHandover(id) {
        const handover = await this.prisma.goldHandover.findFirst({
            where: { id, deletedAt: null },
            include: {
                goldType: true,
                shift: { include: { user: { select: { id: true, fullName: true } } } },
                items: {
                    include: {
                        buyback: {
                            select: {
                                id: true,
                                code: true,
                                weightG: true,
                                quantity: true,
                                goldPercent: true,
                                payableAmount: true,
                                goldItem: { select: { nameLo: true } },
                            },
                        },
                    },
                },
            },
        });
        if (!handover)
            throw new common_1.NotFoundException('ບໍ່ພົບລາຍການມອບຄຳ');
        const [enriched] = await this.audit.withActorNames([handover]);
        const audits = await this.prisma.auditLog.findMany({
            where: { entity: 'GoldHandover', entityId: id },
            include: { actor: { select: { fullName: true } } },
            orderBy: { createdAt: 'desc' },
            take: 20,
        });
        return { ...enriched, audits };
    }
    assertHandoverOwnerOrManager(createdById, user, messageLo) {
        if (createdById !== user.id && !['ADMIN', 'MANAGER'].includes(user.role)) {
            throw new common_1.ForbiddenException(messageLo);
        }
    }
    /** ແກ້ໄຂໃບມອບຄຳ ຂະນະທີ່ຍັງລໍຖ້າສາງຢືນຢັນ (`PENDING`). */
    async updateHandover(id, dto, user) {
        const existing = await this.prisma.goldHandover.findFirst({
            where: { id, deletedAt: null },
            include: { goldType: true, items: true },
        });
        if (!existing)
            throw new common_1.NotFoundException('ບໍ່ພົບລາຍການມອບຄຳ');
        this.assertHandoverOwnerOrManager(existing.createdById, user, 'ມີພຽງຜູ້ສ້າງລາຍການ ຫຼື ຜູ້ຈັດການ ເທົ່ານັ້ນທີ່ແກ້ໄຂໄດ້');
        if (existing.status !== 'PENDING') {
            throw new common_1.ConflictException('ແກ້ໄຂໄດ້ສະເພາະລາຍການທີ່ລໍຖ້າສາງຢືນຢັນ (PENDING)');
        }
        if (existing.goldType.code === 'BOILED') {
            const updated = await this.prisma.$transaction(async (tx) => {
                let weightG = toDec(existing.weightG);
                let warehouseCost = existing.warehouseCost ? toDec(existing.warehouseCost) : (0, domain_1.dec)(0);
                if (dto.buybackIds) {
                    const built = await this.buildBoiledHandoverItems(tx, existing.goldTypeId, dto.buybackIds, id);
                    weightG = built.weightG;
                    warehouseCost = built.warehouseCost;
                    await tx.goldHandoverItem.deleteMany({ where: { handoverId: id } });
                    await tx.goldHandoverItem.createMany({
                        data: built.items.map((item) => ({ ...item, handoverId: id })),
                    });
                }
                const claim = await tx.goldHandover.updateMany({
                    where: { id, status: 'PENDING', deletedAt: null },
                    data: {
                        weightG: D(weightG),
                        warehouseCost: D(warehouseCost),
                        note: dto.note !== undefined ? (dto.note.trim() || null) : existing.note,
                    },
                });
                if (claim.count !== 1) {
                    throw new common_1.ConflictException('ສະຖານະລາຍການມີການປ່ຽນແປງແລ້ວ — ກະລຸນາໂຫຼດຄືນ');
                }
                await this.audit.record({
                    actorId: user.id,
                    action: 'UPDATE',
                    entity: 'GoldHandover',
                    entityId: id,
                    before: { weightG: existing.weightG.toFixed(), itemCount: existing.items.length },
                    after: { weightG: weightG.toFixed(), itemCount: dto.buybackIds?.length ?? existing.items.length },
                    summary: `ແກ້ໄຂການມອບຄຳ ${existing.code}`,
                }, tx);
                return tx.goldHandover.findUniqueOrThrow({
                    where: { id },
                    include: { items: true, goldType: true },
                });
            });
            return updated;
        }
        const costFor = await this.buildRoundCostResolver(id);
        const parsed = this.parseHandoverRoundLine(existing.goldType, {
            outWeightG: dto.outWeightG ?? existing.grossWeightG?.toFixed() ?? existing.weightG.toFixed(),
            pureWeightG: dto.pureWeightG ?? (existing.pureWeightG !== null ? existing.pureWeightG.toFixed() : undefined),
            glassWeightG: dto.glassWeightG ?? (existing.glassWeightG !== null ? existing.glassWeightG.toFixed() : undefined),
        }, costFor);
        return this.prisma.$transaction(async (tx) => {
            const claim = await tx.goldHandover.updateMany({
                where: { id, status: 'PENDING', deletedAt: null },
                data: {
                    weightG: D(parsed.stockIn),
                    grossWeightG: D(parsed.out),
                    pureWeightG: parsed.pure ? D(parsed.pure) : null,
                    glassWeightG: parsed.glass ? D(parsed.glass) : null,
                    shortfallG: parsed.shortfall ? D(parsed.shortfall) : null,
                    warehouseCost: parsed.cost ? D(parsed.cost) : existing.warehouseCost,
                    note: dto.note !== undefined ? (dto.note.trim() || null) : existing.note,
                },
            });
            if (claim.count !== 1) {
                throw new common_1.ConflictException('ສະຖານະລາຍການມີການປ່ຽນແປງແລ້ວ — ກະລຸນາໂຫຼດຄືນ');
            }
            await this.audit.record({
                actorId: user.id,
                action: 'UPDATE',
                entity: 'GoldHandover',
                entityId: id,
                before: { weightG: existing.weightG.toFixed() },
                after: { weightG: parsed.stockIn.toFixed() },
                summary: `ແກ້ໄຂການມອບຄຳ ${existing.code}`,
            }, tx);
            return tx.goldHandover.findUniqueOrThrow({
                where: { id },
                include: { items: true, goldType: true },
            });
        });
    }
    /** ຍົກເລີກໃບມອບຄຳ ຂະນະທີ່ຍັງ `PENDING` — ຄືນລາຍການຄຳຕົ້ມເຂົ້າຄິວລໍຖ້າມອບ. */
    async cancelHandover(id, dto, user) {
        const handover = await this.prisma.goldHandover.findFirst({
            where: { id, deletedAt: null },
        });
        if (!handover)
            throw new common_1.NotFoundException('ບໍ່ພົບລາຍການມອບຄຳ');
        this.assertHandoverOwnerOrManager(handover.createdById, user, 'ມີພຽງຜູ້ສ້າງລາຍການ ຫຼື ຜູ້ຈັດການ ເທົ່ານັ້ນທີ່ຍົກເລີກໄດ້');
        if (handover.status !== 'PENDING') {
            throw new common_1.ConflictException('ຍົກເລີກໄດ້ສະເພາະລາຍການທີ່ຍັງລໍຖ້າສາງຢືນຢັນ (PENDING)');
        }
        this.approval.assertTransition(handover.status, 'CANCELLED');
        return this.prisma.$transaction(async (tx) => {
            await tx.goldHandoverItem.deleteMany({ where: { handoverId: id } });
            const claim = await tx.goldHandover.updateMany({
                where: { id, status: 'PENDING', deletedAt: null },
                data: {
                    status: 'CANCELLED',
                    rejectReason: dto.reason?.trim() || handover.rejectReason || null,
                },
            });
            if (claim.count !== 1) {
                throw new common_1.ConflictException('ສະຖານະລາຍການມີການປ່ຽນແປງແລ້ວ — ກະລຸນາໂຫຼດຄືນ');
            }
            await this.audit.record({
                actorId: user.id,
                action: 'UPDATE',
                entity: 'GoldHandover',
                entityId: id,
                before: { status: handover.status },
                after: { status: 'CANCELLED', reason: dto.reason ?? null },
                summary: `ຍົກເລີກການມອບຄຳ ${handover.code}${dto.reason ? ` (${dto.reason})` : ''}`,
            }, tx);
            await this.notifications.resolveByRef('GoldHandover', id, tx, ['GOLD_HANDOVER']);
            return tx.goldHandover.findUniqueOrThrow({ where: { id } });
        });
    }
    /** Soft delete ໃບມອບຄຳ (`PENDING` / `REJECTED` / `CANCELLED` — ຫ້າມລຶບ `APPROVED`). */
    async deleteHandover(id, user) {
        const handover = await this.prisma.goldHandover.findFirst({
            where: { id, deletedAt: null },
        });
        if (!handover)
            throw new common_1.NotFoundException('ບໍ່ພົບລາຍການມອບຄຳ');
        this.assertHandoverOwnerOrManager(handover.createdById, user, 'ມີພຽງຜູ້ສ້າງລາຍການ ຫຼື ຜູ້ຈັດການ ເທົ່ານັ້ນທີ່ລຶບໄດ້');
        if (!['PENDING', 'REJECTED', 'CANCELLED'].includes(handover.status)) {
            throw new common_1.ConflictException('ລຶບໄດ້ສະເພາະລາຍການທີ່ລໍຖ້າຢືນຢັນ, ຖືກປະຕິເສດ ຫຼື ຍົກເລີກ');
        }
        return this.prisma.$transaction(async (tx) => {
            await tx.goldHandoverItem.deleteMany({ where: { handoverId: id } });
            const claim = await tx.goldHandover.updateMany({
                where: { id, status: handover.status, deletedAt: null },
                data: { deletedAt: new Date() },
            });
            if (claim.count !== 1) {
                throw new common_1.ConflictException('ສະຖານະລາຍການມີການປ່ຽນແປງແລ້ວ — ກະລຸນາໂຫຼດຄືນ');
            }
            await this.audit.record({
                actorId: user.id,
                action: 'DELETE',
                entity: 'GoldHandover',
                entityId: id,
                before: { code: handover.code, status: handover.status },
                summary: `ລຶບການມອບຄຳ ${handover.code}`,
            }, tx);
            await this.notifications.resolveByRef('GoldHandover', id, tx, ['GOLD_HANDOVER']);
            return { id, deleted: true };
        });
    }
    /* ---------------------------------------------------------------- *
     * Helpers
     * ---------------------------------------------------------------- */
    /** Ready to Gold counts: Balance = ຕັ້ງຕົ້ນ + IN − OUT (§7.1). */
    async refreshSkuBalances(tx, businessDayId, lines, direction) {
        for (const line of lines) {
            if (!line.goldSkuId)
                continue;
            const key = { businessDayId_goldSkuId: { businessDayId, goldSkuId: line.goldSkuId } };
            const existing = await tx.stockNewSkuBalance.findUnique({ where: key });
            const openingQty = existing?.openingQty ?? 0;
            const inQty = (existing?.inQty ?? 0) + (direction === 'IN' ? line.quantity : 0);
            const outQty = (existing?.outQty ?? 0) + (direction === 'OUT' ? line.quantity : 0);
            const balanceQty = openingQty + inQty - outQty;
            const data = {
                inQty,
                outQty,
                balanceQty,
                totalWeightG: D((0, domain_1.dec)(line.weightG).mul(balanceQty)),
            };
            await tx.stockNewSkuBalance.upsert({
                where: key,
                update: data,
                create: { businessDayId, goldSkuId: line.goldSkuId, ...data },
            });
        }
    }
    async nextCode(client, kind) {
        const now = new Date();
        const prefix = `${kind}-${String(now.getFullYear()).slice(2)}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
        const count = kind === 'HO'
            ? await client.goldHandover.count({ where: { code: { startsWith: prefix } } })
            : kind === 'TF'
                ? await client.oldGoldTransfer.count({ where: { code: { startsWith: prefix } } })
                : await client.stockMovement.count({ where: { code: { startsWith: prefix } } });
        return `${prefix}-${String(count + 1).padStart(3, '0')}`;
    }
    /* ---------------------------------------------------------------- *
     * Task 1: Movement View, Edit, Delete & SkuBalance Edit
     * ---------------------------------------------------------------- */
    async getMovement(id) {
        const movement = await this.prisma.stockMovement.findFirst({
            where: { id, deletedAt: null },
            include: {
                lines: {
                    include: {
                        goldSku: { include: { goldItem: true } },
                        goldType: true,
                        goldItem: true,
                    },
                },
                partner: true,
                cabinet: true,
            },
        });
        if (!movement)
            throw new common_1.NotFoundException('ບໍ່ພົບລາຍການເຄື່ອນໄຫວສາງ');
        const actorIds = [movement.createdById, movement.approvedById].filter((uid) => Boolean(uid));
        const users = actorIds.length
            ? await this.prisma.user.findMany({
                where: { id: { in: actorIds } },
                select: { id: true, fullName: true },
            })
            : [];
        const nameMap = new Map(users.map((u) => [u.id, u.fullName]));
        return {
            ...movement,
            createdByName: nameMap.get(movement.createdById) ?? '—',
            approvedByName: movement.approvedById ? (nameMap.get(movement.approvedById) ?? '—') : null,
        };
    }
    async updateMovement(id, dto, user) {
        const movement = await this.prisma.stockMovement.findFirst({
            where: { id, deletedAt: null },
            include: { lines: true, partner: true },
        });
        if (!movement)
            throw new common_1.NotFoundException('ບໍ່ພົບລາຍການເຄື່ອນໄຫວສາງ');
        const day = await this.businessDay.current();
        return this.prisma.$transaction(async (tx) => {
            let partner = movement.partner;
            if (dto.partnerId && dto.partnerId !== movement.partnerId) {
                partner = await tx.partnerSource.findUnique({ where: { id: dto.partnerId } });
                if (!partner)
                    throw new common_1.NotFoundException('ບໍ່ພົບແຫຼ່ງ');
            }
            let totalGoldG = toDec(movement.totalGoldG);
            let totalQuantity = movement.totalQuantity;
            let totalCost = toDec(movement.totalCost);
            let perG = toDec(movement.pricePerG);
            let parsedLines = null;
            // If lines updated
            if (dto.lines && dto.lines.length > 0) {
                parsedLines = dto.lines.map((line) => ({
                    ...line,
                    goldG: (0, domain_1.lineGoldWeight)(line.weightG, line.quantity),
                }));
                const newGoldG = parsedLines.reduce((sum, l) => sum.plus(l.goldG), (0, domain_1.dec)(0));
                const newQuantity = parsedLines.reduce((sum, l) => sum + l.quantity, 0);
                if (newGoldG.lte(0))
                    throw new common_1.BadRequestException('ນ້ຳໜັກລວມຕ້ອງໃຫຍ່ກວ່າ 0');
                // Reverse old lines from SKU balance if scope NEW or TRANSFER
                const isNewIn = movement.type === 'IN' || (movement.type === 'TRANSFER' && movement.scope === 'OLD');
                if ((movement.scope === 'NEW' || movement.type === 'TRANSFER') &&
                    (movement.status === 'COMPLETED' || movement.status === 'APPROVED')) {
                    const affectedSkuIds = new Set();
                    for (const line of movement.lines) {
                        if (!line.goldSkuId)
                            continue;
                        affectedSkuIds.add(line.goldSkuId);
                        const bal = await tx.stockNewSkuBalance.findUnique({
                            where: {
                                businessDayId_goldSkuId: { businessDayId: day.id, goldSkuId: line.goldSkuId },
                            },
                        });
                        if (bal) {
                            const inQty = isNewIn ? Math.max(0, bal.inQty - line.quantity) : bal.inQty;
                            const outQty = !isNewIn ? Math.max(0, bal.outQty - line.quantity) : bal.outQty;
                            const balanceQty = bal.openingQty + inQty - outQty;
                            const sku = await tx.goldSku.findUnique({ where: { id: line.goldSkuId } });
                            const totalWeightG = (0, domain_1.dec)(sku?.weightG ?? 0).mul(balanceQty);
                            await tx.stockNewSkuBalance.update({
                                where: { id: bal.id },
                                data: { inQty, outQty, balanceQty, totalWeightG: D(totalWeightG) },
                            });
                        }
                    }
                    // Apply new lines to SKU balance
                    for (const line of parsedLines) {
                        if (!line.goldSkuId)
                            continue;
                        affectedSkuIds.add(line.goldSkuId);
                        const key = {
                            businessDayId_goldSkuId: { businessDayId: day.id, goldSkuId: line.goldSkuId },
                        };
                        const existing = await tx.stockNewSkuBalance.findUnique({ where: key });
                        const openingQty = existing?.openingQty ?? 0;
                        const inQty = (existing?.inQty ?? 0) + (isNewIn ? line.quantity : 0);
                        const outQty = (existing?.outQty ?? 0) + (!isNewIn ? line.quantity : 0);
                        const balanceQty = openingQty + inQty - outQty;
                        const sku = await tx.goldSku.findUnique({ where: { id: line.goldSkuId } });
                        const totalWeightG = (0, domain_1.dec)(sku?.weightG ?? 0).mul(balanceQty);
                        await tx.stockNewSkuBalance.upsert({
                            where: key,
                            update: { inQty, outQty, balanceQty, totalWeightG: D(totalWeightG) },
                            create: {
                                businessDayId: day.id,
                                goldSkuId: line.goldSkuId,
                                openingQty,
                                inQty,
                                outQty,
                                balanceQty,
                                totalWeightG: D(totalWeightG),
                            },
                        });
                    }
                    // Ensure no affected SKU balance went negative
                    for (const skuId of affectedSkuIds) {
                        const finalBal = await tx.stockNewSkuBalance.findUnique({
                            where: { businessDayId_goldSkuId: { businessDayId: day.id, goldSkuId: skuId } },
                        });
                        if (finalBal && finalBal.balanceQty < 0) {
                            throw new common_1.BadRequestException('ບໍ່ສາມາດແກ້ໄຂໄດ້ ເນື່ອງຈາກຍອດຄົງເຫຼືອ SKU ຈະຕິດລົບ (ມີການຕັດສະຕັອກອອກໄປແລ້ວ)');
                        }
                    }
                }
                totalGoldG = newGoldG;
                totalQuantity = newQuantity;
                if (movement.type === 'IN') {
                    totalCost = dto.totalCost ? (0, domain_1.dec)(dto.totalCost) : totalCost;
                    perG = totalGoldG.gt(0) ? totalCost.div(totalGoldG) : (0, domain_1.dec)(0);
                }
                else {
                    totalCost = totalGoldG.mul(perG);
                }
                // Replace lines in database
                await tx.stockMovementLine.deleteMany({ where: { movementId: id } });
                await tx.stockMovementLine.createMany({
                    data: parsedLines.map((l) => ({
                        movementId: id,
                        goldSkuId: l.goldSkuId ?? null,
                        goldTypeId: dto.goldTypeId ?? l.goldTypeId ?? null,
                        goldItemId: l.goldItemId ?? null,
                        oldCategory: l.oldCategory ?? null,
                        weightG: D((0, domain_1.dec)(l.weightG)),
                        quantity: l.quantity,
                        goldG: D(l.goldG),
                        cost: D(l.goldG.mul(perG)),
                    })),
                });
            }
            else if (dto.totalCost && movement.type === 'IN') {
                totalCost = (0, domain_1.dec)(dto.totalCost);
                perG = totalGoldG.gt(0) ? totalCost.div(totalGoldG) : (0, domain_1.dec)(0);
            }
            const laborFeeThb = dto.laborFeeThb !== undefined ? (0, domain_1.dec)(dto.laborFeeThb) : toDec(movement.laborFeeThb);
            const nextGoldPercent = dto.goldPercent !== undefined
                ? dto.goldPercent
                    ? (0, domain_1.dec)(dto.goldPercent)
                    : null
                : movement.goldPercent
                    ? toDec(movement.goldPercent)
                    : null;
            const nextTransformType = dto.transformType !== undefined ? dto.transformType : movement.transformType;
            const activePartner = partner ?? movement.partner;
            if (movement.type === 'IN' &&
                movement.scope === 'NEW' &&
                laborFeeThb.gt(0) &&
                activePartner &&
                !activePartner.tracksCashApAr) {
                throw new common_1.BadRequestException(`ແຫຼ່ງ "${activePartner.nameLo}" ບໍ່ໄດ້ເປີດຕິດຕາມ AP/AR (Cash) — ບໍ່ສາມາດບັນທຶກຄ່າແຮງຊ່າງໄດ້`);
            }
            const isFactory = movement.scope === 'OLD' &&
                (activePartner?.type === 'FACTORY' ||
                    (!activePartner?.type && activePartner?.code === 'FACTORY'));
            const effectiveGoldPercent = isFactory ? null : nextGoldPercent;
            const updated = await tx.stockMovement.update({
                where: { id },
                data: {
                    partnerId: partner?.id ?? movement.partnerId,
                    transformType: nextTransformType,
                    goldPercent: effectiveGoldPercent ? D(effectiveGoldPercent) : null,
                    expectedReturnG: effectiveGoldPercent ? D((0, domain_1.expectedReturnWeight)(totalGoldG, effectiveGoldPercent)) : null,
                    totalGoldG: D(totalGoldG),
                    totalQuantity,
                    totalCost: D(totalCost),
                    pricePerG: D(perG),
                    pricePerBaht: D((0, domain_1.pricePerBaht)(perG)),
                    laborFeeThb: D(laborFeeThb),
                    note: dto.note !== undefined ? dto.note : movement.note,
                },
            });
            // Update StockNewLedger row
            const isNewLedgerIn = movement.type === 'IN' || (movement.type === 'TRANSFER' && movement.scope === 'OLD');
            await tx.stockNewLedger.updateMany({
                where: { movementId: id, deletedAt: null },
                data: {
                    partnerLabel: movement.type === 'TRANSFER' ? null : (partner?.nameLo ?? movement.partner?.nameLo),
                    goldInG: isNewLedgerIn ? D(totalGoldG) : D((0, domain_1.dec)(0)),
                    goldOutG: !isNewLedgerIn ? D(totalGoldG) : D((0, domain_1.dec)(0)),
                    priceIn: isNewLedgerIn ? D(totalCost) : D((0, domain_1.dec)(0)),
                    priceOut: !isNewLedgerIn ? D(totalCost) : D((0, domain_1.dec)(0)),
                },
            });
            await this.recomputeNewLedgerRunningTotals(tx);
            // Update StockOldLedger rows and StockOldTypeBalance if applicable
            const oldLedgerRows = await tx.stockOldLedger.findMany({
                where: { movementId: id, deletedAt: null },
                orderBy: { sequence: 'asc' },
            });
            if (oldLedgerRows.length > 0) {
                // 1. Reverse existing oldLedgerRows from StockOldTypeBalance
                for (const r of oldLedgerRows) {
                    await this.adjustOldTypeBalance(tx, day.id, r.goldTypeId, {
                        inDelta: toDec(r.goldInG).neg(),
                        outDelta: toDec(r.goldOutG).neg(),
                        priceInDelta: toDec(r.priceIn).neg(),
                        priceOutDelta: toDec(r.priceOut).neg(),
                    });
                }
                // 2. Build new StockOldLedger entries
                const partnerLabel = movement.type === 'TRANSFER'
                    ? null
                    : (partner?.nameLo ?? movement.partner?.nameLo ?? oldLedgerRows[0].partnerLabel);
                const newOldEntries = [];
                if (movement.type === 'TRANSFER') {
                    const isInOld = movement.scope === 'NEW'; // NEW_TO_OLD puts gold IN to OLD
                    const gtId = dto.goldTypeId ??
                        parsedLines?.[0]?.goldTypeId ??
                        movement.lines[0]?.goldTypeId ??
                        oldLedgerRows[0].goldTypeId;
                    newOldEntries.push({
                        goldTypeId: gtId,
                        goldInG: isInOld ? totalGoldG : (0, domain_1.dec)(0),
                        goldOutG: !isInOld ? totalGoldG : (0, domain_1.dec)(0),
                        priceIn: isInOld ? totalCost : (0, domain_1.dec)(0),
                        priceOut: !isInOld ? totalCost : (0, domain_1.dec)(0),
                    });
                }
                else {
                    const effectiveLines = parsedLines
                        ? parsedLines.map((l) => ({
                            goldTypeId: dto.goldTypeId ?? l.goldTypeId ?? oldLedgerRows[0].goldTypeId,
                            goldG: l.goldG,
                            cost: l.goldG.mul(perG),
                        }))
                        : movement.lines.map((l) => ({
                            goldTypeId: dto.goldTypeId ?? l.goldTypeId ?? oldLedgerRows[0].goldTypeId,
                            goldG: toDec(l.goldG),
                            cost: toDec(l.goldG).mul(perG),
                        }));
                    for (const l of effectiveLines) {
                        if (!l.goldTypeId)
                            continue;
                        newOldEntries.push({
                            goldTypeId: l.goldTypeId,
                            goldInG: movement.type === 'IN' ? l.goldG : (0, domain_1.dec)(0),
                            goldOutG: movement.type !== 'IN' ? l.goldG : (0, domain_1.dec)(0),
                            priceIn: movement.type === 'IN' ? l.cost : (0, domain_1.dec)(0),
                            priceOut: movement.type !== 'IN' ? l.cost : (0, domain_1.dec)(0),
                        });
                    }
                }
                const now = new Date();
                const maxLen = Math.max(oldLedgerRows.length, newOldEntries.length);
                for (let i = 0; i < maxLen; i++) {
                    const existingRow = oldLedgerRows[i];
                    const entry = newOldEntries[i];
                    if (existingRow && entry) {
                        await tx.stockOldLedger.update({
                            where: { id: existingRow.id },
                            data: {
                                goldTypeId: entry.goldTypeId,
                                partnerLabel,
                                goldInG: D(entry.goldInG),
                                goldOutG: D(entry.goldOutG),
                                priceIn: D(entry.priceIn),
                                priceOut: D(entry.priceOut),
                            },
                        });
                    }
                    else if (existingRow && !entry) {
                        await tx.stockOldLedger.update({
                            where: { id: existingRow.id },
                            data: { deletedAt: now },
                        });
                    }
                    else if (!existingRow && entry) {
                        const baseRow = oldLedgerRows[0];
                        const lastSeq = await tx.stockOldLedger.findFirst({
                            where: { businessDate: baseRow.businessDate },
                            orderBy: { sequence: 'desc' },
                        });
                        await tx.stockOldLedger.create({
                            data: {
                                movementId: id,
                                goldTypeId: entry.goldTypeId,
                                businessDate: baseRow.businessDate,
                                partnerLabel,
                                typeLabel: baseRow.typeLabel,
                                goldInG: D(entry.goldInG),
                                goldOutG: D(entry.goldOutG),
                                priceIn: D(entry.priceIn),
                                priceOut: D(entry.priceOut),
                                weightG: D((0, domain_1.dec)(0)),
                                cost: D((0, domain_1.dec)(0)),
                                sequence: (lastSeq?.sequence ?? 0) + 1,
                                createdById: user.id,
                            },
                        });
                    }
                }
                // 3. Apply newOldEntries to StockOldTypeBalance
                for (const entry of newOldEntries) {
                    await this.adjustOldTypeBalance(tx, day.id, entry.goldTypeId, {
                        inDelta: entry.goldInG,
                        outDelta: entry.goldOutG,
                        priceInDelta: entry.priceIn,
                        priceOutDelta: entry.priceOut,
                    });
                }
                // 4. Recompute running totals in StockOldLedger
                await this.recomputeOldLedgerRunningTotals(tx);
            }
            // Update GoldApArLedger row if exists
            const aparRow = await tx.goldApArLedger.findFirst({
                where: { movementId: id, deletedAt: null },
            });
            if (aparRow) {
                const pId = partner?.id ?? movement.partnerId;
                if (pId) {
                    const effectiveExpectedReturnG = updated.expectedReturnG !== null ? toDec(updated.expectedReturnG) : null;
                    const aparWeight = effectiveExpectedReturnG ?? totalGoldG;
                    await tx.goldApArLedger.update({
                        where: { id: aparRow.id },
                        data: {
                            partnerId: pId,
                            goldInG: movement.type === 'IN' ? D(totalGoldG) : D((0, domain_1.dec)(0)),
                            goldOutG: movement.type !== 'IN' ? D(aparWeight) : D((0, domain_1.dec)(0)),
                            priceIn: movement.type === 'IN' ? D(totalCost) : D((0, domain_1.dec)(0)),
                            priceOut: movement.type !== 'IN' ? D(totalCost) : D((0, domain_1.dec)(0)),
                        },
                    });
                    await this.recomputeGoldApArRunningTotals(tx, pId, aparRow.side);
                }
            }
            // Update CashApArLedger row for labor fee if exists or create if needed
            const cashAparRow = await tx.cashApArLedger.findFirst({
                where: { refId: id, refType: 'LABOR_PAYABLE', deletedAt: null },
            });
            const cashPartnerId = partner?.id ?? movement.partnerId;
            if (cashAparRow) {
                if (laborFeeThb.gt(0)) {
                    await tx.cashApArLedger.update({
                        where: { id: cashAparRow.id },
                        data: {
                            partnerId: cashPartnerId ?? undefined,
                            amountIn: D(laborFeeThb),
                        },
                    });
                }
                else {
                    await tx.cashApArLedger.update({
                        where: { id: cashAparRow.id },
                        data: { deletedAt: new Date() },
                    });
                }
                await this.apar.recomputeCashRunningTotals(tx, cashAparRow.side, cashAparRow.currency, cashAparRow.partnerId);
                if (cashPartnerId && cashPartnerId !== cashAparRow.partnerId) {
                    await this.apar.recomputeCashRunningTotals(tx, cashAparRow.side, cashAparRow.currency, cashPartnerId);
                }
            }
            else if (movement.type === 'IN' && laborFeeThb.gt(0)) {
                await this.apar.postCash(tx, {
                    reason: 'LABOR_PAYABLE',
                    currency: 'THB',
                    amount: laborFeeThb,
                    refId: movement.id,
                    partnerId: cashPartnerId ?? undefined,
                    note: `ຄ່າແຮງຊ່າງ ${movement.code}`,
                    createdById: user.id,
                });
            }
            await this.audit.record({
                actorId: user.id,
                action: 'UPDATE',
                entity: 'StockMovement',
                entityId: id,
                before: {
                    partnerId: movement.partnerId,
                    totalGoldG: movement.totalGoldG.toFixed(),
                    totalCost: movement.totalCost.toFixed(),
                },
                after: {
                    partnerId: partner?.id ?? movement.partnerId,
                    totalGoldG: totalGoldG.toFixed(),
                    totalCost: totalCost.toFixed(),
                },
                summary: `ແກ້ໄຂການເຄື່ອນໄຫວສາງ ${movement.code} — ${totalGoldG.toFixed()} g`,
            }, tx);
            return updated;
        });
    }
    async deleteMovement(id, user) {
        const movement = await this.prisma.stockMovement.findFirst({
            where: { id, deletedAt: null },
            include: { lines: true, partner: true },
        });
        if (!movement)
            throw new common_1.NotFoundException('ບໍ່ພົບລາຍການເຄື່ອນໄຫວສາງ');
        const day = await this.businessDay.current();
        const now = new Date();
        return this.prisma.$transaction(async (tx) => {
            // 1. Reverse SKU balances if NEW scope or TRANSFER
            const isNewIn = movement.type === 'IN' || (movement.type === 'TRANSFER' && movement.scope === 'OLD');
            if ((movement.scope === 'NEW' || movement.type === 'TRANSFER') &&
                (movement.status === 'COMPLETED' || movement.status === 'APPROVED')) {
                if (isNewIn) {
                    for (const line of movement.lines) {
                        if (!line.goldSkuId)
                            continue;
                        const bal = await tx.stockNewSkuBalance.findUnique({
                            where: {
                                businessDayId_goldSkuId: { businessDayId: day.id, goldSkuId: line.goldSkuId },
                            },
                        });
                        if (bal) {
                            const inQty = Math.max(0, bal.inQty - line.quantity);
                            const balanceQty = bal.openingQty + inQty - bal.outQty;
                            if (balanceQty < 0) {
                                throw new common_1.BadRequestException('ບໍ່ສາມາດລຶບລາຍການນີ້ໄດ້ ເນື່ອງຈາກສິນຄ້າຖືກຕັດສະຕັອກອອກໄປແລ້ວ (ຍອດຄົງເຫຼືອຈະຕິດລົບ)');
                            }
                            const sku = await tx.goldSku.findUnique({ where: { id: line.goldSkuId } });
                            const totalWeightG = (0, domain_1.dec)(sku?.weightG ?? 0).mul(balanceQty);
                            await tx.stockNewSkuBalance.update({
                                where: { id: bal.id },
                                data: { inQty, balanceQty, totalWeightG: D(totalWeightG) },
                            });
                        }
                    }
                }
                else if (movement.type === 'OUT' || movement.type === 'TRANSFER') {
                    for (const line of movement.lines) {
                        if (!line.goldSkuId)
                            continue;
                        const bal = await tx.stockNewSkuBalance.findUnique({
                            where: {
                                businessDayId_goldSkuId: { businessDayId: day.id, goldSkuId: line.goldSkuId },
                            },
                        });
                        if (bal) {
                            const outQty = Math.max(0, bal.outQty - line.quantity);
                            const balanceQty = bal.openingQty + bal.inQty - outQty;
                            const sku = await tx.goldSku.findUnique({ where: { id: line.goldSkuId } });
                            const totalWeightG = (0, domain_1.dec)(sku?.weightG ?? 0).mul(balanceQty);
                            await tx.stockNewSkuBalance.update({
                                where: { id: bal.id },
                                data: { outQty, balanceQty, totalWeightG: D(totalWeightG) },
                            });
                        }
                    }
                }
            }
            // 2. Soft-delete movement
            const updated = await tx.stockMovement.update({
                where: { id },
                data: { deletedAt: now, deletedById: user.id },
            });
            // 3. Soft-delete StockNewLedger row
            await tx.stockNewLedger.updateMany({
                where: { movementId: id, deletedAt: null },
                data: { deletedAt: now },
            });
            await this.recomputeNewLedgerRunningTotals(tx);
            // 4. Reverse StockOldTypeBalance and soft-delete StockOldLedger rows
            const oldLedgerRows = await tx.stockOldLedger.findMany({
                where: { movementId: id, deletedAt: null },
            });
            for (const r of oldLedgerRows) {
                await this.adjustOldTypeBalance(tx, day.id, r.goldTypeId, {
                    inDelta: toDec(r.goldInG).neg(),
                    outDelta: toDec(r.goldOutG).neg(),
                    priceInDelta: toDec(r.priceIn).neg(),
                    priceOutDelta: toDec(r.priceOut).neg(),
                });
            }
            await tx.stockOldLedger.updateMany({
                where: { movementId: id, deletedAt: null },
                data: { deletedAt: now },
            });
            if (oldLedgerRows.length > 0) {
                await this.recomputeOldLedgerRunningTotals(tx);
            }
            // 5. Soft-delete GoldApArLedger row
            const aparRow = await tx.goldApArLedger.findFirst({
                where: { movementId: id, deletedAt: null },
            });
            await tx.goldApArLedger.updateMany({
                where: { movementId: id, deletedAt: null },
                data: { deletedAt: now },
            });
            if (movement.partnerId) {
                await this.recomputeGoldApArRunningTotals(tx, movement.partnerId, aparRow?.side ?? 'AP');
            }
            // 6. Soft-delete CashApArLedger row
            const cashAparRows = await tx.cashApArLedger.findMany({
                where: { refId: id, deletedAt: null },
                select: { side: true, currency: true, partnerId: true },
            });
            await tx.cashApArLedger.updateMany({
                where: { refId: id, deletedAt: null },
                data: { deletedAt: now },
            });
            const seenCashStreams = new Set();
            for (const cr of cashAparRows) {
                const key = `${cr.side}:${cr.currency}:${cr.partnerId ?? ''}`;
                if (seenCashStreams.has(key))
                    continue;
                seenCashStreams.add(key);
                await this.apar.recomputeCashRunningTotals(tx, cr.side, cr.currency, cr.partnerId);
            }
            await this.audit.record({
                actorId: user.id,
                action: 'DELETE',
                entity: 'StockMovement',
                entityId: id,
                before: { code: movement.code, totalGoldG: movement.totalGoldG.toFixed() },
                after: { deletedAt: now.toISOString() },
                summary: `ລຶບການເຄື່ອນໄຫວສາງ ${movement.code} — ${movement.totalGoldG.toFixed()} g`,
            }, tx);
            return updated;
        });
    }
    async updateSkuBalance(id, dto, user) {
        const balance = await this.prisma.stockNewSkuBalance.findUnique({
            where: { id },
            include: { goldSku: true },
        });
        if (!balance)
            throw new common_1.NotFoundException('ບໍ່ພົບຍອດ SKU');
        const newOpeningQty = dto.openingQty;
        const newBalanceQty = newOpeningQty + balance.inQty - balance.outQty;
        if (newBalanceQty < 0) {
            throw new common_1.BadRequestException('ບໍ່ສາມາດປັບຈຳນວນຕັ້ງຕົ້ນໄດ້ ເນື່ອງຈາກຍອດຄົງເຫຼືອຈະຕິດລົບ (ມີຍອດຈ່າຍອອກໄປແລ້ວ)');
        }
        const totalWeightG = (0, domain_1.dec)(balance.goldSku.weightG).mul(newBalanceQty);
        const updated = await this.prisma.stockNewSkuBalance.update({
            where: { id },
            data: {
                openingQty: newOpeningQty,
                balanceQty: newBalanceQty,
                totalWeightG: D(totalWeightG),
            },
        });
        await this.audit.record({
            actorId: user.id,
            action: 'UPDATE',
            entity: 'StockNewSkuBalance',
            entityId: id,
            before: { openingQty: balance.openingQty, balanceQty: balance.balanceQty },
            after: { openingQty: newOpeningQty, balanceQty: newBalanceQty },
            summary: `ແກ້ໄຂຈຳນວນຕັ້ງຕົ້ນ ${balance.goldSku.fullSkuName}: ${balance.openingQty} -> ${newOpeningQty}`,
        });
        return updated;
    }
    async updateOldTypeBalance(id, dto, user) {
        const balance = await this.prisma.stockOldTypeBalance.findUnique({
            where: { id },
            include: { goldType: true },
        });
        if (!balance)
            throw new common_1.NotFoundException('ບໍ່ພົບຍອດປະເພດຄຳ');
        const newOpeningWeightG = (0, domain_1.dec)(dto.openingWeightG);
        const newOpeningCost = (0, domain_1.dec)(dto.openingCost);
        if (newOpeningWeightG.lt(0) || newOpeningCost.lt(0)) {
            throw new common_1.BadRequestException('ຍອດຕັ້ງຕົ້ນຕ້ອງບໍ່ຕິດລົບ');
        }
        const inG = toDec(balance.inG);
        const outG = toDec(balance.outG);
        const priceIn = toDec(balance.priceIn);
        const priceOut = toDec(balance.priceOut);
        const newClosingWeightG = newOpeningWeightG.plus(inG).minus(outG);
        const newClosingCost = newOpeningCost.plus(priceIn).minus(priceOut);
        const updated = await this.prisma.stockOldTypeBalance.update({
            where: { id },
            data: {
                openingWeightG: D(newOpeningWeightG),
                openingCost: D(newOpeningCost),
                closingWeightG: D(newClosingWeightG),
                closingCost: D(newClosingCost),
            },
        });
        await this.audit.record({
            actorId: user.id,
            action: 'UPDATE',
            entity: 'StockOldTypeBalance',
            entityId: id,
            before: {
                openingWeightG: balance.openingWeightG.toFixed(),
                openingCost: balance.openingCost.toFixed(),
                closingWeightG: balance.closingWeightG.toFixed(),
                closingCost: balance.closingCost.toFixed(),
            },
            after: {
                openingWeightG: newOpeningWeightG.toFixed(),
                openingCost: newOpeningCost.toFixed(),
                closingWeightG: newClosingWeightG.toFixed(),
                closingCost: newClosingCost.toFixed(),
            },
            summary: `ແກ້ໄຂຍອດຕັ້ງຕົ້ນ ${balance.goldType.nameLo}: ${balance.openingWeightG.toFixed()} g -> ${newOpeningWeightG.toFixed()} g`,
        });
        return updated;
    }
    async updateOldHistoryRow(id, dto, user) {
        const row = await this.prisma.stockOldLedger.findFirst({
            where: { id, deletedAt: null },
            include: { goldType: true },
        });
        if (!row)
            throw new common_1.NotFoundException('ບໍ່ພົບລາຍການປະຫວັດສາງຄຳເກົ່າ');
        if (row.typeLabel.startsWith('Buyback') ||
            row.typeLabel.startsWith('Exchange') ||
            row.typeLabel.startsWith('Handover') ||
            row.typeLabel.startsWith('ມອບຄຳ')) {
            throw new common_1.BadRequestException(`ບໍ່ສາມາດແກ້ໄຂລາຍການທີ່ສ້າງຈາກລະບົບ ${row.typeLabel.split(' ')[0]} ໂດຍກົງໄດ້ — ກະລຸນາຈັດການຜ່ານລະບົບຕົ້ນທາງ`);
        }
        const rowDay = await this.prisma.businessDay.findFirst({
            where: { date: row.businessDate },
        });
        const day = rowDay ?? (await this.businessDay.current());
        const isIn = toDec(row.goldInG).gt(0) || toDec(row.goldOutG).eq(0);
        const newWeight = dto.weightG !== undefined ? (0, domain_1.dec)(dto.weightG) : isIn ? toDec(row.goldInG) : toDec(row.goldOutG);
        if (newWeight.lte(0))
            throw new common_1.BadRequestException('ນ້ຳໜັກຕ້ອງໃຫຍ່ກວ່າ 0');
        const newCost = dto.totalCost !== undefined ? (0, domain_1.dec)(dto.totalCost) : isIn ? toDec(row.priceIn) : toDec(row.priceOut);
        const nextGoldTypeId = dto.goldTypeId ?? row.goldTypeId;
        return this.prisma.$transaction(async (tx) => {
            await this.adjustOldTypeBalance(tx, day.id, row.goldTypeId, {
                inDelta: toDec(row.goldInG).neg(),
                outDelta: toDec(row.goldOutG).neg(),
                priceInDelta: toDec(row.priceIn).neg(),
                priceOutDelta: toDec(row.priceOut).neg(),
            });
            const updated = await tx.stockOldLedger.update({
                where: { id },
                data: {
                    goldTypeId: nextGoldTypeId,
                    partnerLabel: dto.partnerLabel !== undefined ? dto.partnerLabel : row.partnerLabel,
                    goldInG: isIn ? D(newWeight) : D((0, domain_1.dec)(0)),
                    goldOutG: !isIn ? D(newWeight) : D((0, domain_1.dec)(0)),
                    priceIn: isIn ? D(newCost) : D((0, domain_1.dec)(0)),
                    priceOut: !isIn ? D(newCost) : D((0, domain_1.dec)(0)),
                },
            });
            await this.adjustOldTypeBalance(tx, day.id, nextGoldTypeId, {
                inDelta: isIn ? newWeight : (0, domain_1.dec)(0),
                outDelta: !isIn ? newWeight : (0, domain_1.dec)(0),
                priceInDelta: isIn ? newCost : (0, domain_1.dec)(0),
                priceOutDelta: !isIn ? newCost : (0, domain_1.dec)(0),
            });
            await this.recomputeOldLedgerRunningTotals(tx);
            await this.audit.record({
                actorId: user.id,
                action: 'UPDATE',
                entity: 'StockOldLedger',
                entityId: id,
                before: {
                    goldTypeId: row.goldTypeId,
                    goldInG: row.goldInG.toFixed(),
                    goldOutG: row.goldOutG.toFixed(),
                    priceIn: row.priceIn.toFixed(),
                    priceOut: row.priceOut.toFixed(),
                },
                after: {
                    goldTypeId: nextGoldTypeId,
                    weightG: newWeight.toFixed(),
                    cost: newCost.toFixed(),
                },
                summary: `ແກ້ໄຂປະຫວັດສາງຄຳເກົ່າ ${row.typeLabel} — ${newWeight.toFixed()} g`,
            }, tx);
            return updated;
        });
    }
    async deleteOldHistoryRow(id, user) {
        const row = await this.prisma.stockOldLedger.findFirst({
            where: { id, deletedAt: null },
        });
        if (!row)
            throw new common_1.NotFoundException('ບໍ່ພົບລາຍການປະຫວັດສາງຄຳເກົ່າ');
        if (row.movementId) {
            return this.deleteMovement(row.movementId, user);
        }
        if (row.typeLabel.startsWith('Buyback') ||
            row.typeLabel.startsWith('Exchange') ||
            row.typeLabel.startsWith('Handover') ||
            row.typeLabel.startsWith('ມອບຄຳ')) {
            throw new common_1.BadRequestException(`ບໍ່ສາມາດລຶບລາຍການທີ່ສ້າງຈາກລະບົບ ${row.typeLabel.split(' ')[0]} ໂດຍກົງໄດ້ — ກະລຸນາຈັດການຜ່ານລະບົບຕົ້ນທາງ`);
        }
        const rowDay = await this.prisma.businessDay.findFirst({
            where: { date: row.businessDate },
        });
        const day = rowDay ?? (await this.businessDay.current());
        const now = new Date();
        return this.prisma.$transaction(async (tx) => {
            await this.adjustOldTypeBalance(tx, day.id, row.goldTypeId, {
                inDelta: toDec(row.goldInG).neg(),
                outDelta: toDec(row.goldOutG).neg(),
                priceInDelta: toDec(row.priceIn).neg(),
                priceOutDelta: toDec(row.priceOut).neg(),
            });
            const updated = await tx.stockOldLedger.update({
                where: { id },
                data: { deletedAt: now },
            });
            await this.recomputeOldLedgerRunningTotals(tx);
            await this.audit.record({
                actorId: user.id,
                action: 'DELETE',
                entity: 'StockOldLedger',
                entityId: id,
                before: { typeLabel: row.typeLabel, goldInG: row.goldInG.toFixed(), goldOutG: row.goldOutG.toFixed() },
                after: { deletedAt: now.toISOString() },
                summary: `ລຶບປະຫວັດສາງຄຳເກົ່າ ${row.typeLabel}`,
            }, tx);
            return updated;
        });
    }
    async adjustOldTypeBalance(tx, businessDayId, goldTypeId, deltas) {
        const key = {
            businessDayId_goldTypeId: { businessDayId, goldTypeId },
        };
        const existing = await tx.stockOldTypeBalance.findUnique({ where: key });
        let openingWeightG = toDec(existing?.openingWeightG);
        let openingCost = toDec(existing?.openingCost);
        if (!existing) {
            const latestPrev = await tx.stockOldTypeBalance.findFirst({
                where: { goldTypeId, businessDayId: { not: businessDayId } },
                orderBy: [{ businessDay: { date: 'desc' } }, { updatedAt: 'desc' }],
            });
            if (latestPrev) {
                openingWeightG = toDec(latestPrev.closingWeightG);
                openingCost = toDec(latestPrev.closingCost);
            }
        }
        const inG = toDec(existing?.inG).plus(deltas.inDelta);
        const outG = toDec(existing?.outG).plus(deltas.outDelta);
        const priceIn = toDec(existing?.priceIn).plus(deltas.priceInDelta);
        const priceOut = toDec(existing?.priceOut).plus(deltas.priceOutDelta);
        const clampedInG = inG.lt(0) ? (0, domain_1.dec)(0) : inG;
        const clampedOutG = outG.lt(0) ? (0, domain_1.dec)(0) : outG;
        const clampedPriceIn = priceIn.lt(0) ? (0, domain_1.dec)(0) : priceIn;
        const clampedPriceOut = priceOut.lt(0) ? (0, domain_1.dec)(0) : priceOut;
        const data = {
            inG: D(clampedInG),
            outG: D(clampedOutG),
            priceIn: D(clampedPriceIn),
            priceOut: D(clampedPriceOut),
            closingWeightG: D(openingWeightG.plus(clampedInG).minus(clampedOutG)),
            closingCost: D(openingCost.plus(clampedPriceIn).minus(clampedPriceOut)),
        };
        await tx.stockOldTypeBalance.upsert({
            where: key,
            update: data,
            create: {
                businessDayId,
                goldTypeId,
                openingWeightG: D(openingWeightG),
                openingCost: D(openingCost),
                ...data,
            },
        });
    }
    async recomputeNewLedgerRunningTotals(tx) {
        await tx.$executeRaw `
      WITH calculated AS (
        SELECT 
          id,
          SUM("goldInG" - "goldOutG") OVER (
            ORDER BY "businessDate" ASC, sequence ASC
          ) AS new_weight_g,
          SUM("priceIn" - "priceOut") OVER (
            ORDER BY "businessDate" ASC, sequence ASC
          ) AS new_cost
        FROM stock_new_ledger
        WHERE "deletedAt" IS NULL
      )
      UPDATE stock_new_ledger l
      SET 
        "weightG" = c.new_weight_g,
        cost = c.new_cost
      FROM calculated c
      WHERE l.id = c.id
        AND (l."weightG" != c.new_weight_g OR l.cost != c.new_cost);
    `;
    }
    async recomputeOldLedgerRunningTotals(tx) {
        await tx.$executeRaw `
      WITH calculated AS (
        SELECT 
          id,
          SUM("goldInG" - "goldOutG") OVER (
            ORDER BY "businessDate" ASC, sequence ASC
          ) AS new_weight_g,
          SUM("priceIn" - "priceOut") OVER (
            ORDER BY "businessDate" ASC, sequence ASC
          ) AS new_cost
        FROM stock_old_ledger
        WHERE "deletedAt" IS NULL
      )
      UPDATE stock_old_ledger l
      SET 
        "weightG" = c.new_weight_g,
        cost = c.new_cost
      FROM calculated c
      WHERE l.id = c.id
        AND (l."weightG" != c.new_weight_g OR l.cost != c.new_cost);
    `;
    }
    async recomputeGoldApArRunningTotals(tx, partnerId, side) {
        const rows = await tx.goldApArLedger.findMany({
            where: { partnerId, side, deletedAt: null },
            orderBy: [{ businessDate: 'asc' }, { sequence: 'asc' }],
        });
        let runningWeight = (0, domain_1.dec)(0);
        let runningCost = (0, domain_1.dec)(0);
        for (const row of rows) {
            runningWeight = runningWeight.plus(toDec(row.goldInG)).minus(toDec(row.goldOutG));
            runningCost = runningCost.plus(toDec(row.priceIn)).minus(toDec(row.priceOut));
            await tx.goldApArLedger.update({
                where: { id: row.id },
                data: {
                    weightG: D(runningWeight),
                    cost: D(runningCost),
                },
            });
        }
    }
};
exports.StockService = StockService;
exports.StockService = StockService = __decorate([
    (0, common_1.Injectable)(),
    __metadata("design:paramtypes", [prisma_service_1.PrismaService,
        audit_service_1.AuditService,
        approval_service_1.ApprovalService,
        business_day_service_1.BusinessDayService,
        stock_ledger_service_1.StockLedgerService,
        apar_posting_service_1.ApArPostingService,
        notifications_service_1.NotificationsService,
        history_range_service_1.HistoryRangeService])
], StockService);
//# sourceMappingURL=stock.service.js.map