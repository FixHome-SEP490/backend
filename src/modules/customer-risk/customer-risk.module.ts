import { Module } from '@nestjs/common';
import { CustomerRiskController } from './customer-risk.controller';
import { CustomerRiskService } from './customer-risk.service';

@Module({ controllers: [CustomerRiskController], providers: [CustomerRiskService], exports: [CustomerRiskService] })
export class CustomerRiskModule {}
