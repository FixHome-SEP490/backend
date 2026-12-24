import { Module } from '@nestjs/common';
import { QuoteReportController } from './quote-report.controller';
import { QuoteReportService } from './quote-report.service';

@Module({ controllers: [QuoteReportController], providers: [QuoteReportService] })
export class QuoteReportModule {}
