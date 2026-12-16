import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { GeoController } from './geo.controller';
import { GeoService } from './geo.service';
import { RoutingService } from './routing.service';

@Module({
  imports: [
    HttpModule.register({ timeout: 8000 }),
    ConfigModule,
  ],
  controllers: [GeoController],
  providers: [GeoService, RoutingService],
  exports: [RoutingService],
})
export class GeoModule {}
