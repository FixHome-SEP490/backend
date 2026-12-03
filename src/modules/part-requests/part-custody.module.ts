import { Module } from '@nestjs/common';
import { AuditLogModule } from '../audit-log/audit-log.module';
import { RbacModule } from '../rbac/rbac.module';
import { PartCustodyService } from './part-custody.service';
import { PartReturnRequestsService } from './part-return-requests.service';
import { PartReturnViolationsService } from './part-return-violations.service';
import { PartReturnsController } from './part-returns.controller';
import { WarehouseFulfillmentModule } from './warehouse-fulfillment.module';

@Module({
  imports: [RbacModule, WarehouseFulfillmentModule, AuditLogModule],
  controllers: [PartReturnsController],
  providers: [PartCustodyService, PartReturnRequestsService, PartReturnViolationsService],
  exports: [PartCustodyService, PartReturnRequestsService, PartReturnViolationsService],
})
export class PartCustodyModule {}
