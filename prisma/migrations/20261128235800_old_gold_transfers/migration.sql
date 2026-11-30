-- CreateTable
CREATE TABLE "old_gold_transfers" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "shiftId" TEXT NOT NULL,
    "businessDayId" TEXT NOT NULL,
    "fromGoldTypeId" TEXT NOT NULL,
    "toGoldTypeId" TEXT NOT NULL,
    "weightG" DECIMAL(18,4) NOT NULL,
    "cost" DECIMAL(18,4) NOT NULL DEFAULT 0,
    "note" TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "old_gold_transfers_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "old_gold_transfers_code_key" ON "old_gold_transfers"("code");

-- CreateIndex
CREATE INDEX "old_gold_transfers_businessDayId_idx" ON "old_gold_transfers"("businessDayId");

-- CreateIndex
CREATE INDEX "old_gold_transfers_fromGoldTypeId_idx" ON "old_gold_transfers"("fromGoldTypeId");

-- CreateIndex
CREATE INDEX "old_gold_transfers_toGoldTypeId_idx" ON "old_gold_transfers"("toGoldTypeId");

-- CreateIndex
CREATE INDEX "old_gold_transfers_createdAt_idx" ON "old_gold_transfers"("createdAt");

-- AddForeignKey
ALTER TABLE "old_gold_transfers" ADD CONSTRAINT "old_gold_transfers_shiftId_fkey" FOREIGN KEY ("shiftId") REFERENCES "shifts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "old_gold_transfers" ADD CONSTRAINT "old_gold_transfers_businessDayId_fkey" FOREIGN KEY ("businessDayId") REFERENCES "business_days"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "old_gold_transfers" ADD CONSTRAINT "old_gold_transfers_fromGoldTypeId_fkey" FOREIGN KEY ("fromGoldTypeId") REFERENCES "gold_types"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "old_gold_transfers" ADD CONSTRAINT "old_gold_transfers_toGoldTypeId_fkey" FOREIGN KEY ("toGoldTypeId") REFERENCES "gold_types"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
