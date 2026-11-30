import { Module } from '@nestjs/common';
import { ShiftsController } from './shifts.controller';
import { ShiftsService } from './shifts.service';
import { CashModule } from '../cash/cash.module';
import { StockModule } from '../stock/stock.module';

@Module({
  imports: [CashModule, StockModule],
  controllers: [ShiftsController],
  providers: [ShiftsService],
  exports: [ShiftsService],
})
export class ShiftsModule {}
