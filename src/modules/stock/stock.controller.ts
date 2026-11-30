import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { ApprovalStatus, StockScope } from '@prisma/client';
import { StockService } from './stock.service';
import {
  CancelHandoverDto,
  CreateHandoverDto,
  HandoverQueryDto,
  UpdateHandoverDto,
  CreateStockInDto,
  CreateStockOutDto,
  CreateTransferDto,
  FactoryAssessmentDto,
  FactoryTrackingQueryDto,
  ReviewStockDto,
  UpdateStockMovementDto,
  UpdateSkuBalanceDto,
  UpdateOldTypeBalanceDto,
  UpdateOldLedgerRowDto,
  OldGoldTransferQueryDto,
  OldGoldReceivedHistoryQueryDto,
  CreateOldGoldTransferDto,
  StockNewHistoryQueryDto,
  StockOldHistoryQueryDto,
} from './dto/stock.dto';
import { PrismaService } from '../../prisma/prisma.service';
import { Roles } from '../../common/decorators/roles.decorator';
import { RequiresOpenShift } from '../../common/decorators/requires-shift.decorator';
import { CurrentUser, type AuthenticatedUser } from '../../common/decorators/current-user.decorator';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';

@ApiTags('stock')
@ApiBearerAuth('bearer')
@Controller('stock')
export class StockController {
  constructor(
    private readonly stock: StockService,
    private readonly prisma: PrismaService,
  ) {}

  /* ---- Reads ---- */

  @Get('movements')
  listMovements(@Query('scope') scope?: StockScope, @Query('status') status?: ApprovalStatus) {
    return this.stock.listMovements(scope, status);
  }

  @Get('new/history')
  newHistory(@Query() query: StockNewHistoryQueryDto, @CurrentUser() user: AuthenticatedUser) {
    return this.stock.newHistory(query, user);
  }

  @Get('new/balances')
  newBalances() {
    return this.stock.newBalances();
  }

  @Get('old/history')
  oldHistory(@Query() query: StockOldHistoryQueryDto, @CurrentUser() user: AuthenticatedUser) {
    return this.stock.oldHistory(query, user);
  }

  @Get('old/balances')
  oldBalances() {
    return this.stock.oldBalances();
  }

  /* ---- Movements ---- */

  @Roles('WAREHOUSE', 'ADMIN', 'MANAGER')
  @Post('in')
  stockIn(@Body() dto: CreateStockInDto, @CurrentUser() user: AuthenticatedUser) {
    return this.stock.stockIn(dto, user);
  }

  @Roles('WAREHOUSE', 'ADMIN', 'MANAGER')
  @Post('out')
  stockOut(@Body() dto: CreateStockOutDto, @CurrentUser() user: AuthenticatedUser) {
    return this.stock.stockOut(dto, user);
  }

  /** Stock OUT approval is Admin/Manager only (TOR §2, §7.1). */
  @Roles('ADMIN', 'MANAGER')
  @Post('out/:id/review')
  reviewOut(
    @Param('id') id: string,
    @Body() dto: ReviewStockDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.stock.reviewOut(id, dto, user);
  }

  @Roles('WAREHOUSE', 'ADMIN', 'MANAGER')
  @Post('transfer')
  transfer(@Body() dto: CreateTransferDto, @CurrentUser() user: AuthenticatedUser) {
    return this.stock.transfer(dto, user);
  }

  @Get('movements/:id')
  getMovement(@Param('id') id: string) {
    return this.stock.getMovement(id);
  }

  @Roles('ADMIN')
  @Patch('movements/:id')
  updateMovement(
    @Param('id') id: string,
    @Body() dto: UpdateStockMovementDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.stock.updateMovement(id, dto, user);
  }

  @Roles('ADMIN')
  @Delete('movements/:id')
  deleteMovement(@Param('id') id: string, @CurrentUser() user: AuthenticatedUser) {
    return this.stock.deleteMovement(id, user);
  }

  @Roles('ADMIN')
  @Patch('new/balances/:id')
  updateSkuBalance(
    @Param('id') id: string,
    @Body() dto: UpdateSkuBalanceDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.stock.updateSkuBalance(id, dto, user);
  }

  @Roles('ADMIN')
  @Patch('old/balances/:id')
  updateOldTypeBalance(
    @Param('id') id: string,
    @Body() dto: UpdateOldTypeBalanceDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.stock.updateOldTypeBalance(id, dto, user);
  }

  @Roles('ADMIN')
  @Patch('old/history/:id')
  updateOldHistoryRow(
    @Param('id') id: string,
    @Body() dto: UpdateOldLedgerRowDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.stock.updateOldHistoryRow(id, dto, user);
  }

  @Roles('ADMIN')
  @Delete('old/history/:id')
  deleteOldHistoryRow(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.stock.deleteOldHistoryRow(id, user);
  }

  /* ---- §7.3 FACTORY tracking ---- */

  /*
   * ສອງທາງ: `status=AWAITING_ASSESSMENT` ບໍ່ມີວັນທີ = ຄິວທີ່ຍັງຄ້າງທັງໝົດ;
   * ສົ່ງວັນທີມາ = ປະຫວັດຕາມຊ່ວງນັ້ນ. ຄ່າເລີ່ມຕົ້ນຍັງເປັນມື້ນີ້ ແລະ ຍັງກວ້າງ
   * ອອກໄດ້ຕາມສິດ (ບັງຄັບຢູ່ service).
   */
  @Get('factory')
  listFactoryTracking(
    @Query() query: FactoryTrackingQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.stock.listFactoryTracking(query, user);
  }

