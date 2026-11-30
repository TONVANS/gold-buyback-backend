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
exports.CatalogService = void 0;
const common_1 = require("@nestjs/common");
const prisma_service_1 = require("../../prisma/prisma.service");
const audit_service_1 = require("../../common/services/audit.service");
const code_generator_service_1 = require("../../common/services/code-generator.service");
/**
 * ແຖວທີ່ເຄື່ອງຄິດໄລ່ຊອກດ້ວຍ `code` — ຊື່ແກ້ໄດ້ ແຕ່ລຶບ ຫຼື ປິດບໍ່ໄດ້.
 *
 * ລາຄາຊື້ຄືນ ແລະ ການປ່ຽນ ແຍກສາຂາຕາມ code (`KIND_BY_CODE` ຢູ່ buyback ແລະ
 * exchange), ແລະ ສາງຊອກ `CASHIER` / `FACTORY` ໂດຍກົງ. ລຶບແຖວໃດໜຶ່ງ =
 * ສາຂານັ້ນຫາຍໄປ ໂດຍບໍ່ມີຂໍ້ຄວາມເຕືອນ, ແລະ ສ້າງຊື່ດຽວກັນຄືນໃໝ່ຈະໄດ້ code
 * ໃໝ່ (GT-0xx) ທີ່ບໍ່ມີສາຂາ — ຜົນຄື "ປະເພດຄຳ ... ບໍ່ຮອງຮັບການຊື້ຄືນ".
 */
const SYSTEM_GOLD_TYPE_CODES = ['GOOD', 'HUMP', 'BAR', 'BOILED', 'TO_CASH', 'FREE_SWAP'];
const SYSTEM_PARTNER_CODES = ['CASHIER', 'FACTORY'];
/**
 * Simple reference data shared across the whole system:
 * ປະເພດຄຳ (§3.5), ລາຍການຄຳ (§3.5), ຕູ້ເຄື່ອງ (§3.7),
 * ແຫຼ່ງຮັບເຂົ້າ/ສົ່ງອອກ (§3.7) and bank accounts.
 *
 * All five behave identically — list, create, rename, soft-delete — so they
 * share one service rather than five near-copies.
 */