  /**
   * ອັບເດດ ນໍ້າໜັກg FACTORY ປະເມີນ.
   *
   * §7.3: ເມື່ອ Completed ແລ້ວ ຜູ້ໃຊ້ທົ່ວໄປບໍ່ສາມາດແກ້ໄຂໄດ້ — ສິດແກ້ໄຂຫຼັງ
   * Completed ມີສະເພາະ ROLE Admin & Manager ເທົ່ານັ້ນ.
   */
  @Roles('WAREHOUSE', 'ADMIN', 'MANAGER')
  @Post('factory/:id/assessment')
  async recordFactoryAssessment(
    @Param('id') id: string,
    @Body() dto: FactoryAssessmentDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const tracking = await this.prisma.factoryOutTracking.findUnique({ where: { id } });
    if (!tracking) throw new BadRequestException('ບໍ່ພົບລາຍການຕິດຕາມ');

    if (tracking.status === 'COMPLETED' && !['ADMIN', 'MANAGER'].includes(user.role)) {
      throw new ForbiddenException(
        'ລາຍການນີ້ Completed ແລ້ວ — ມີພຽງ Admin ຫຼື Manager ເທົ່ານັ້ນທີ່ແກ້ໄຂໄດ້',
      );
    }

    return this.stock.recordFactoryAssessment(id, dto, user);
  }

  /* ---- §4.2 ສະຫຼຸບປະເພດຄຳ ---- */

  @Get('old-gold-summary')
  oldGoldSummary() {
    return this.stock.oldGoldSummary();
  }

  @Get('old-gold/received-history')
  oldGoldReceivedHistory(
    @Query() query: OldGoldReceivedHistoryQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.stock.oldGoldReceivedHistory(query, user);
  }

  /* ---- §4.2 ປ່ຽນປະເພດຄຳເກົ່າ (ກ່ອນມອບເຂົ້າສາງ) ---- */

  @Get('old-gold-transfers')
  listOldGoldTransfers(
    @Query() query: OldGoldTransferQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.stock.listOldGoldTransfers(query, user);
  }

  @Roles('PAYMENT', 'ADMIN', 'MANAGER')
  @RequiresOpenShift()
  @Post('old-gold-transfers')
  createOldGoldTransfer(
    @Body() dto: CreateOldGoldTransferDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: any,
  ) {
    const shiftId = req.shift?.id as string | undefined;
    if (!shiftId) throw new BadRequestException('ຕ້ອງເປີດກະກ່ອນປ່ຽນປະເພດຄຳ');
    return this.stock.transferOldGold(dto, user, shiftId);
  }

  /* ---- §4.2 ມອບຄຳລະຫວ່າງມື້ ---- */

  // ຄ່າເລີ່ມຕົ້ນ = ມື້ນີ້; ສິດກວ້າງວັນທີບັງຄັບຢູ່ HistoryRangeService ບໍ່ແມ່ນ FE.
  @Get('handovers')
  listHandovers(@Query() query: HandoverQueryDto, @CurrentUser() user: AuthenticatedUser) {
    return this.stock.listHandovers(query.status as ApprovalStatus | undefined, query, user, {
      goldTypeId: query.goldTypeId,
      q: query.q,
    });
  }

  /** ລາຍການຄຳເກົ່າ (ຄຳຕົ້ມ) ທີ່ຍັງບໍ່ໄດ້ມອບ — ໃຫ້ຟອມເລືອກເປັນແຖວ. */
  @Get('handovers/pending-items')
  pendingOldGoldItems(@Query('goldTypeId') goldTypeId?: string) {
    return this.stock.pendingOldGoldItems(goldTypeId);
  }

  @Get('handovers/:id')
  getHandover(@Param('id') id: string) {
    return this.stock.getHandover(id);
  }

  @Roles('PAYMENT', 'ADMIN', 'MANAGER')
  @RequiresOpenShift()
  @Post('handovers')
  createHandover(
    @Body() dto: CreateHandoverDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: any,
  ) {
    const shiftId = req.shift?.id as string | undefined;
    if (!shiftId) throw new BadRequestException('ຕ້ອງເປີດກະກ່ອນມອບຄຳ');
    return this.stock.createHandover(dto, user, shiftId);
  }

  @Roles('PAYMENT', 'ADMIN', 'MANAGER')
  @Patch('handovers/:id')
  updateHandover(
    @Param('id') id: string,
    @Body() dto: UpdateHandoverDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.stock.updateHandover(id, dto, user);
  }

  @Roles('PAYMENT', 'ADMIN', 'MANAGER')
  @Post('handovers/:id/cancel')
  cancelHandover(
    @Param('id') id: string,
    @Body() dto: CancelHandoverDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.stock.cancelHandover(id, dto, user);
  }

  @Roles('PAYMENT', 'ADMIN', 'MANAGER')
  @Delete('handovers/:id')
  deleteHandover(@Param('id') id: string, @CurrentUser() user: AuthenticatedUser) {
    return this.stock.deleteHandover(id, user);
  }

  @Roles('WAREHOUSE', 'ADMIN', 'MANAGER')
  @Post('handovers/:id/review')
  reviewHandover(
    @Param('id') id: string,
    @Body() dto: ReviewStockDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.stock.reviewHandover(id, dto, user);
  }
}