let CatalogService = class CatalogService {
    prisma;
    audit;
    codes;
    constructor(prisma, audit, codes) {
        this.prisma = prisma;
        this.audit = audit;
        this.codes = codes;
    }
    /**
     * Refuse a delete that would orphan history.
     *
     * Reference data is pointed at by ledgers and receipts that must stay
     * readable years later, so "ລົບ" here means retiring a row nothing has
     * used yet. Anything already in use is deactivated instead, which keeps it
     * out of the pickers without breaking the rows that name it.
     */
    async assertUnused(labelLo, counts) {
        const used = [];
        for (const [what, pending] of counts) {
            if ((await pending) > 0)
                used.push(what);
        }
        if (used.length > 0) {
            throw new common_1.BadRequestException(`ລຶບ${labelLo}ນີ້ບໍ່ໄດ້ — ຖືກໃຊ້ຢູ່ໃນ ${used.join(', ')}. ປິດການນຳໃຊ້ແທນ.`);
        }
    }
    /**
     * ແຖວລະບົບ: ປະຕິເສດການລຶບ ແລະ ການປິດການນຳໃຊ້.
     *
     * ອັນນີ້ມາກ່ອນ `assertUnused` ເພາະຕອນຕິດຕັ້ງໃໝ່ຍັງບໍ່ມີທຸລະກຳໃດອ້າງອີງ
     * ເລີຍ — ການກວດການອ້າງອີງຈຶ່ງຜ່ານ ແລະ ແຖວສຳຄັນສຸດຖືກລຶບໄດ້ງ່າຍທີ່ສຸດ
     * ຕອນທີ່ຮ້ານຍັງບໍ່ໄດ້ເລີ່ມໃຊ້.
     */
    assertNotSystemRow(labelLo, code, systemCodes) {
        if (systemCodes.includes(code)) {
            throw new common_1.BadRequestException(`${labelLo} "${code}" ເປັນແຖວລະບົບ — ລຶບ ຫຼື ປິດການນຳໃຊ້ບໍ່ໄດ້. ແກ້ໄດ້ແຕ່ຊື່.`);
        }
    }
    /**
     * ຊື່ຊ້ຳກັນໃນລາຍການເລືອກ = ພະນັກງານເລືອກຜິດແຖວ ແລ້ວຍອດໄປຜິດບ່ອນ.
     *
     * ກວດສະເພາະແຖວທີ່ຍັງບໍ່ຖືກລຶບ: ຊື່ທີ່ເຄີຍລຶບໄປແລ້ວ ເອົາມາໃຊ້ຄືນໄດ້.
     */
    async assertNameFree(model, nameLo, labelLo) {
        const existing = await model.findFirst({
            where: { nameLo: { equals: nameLo.trim(), mode: 'insensitive' }, deletedAt: null },
            select: { id: true },
        });
        if (existing)
            throw new common_1.ConflictException(`${labelLo} "${nameLo.trim()}" ມີຢູ່ແລ້ວ`);
    }
    // --- ປະເພດຄຳ -------------------------------------------------------------
    /**
     * `withActor` ແປະຊື່ຜູ້ບັນທຶກໃສ່ແຕ່ລະແຖວ — ເປີດໃຊ້ແຕ່ໜ້າ Admin ທີ່ສະແດງ
     * ຕາຕະລາງ, ບໍ່ແມ່ນ dropdown ທົ່ວລະບົບ ເພື່ອບໍ່ໃຫ້ມີ query ເພີ່ມທຸກບ່ອນ.
     */
    async listGoldTypes(stockOnly = false, withActor = false) {
        const rows = await this.prisma.goldType.findMany({
            where: { deletedAt: null, isActive: true, ...(stockOnly ? { isStockType: true } : {}) },
            orderBy: { sortOrder: 'asc' },
        });
        return withActor ? this.audit.withCreatorsFromAudit('GoldType', rows) : rows;
    }
    async createGoldType(data, actorId) {
        await this.assertNameFree(this.prisma.goldType, data.nameLo, 'ປະເພດຄຳ');
        const max = await this.prisma.goldType.aggregate({ _max: { sortOrder: true } });
        const code = await this.codes.nextFor('GOLD_TYPE', this.prisma.goldType);
        const created = await this.prisma.goldType.create({
            data: {
                code,
                nameLo: data.nameLo.trim(),
                isStockType: data.isStockType ?? false,
                sortOrder: (max._max.sortOrder ?? 0) + 1,
            },
        });
        await this.audit.record({
            actorId, action: 'CREATE', entity: 'GoldType', entityId: created.id,
            after: created, summary: `ເພີ່ມປະເພດຄຳ ${created.nameLo}`,
        });
        return created;
    }
    // --- ລາຍການຄຳ -----------------------------------------------------------
    async listGoldItems(withActor = false) {
        const rows = await this.prisma.goldItem.findMany({
            where: { deletedAt: null, isActive: true },
            orderBy: { sortOrder: 'asc' },
        });
        return withActor ? this.audit.withCreatorsFromAudit('GoldItem', rows) : rows;
    }
    async createGoldItem(data, actorId) {
        await this.assertNameFree(this.prisma.goldItem, data.nameLo, 'ລາຍການຄຳ');
        const max = await this.prisma.goldItem.aggregate({ _max: { sortOrder: true } });
        const code = await this.codes.nextFor('GOLD_ITEM', this.prisma.goldItem);
        const created = await this.prisma.goldItem.create({
            data: {
                code,
                nameLo: data.nameLo.trim(),
                sortOrder: (max._max.sortOrder ?? 0) + 1,
            },
        });
        await this.audit.record({
            actorId, action: 'CREATE', entity: 'GoldItem', entityId: created.id,
            after: created, summary: `ເພີ່ມລາຍການຄຳ ${created.nameLo}`,
        });
        return created;
    }
    // --- ຕູ້ເຄື່ອງ -------------------------------------------------------------
    async listCabinets(withActor = false) {
        const rows = await this.prisma.cabinet.findMany({
            where: { deletedAt: null, isActive: true },
            orderBy: { code: 'asc' },
        });
        return withActor ? this.audit.withCreatorsFromAudit('Cabinet', rows) : rows;
    }
    async createCabinet(data, actorId) {
        await this.assertNameFree(this.prisma.cabinet, data.nameLo, 'ຕູ້ເຄື່ອງ');
        const code = await this.codes.nextFor('CABINET', this.prisma.cabinet);
        const created = await this.prisma.cabinet.create({
            data: { code, nameLo: data.nameLo.trim() },
        });
        await this.audit.record({
            actorId, action: 'CREATE', entity: 'Cabinet', entityId: created.id,
            after: created, summary: `ເພີ່ມຕູ້ເຄື່ອງ ${created.nameLo}`,
        });
        return created;
    }
    /**
     * ຕູ້ເຄື່ອງ detail — the View button lists the gold currently assigned to a
     * cabinet with its total weight (TOR §3.7).
     */
    /**
     * ລາຍການຄຳໃນຕູ້ເຄື່ອງ.
     *
     * range ກອງຕາມວັນທີທີ່ຄຳເຂົ້າຕູ້ (ວັນທີຂອງລາຍການປ່ຽນ). ຕ້ອງເປັນທາງເລືອກ
     * ບໍ່ແມ່ນຄ່າເລີ່ມຕົ້ນ: ການກວດກ່ອນລຶບຕູ້ ຕ້ອງເຫັນຄຳທັງໝົດ ບໍ່ແມ່ນສະເພາະມື້ນີ້
     * — ບໍ່ດັ່ງນັ້ນ ຕູ້ທີ່ມີຄຳເກົ່າຢູ່ ຈະຖືກລຶບໄດ້.
     */
    async cabinetContents(id, range) {
        const cabinet = await this.prisma.cabinet.findFirst({ where: { id, deletedAt: null } });
        if (!cabinet)
            throw new common_1.NotFoundException('ບໍ່ພົບຕູ້ເຄື່ອງ');
        const lines = await this.prisma.exchangeNewLine.findMany({
            where: {
                cabinetId: id,
                ...(range ? { exchange: { createdAt: range } } : {}),
            },
            include: { goldSku: true, exchange: { select: { code: true, createdAt: true } } },
            orderBy: { exchange: { createdAt: 'desc' } },
        });
        const totalWeightG = lines.reduce((sum, l) => sum + Number(l.weightG) * l.quantity, 0);
        return { cabinet, lines, totalWeightG: totalWeightG.toFixed(4) };
    }
    // --- ແຫຼ່ງຮັບເຂົ້າ / ແຫຼ່ງສົ່ງອອກ -------------------------------------------
    async listPartners(direction, withActor = false, tracksCashApAr) {
        const rows = await this.prisma.partnerSource.findMany({
            where: {
                deletedAt: null,
                isActive: true,
                ...(direction ? { direction: { in: [direction, 'BOTH'] } } : {}),
                ...(tracksCashApAr !== undefined ? { tracksCashApAr } : {}),
            },
            orderBy: { sortOrder: 'asc' },
        });
        return withActor ? this.audit.withCreatorsFromAudit('PartnerSource', rows) : rows;
    }
    async createPartner(data, actorId) {
        await this.assertNameFree(this.prisma.partnerSource, data.nameLo, 'ແຫຼ່ງ');
        const max = await this.prisma.partnerSource.aggregate({ _max: { sortOrder: true } });
        const code = await this.codes.nextFor('PARTNER', this.prisma.partnerSource);
        const created = await this.prisma.partnerSource.create({
            data: {
                code,
                nameLo: data.nameLo.trim(),
                direction: data.direction,
                type: data.type ?? 'INTERNAL',
                tracksGoldApAr: data.tracksGoldApAr ?? false,
                tracksCashApAr: data.tracksCashApAr ?? false,
                sortOrder: (max._max.sortOrder ?? 0) + 1,
            },
        });
        await this.audit.record({
            actorId, action: 'CREATE', entity: 'PartnerSource', entityId: created.id,
            after: created, summary: `ເພີ່ມແຫຼ່ງ ${created.nameLo}`,
        });
        return created;
    }
    // --- ທະນາຄານ -------------------------------------------------------------
    async listBankAccounts(withActor = false) {
        const rows = await this.prisma.bankAccount.findMany({
            where: { isActive: true },
            orderBy: { sortOrder: 'asc' },
        });
        return withActor ? this.audit.withCreatorsFromAudit('BankAccount', rows) : rows;
    }
    // --- ສັງກັດ / ສາຂາ --------------------------------------------------------
    async assertBranchNameFree(nameLo, excludeId) {
        const trimmed = nameLo.trim();
        if (!trimmed)
            throw new common_1.BadRequestException('ກະລຸນາປ້ອນຊື່ສັງກັດ / ສາຂາ');
        const existing = await this.prisma.branch.findFirst({
            where: {
                ...(excludeId ? { id: { not: excludeId } } : {}),
                nameLo: { equals: trimmed, mode: 'insensitive' },
                deletedAt: null,
            },
            select: { id: true },
        });
        if (existing)
            throw new common_1.ConflictException(`ສັງກັດ / ສາຂາ "${trimmed}" ມີຢູ່ແລ້ວ`);
    }
    async resolveBranchId(branchId, requireActive = true) {
        const trimmed = branchId?.trim();
        if (!trimmed)
            return null;
        const branch = await this.prisma.branch.findFirst({
            where: { id: trimmed, deletedAt: null, ...(requireActive ? { isActive: true } : {}) },
            select: { id: true },
        });
        if (!branch)
            throw new common_1.BadRequestException('ບໍ່ພົບສັງກັດ / ສາຂາທີ່ເລືອກ');
        return branch.id;
    }
    async listBranches(withActor = false, includeInactive = false) {
        const rows = await this.prisma.branch.findMany({
            where: { deletedAt: null, ...(includeInactive ? {} : { isActive: true }) },
            include: {
                _count: { select: { employees: { where: { deletedAt: null } } } },
            },
            orderBy: [{ isActive: 'desc' }, { code: 'asc' }],
        });
        return withActor ? this.audit.withCreatorsFromAudit('Branch', rows) : rows;
    }
    async createBranch(data, actorId) {
        await this.assertBranchNameFree(data.nameLo);
        const code = await this.codes.nextFor('BRANCH', this.prisma.branch);
        const created = await this.prisma.branch.create({
            data: { code, nameLo: data.nameLo.trim() },
        });
        await this.audit.record({
            actorId,
            action: 'CREATE',
            entity: 'Branch',
            entityId: created.id,
            after: created,
            summary: `ເພີ່ມສັງກັດ/ສາຂາ ${created.nameLo}`,
        });
        return created;
    }
    async updateBranch(id, data, actorId) {
        const before = await this.prisma.branch.findFirst({ where: { id, deletedAt: null } });
        if (!before)
            throw new common_1.NotFoundException('ບໍ່ພົບສັງກັດ / ສາຂາ');
        if (data.nameLo !== undefined) {
            await this.assertBranchNameFree(data.nameLo, id);
        }
        const after = await this.prisma.branch.update({
            where: { id },
            data: {
                ...(data.nameLo !== undefined ? { nameLo: data.nameLo.trim() } : {}),
                ...(data.isActive !== undefined ? { isActive: data.isActive } : {}),
            },
        });
        await this.audit.record({
            actorId,
            action: 'UPDATE',
            entity: 'Branch',
            entityId: id,
            before,
            after,
            summary: `ແກ້ໄຂສັງກັດ/ສາຂາ ${after.nameLo}`,
        });
        return after;
    }
    async deleteBranch(id, actorId) {
        const before = await this.prisma.branch.findFirst({ where: { id, deletedAt: null } });
        if (!before)
            throw new common_1.NotFoundException('ບໍ່ພົບສັງກັດ / ສາຂາ');
        await this.assertUnused('ສັງກັດ/ສາຂາ', [
            ['ພະນັກງານ', this.prisma.employee.count({ where: { branchId: id, deletedAt: null } })],
        ]);
        const after = await this.prisma.branch.update({
            where: { id },
            data: { deletedAt: new Date(), isActive: false },
        });
        await this.audit.record({
            actorId,
            action: 'DELETE',
            entity: 'Branch',
            entityId: id,
            before,
            after,
            summary: `ລຶບສັງກັດ/ສາຂາ ${before.nameLo}`,
        });
        return after;
    }
    // --- ພະນັກງານ -------------------------------------------------------------
    async assertEmployeeNameFree(fullName, excludeId) {
        const trimmed = fullName.trim();
        if (!trimmed)
            throw new common_1.BadRequestException('ກະລຸນາປ້ອນຊື່ພະນັກງານ');
        const existing = await this.prisma.employee.findFirst({
            where: {
                ...(excludeId ? { id: { not: excludeId } } : {}),
                fullName: { equals: trimmed, mode: 'insensitive' },
                deletedAt: null,
            },
            select: { id: true },
        });
        if (existing)
            throw new common_1.ConflictException(`ພະນັກງານ "${trimmed}" ມີຢູ່ແລ້ວ`);
    }
    async listEmployees(withActor = false, includeInactive = false) {
        const rows = await this.prisma.employee.findMany({
            where: { deletedAt: null, ...(includeInactive ? {} : { isActive: true }) },
            include: {
                branch: { select: { id: true, code: true, nameLo: true, isActive: true } },
            },
            orderBy: [{ isActive: 'desc' }, { code: 'asc' }],
        });
        return withActor ? this.audit.withCreatorsFromAudit('Employee', rows) : rows;
    }
    async createEmployee(data, actorId) {
        await this.assertEmployeeNameFree(data.fullName);
        const branchId = await this.resolveBranchId(data.branchId, true);
        const code = await this.codes.nextFor('EMPLOYEE', this.prisma.employee);
        const created = await this.prisma.employee.create({
            data: {
                code,
                fullName: data.fullName.trim(),
                phone: data.phone?.trim() || null,
                position: data.position?.trim() || null,
                branchId,
            },
            include: {
                branch: { select: { id: true, code: true, nameLo: true, isActive: true } },
            },
        });
        await this.audit.record({
            actorId,
            action: 'CREATE',
            entity: 'Employee',
            entityId: created.id,
            after: created,
            summary: `ເພີ່ມພະນັກງານ ${created.fullName}`,
        });
        return created;
    }
    async updateEmployee(id, data, actorId) {
        const before = await this.prisma.employee.findFirst({ where: { id, deletedAt: null } });
        if (!before)
            throw new common_1.NotFoundException('ບໍ່ພົບຂໍ້ມູນພະນັກງານ');
        if (data.fullName !== undefined) {
            await this.assertEmployeeNameFree(data.fullName, id);
        }
        const nextBranchId = data.branchId !== undefined
            ? await this.resolveBranchId(data.branchId, data.branchId !== before.branchId)
            : undefined;
        const after = await this.prisma.employee.update({
            where: { id },
            data: {
                ...(data.fullName !== undefined ? { fullName: data.fullName.trim() } : {}),
                ...(data.phone !== undefined ? { phone: data.phone.trim() || null } : {}),
                ...(data.position !== undefined ? { position: data.position.trim() || null } : {}),
                ...(nextBranchId !== undefined ? { branchId: nextBranchId } : {}),
                ...(data.isActive !== undefined ? { isActive: data.isActive } : {}),
            },
            include: {
                branch: { select: { id: true, code: true, nameLo: true, isActive: true } },
            },
        });
        await this.audit.record({
            actorId,
            action: 'UPDATE',
            entity: 'Employee',
            entityId: id,
            before,
            after,
            summary: `ແກ້ໄຂພະນັກງານ ${after.fullName}`,
        });
        return after;
    }
    async deleteEmployee(id, actorId) {
        const before = await this.prisma.employee.findFirst({ where: { id, deletedAt: null } });
        if (!before)
            throw new common_1.NotFoundException('ບໍ່ພົບຂໍ້ມູນພະນັກງານ');
        const after = await this.prisma.employee.update({
            where: { id },
            data: { deletedAt: new Date(), isActive: false },
        });
        await this.audit.record({
            actorId,
            action: 'DELETE',
            entity: 'Employee',
            entityId: id,
            before,
            after,
            summary: `ລຶບພະນັກງານ ${before.fullName}`,
        });
        return after;
    }
    // --- ແກ້ໄຂ / ລຶບ ----------------------------------------------------------
    async updateGoldType(id, data, actorId) {
        const before = await this.prisma.goldType.findFirst({ where: { id, deletedAt: null } });
        if (!before)
            throw new common_1.NotFoundException('ບໍ່ພົບປະເພດຄຳ');
        if (data.isActive === false) {
            this.assertNotSystemRow('ປະເພດຄຳ', before.code, SYSTEM_GOLD_TYPE_CODES);
        }
        const after = await this.prisma.goldType.update({
            where: { id },
            data: {
                ...(data.nameLo !== undefined ? { nameLo: data.nameLo.trim() } : {}),
                ...(data.isStockType !== undefined ? { isStockType: data.isStockType } : {}),
                ...(data.isActive !== undefined ? { isActive: data.isActive } : {}),
            },
        });
        await this.audit.record({
            actorId, action: 'UPDATE', entity: 'GoldType', entityId: id,
            before, after, summary: `ແກ້ໄຂປະເພດຄຳ ${after.nameLo}`,
        });
        return after;
    }
    async deleteGoldType(id, actorId) {
        const before = await this.prisma.goldType.findFirst({ where: { id, deletedAt: null } });
        if (!before)
            throw new common_1.NotFoundException('ບໍ່ພົບປະເພດຄຳ');
        this.assertNotSystemRow('ປະເພດຄຳ', before.code, SYSTEM_GOLD_TYPE_CODES);
        /*
         * ແຖວບິນ (`BuybackLine`) ແລະ ຍອດລາຍມື້ (`StockOldTypeBalance`) ຕ້ອງນັບນຳ:
         * ບິນໜຶ່ງມີຫຼາຍແຖວຕ່າງປະເພດຄຳກັນໄດ້, ສະນັ້ນຫົວບິນຢ່າງດຽວບໍ່ພໍ — ປະເພດຄຳ
         * ທີ່ປາກົດແຕ່ໃນແຖວທີ 2 ຈະຜ່ານການກວດແລ້ວປະໃຫ້ແຖວນັ້ນຊີ້ແຖວທີ່ຖືກລຶບ.
         */
        await this.assertUnused('ປະເພດຄຳ', [
            ['Buyback', this.prisma.buyback.count({ where: { goldTypeId: id } })],
            ['ແຖວບິນ Buyback', this.prisma.buybackLine.count({ where: { goldTypeId: id } })],
            ['ລາຍການປ່ຽນ', this.prisma.exchangeOldLine.count({ where: { goldTypeId: id } })],
            ['Stock (OLD)', this.prisma.stockOldLedger.count({ where: { goldTypeId: id } })],
            ['ຍອດ Stock (OLD)', this.prisma.stockOldTypeBalance.count({ where: { goldTypeId: id } })],
            ['ມອບຄຳ', this.prisma.goldHandover.count({ where: { goldTypeId: id } })],
            ['ລາຍການເຄື່ອນໄຫວສາງ', this.prisma.stockMovementLine.count({ where: { goldTypeId: id } })],
        ]);
        const after = await this.prisma.goldType.update({
            where: { id },
            data: { deletedAt: new Date(), isActive: false },
        });
        await this.audit.record({
            actorId, action: 'DELETE', entity: 'GoldType', entityId: id,
            before, after, summary: `ລຶບປະເພດຄຳ ${before.nameLo}`,
        });
        return after;
    }
    async updateGoldItem(id, data, actorId) {
        const before = await this.prisma.goldItem.findFirst({ where: { id, deletedAt: null } });
        if (!before)
            throw new common_1.NotFoundException('ບໍ່ພົບລາຍການຄຳ');
        const after = await this.prisma.goldItem.update({
            where: { id },
            data: {
                ...(data.nameLo !== undefined ? { nameLo: data.nameLo.trim() } : {}),
                ...(data.isActive !== undefined ? { isActive: data.isActive } : {}),
            },
        });
        await this.audit.record({
            actorId, action: 'UPDATE', entity: 'GoldItem', entityId: id,
            before, after, summary: `ແກ້ໄຂລາຍການຄຳ ${after.nameLo}`,
        });
        return after;
    }
    async deleteGoldItem(id, actorId) {
        const before = await this.prisma.goldItem.findFirst({ where: { id, deletedAt: null } });
        if (!before)
            throw new common_1.NotFoundException('ບໍ່ພົບລາຍການຄຳ');
        await this.assertUnused('ລາຍການຄຳ', [
            ['SKU', this.prisma.goldSku.count({ where: { goldItemId: id, deletedAt: null } })],
            ['Buyback', this.prisma.buyback.count({ where: { goldItemId: id } })],
            ['ລາຍການປ່ຽນ', this.prisma.exchangeOldLine.count({ where: { goldItemId: id } })],
            ['ສິນເຊື່ອ', this.prisma.goldCredit.count({ where: { goldItemId: id } })],
            ['ແຖວສິນເຊື່ອ', this.prisma.creditLine.count({ where: { goldItemId: id } })],
            ['Order', this.prisma.order.count({ where: { goldItemId: id } })],
        ]);
        const after = await this.prisma.goldItem.update({
            where: { id },
            data: { deletedAt: new Date(), isActive: false },
        });
        await this.audit.record({
            actorId, action: 'DELETE', entity: 'GoldItem', entityId: id,
            before, after, summary: `ລຶບລາຍການຄຳ ${before.nameLo}`,
        });
        return after;
    }
    async updateCabinet(id, data, actorId) {
        const before = await this.prisma.cabinet.findFirst({ where: { id, deletedAt: null } });
        if (!before)
            throw new common_1.NotFoundException('ບໍ່ພົບຕູ້ເຄື່ອງ');
        const after = await this.prisma.cabinet.update({
            where: { id },
            data: {
                ...(data.nameLo !== undefined ? { nameLo: data.nameLo.trim() } : {}),
                ...(data.isActive !== undefined ? { isActive: data.isActive } : {}),
            },
        });
        await this.audit.record({
            actorId, action: 'UPDATE', entity: 'Cabinet', entityId: id,
            before, after, summary: `ແກ້ໄຂຕູ້ເຄື່ອງ ${after.nameLo}`,
        });
        return after;
    }
    /** ຫ້າມລົບຕູ້ທີ່ຍັງມີສິນຄ້າ. */
    async deleteCabinet(id, actorId) {
        const before = await this.prisma.cabinet.findFirst({ where: { id, deletedAt: null } });
        if (!before)
            throw new common_1.NotFoundException('ບໍ່ພົບຕູ້ເຄື່ອງ');
        const contents = await this.cabinetContents(id);
        if (Number(contents.totalWeightG) > 0) {
            throw new common_1.BadRequestException(`ລຶບຕູ້ນີ້ບໍ່ໄດ້ — ຍັງມີຄຳຢູ່ ${contents.totalWeightG} g. ຍ້າຍຄຳອອກກ່ອນ.`);
        }
        await this.assertUnused('ຕູ້ເຄື່ອງ', [
            ['ສິນເຊື່ອ', this.prisma.goldCredit.count({ where: { cabinetId: id } })],
            ['ແຖວສິນເຊື່ອ', this.prisma.creditLine.count({ where: { cabinetId: id } })],
            ['ລາຍການເຄື່ອນໄຫວສາງ', this.prisma.stockMovement.count({ where: { cabinetId: id } })],
        ]);
        const after = await this.prisma.cabinet.update({
            where: { id },
            data: { deletedAt: new Date(), isActive: false },
        });
        await this.audit.record({
            actorId, action: 'DELETE', entity: 'Cabinet', entityId: id,
            before, after, summary: `ລຶບຕູ້ເຄື່ອງ ${before.nameLo}`,
        });
        return after;
    }
    async updatePartner(id, data, actorId) {
        const before = await this.prisma.partnerSource.findFirst({ where: { id, deletedAt: null } });
        if (!before)
            throw new common_1.NotFoundException('ບໍ່ພົບແຫຼ່ງຮັບເຂົ້າ/ສົ່ງອອກ');
        if (data.isActive === false) {
            this.assertNotSystemRow('ແຫຼ່ງ', before.code, SYSTEM_PARTNER_CODES);
        }
        const after = await this.prisma.partnerSource.update({
            where: { id },
            data: {
                ...(data.nameLo !== undefined ? { nameLo: data.nameLo.trim() } : {}),
                ...(data.direction !== undefined ? { direction: data.direction } : {}),
                ...(data.type !== undefined ? { type: data.type } : {}),
                ...(data.tracksGoldApAr !== undefined ? { tracksGoldApAr: data.tracksGoldApAr } : {}),
                ...(data.tracksCashApAr !== undefined ? { tracksCashApAr: data.tracksCashApAr } : {}),
                ...(data.isActive !== undefined ? { isActive: data.isActive } : {}),
            },
        });
        await this.audit.record({
            actorId, action: 'UPDATE', entity: 'PartnerSource', entityId: id,
            before, after, summary: `ແກ້ໄຂແຫຼ່ງ ${after.nameLo}`,
        });
        return after;
    }
    async deletePartner(id, actorId) {
        const before = await this.prisma.partnerSource.findFirst({ where: { id, deletedAt: null } });
        if (!before)
            throw new common_1.NotFoundException('ບໍ່ພົບແຫຼ່ງຮັບເຂົ້າ/ສົ່ງອອກ');
        this.assertNotSystemRow('ແຫຼ່ງ', before.code, SYSTEM_PARTNER_CODES);
        await this.assertUnused('ແຫຼ່ງນີ້', [
            ['ລາຍການເຄື່ອນໄຫວສາງ', this.prisma.stockMovement.count({ where: { partnerId: id } })],
            ['AP/AR (ຄຳ)', this.prisma.goldApArLedger.count({ where: { partnerId: id } })],
            ['AP/AR (ເງິນ)', this.prisma.cashApArLedger.count({ where: { partnerId: id } })],
            ['ຕິດຕາມ FACTORY', this.prisma.factoryOutTracking.count({ where: { partnerId: id } })],
            ['Order', this.prisma.order.count({ where: { supplierId: id } })],
            ['ກົດການລົງບັນຊີ', this.prisma.goldApArPostingRule.count({ where: { partnerId: id } })],
            // ແຫຼ່ງທີ່ເປັນ "ຄູ່ບັນຊີ" ຂອງກົດ (§8.4 EASY ↔ WITHDRAW) ກໍລຶບບໍ່ໄດ້.
            ['ຄູ່ບັນຊີຂອງກົດ', this.prisma.goldApArPostingRule.count({ where: { counterpartyId: id } })],
        ]);
        const after = await this.prisma.partnerSource.update({
            where: { id },
            data: { deletedAt: new Date(), isActive: false },
        });
        await this.audit.record({
            actorId, action: 'DELETE', entity: 'PartnerSource', entityId: id,
            before, after, summary: `ລຶບແຫຼ່ງ ${before.nameLo}`,
        });
        return after;
    }
};
exports.CatalogService = CatalogService;
exports.CatalogService = CatalogService = __decorate([
    (0, common_1.Injectable)(),
    __metadata("design:paramtypes", [prisma_service_1.PrismaService,
        audit_service_1.AuditService,
        code_generator_service_1.CodeGeneratorService])
], CatalogService);
//# sourceMappingURL=catalog.service.js.map