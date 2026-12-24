// src/modules/ai-diagnosis/ai-diagnosis.module.ts
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { HttpModule } from '@nestjs/axios';
import { ConfigModule, ConfigService } from '@nestjs/config';
import type { HttpModuleOptions } from '@nestjs/axios';
import { AiDiagnosisController } from './ai-diagnosis.controller';
import { AdminAiQualityController } from './admin-ai-quality.controller';
import { AiDiagnosisService } from './ai-diagnosis.service';
import { AiDiagnosis } from './entities/ai-diagnosis.entity';
import { AiChatSession } from './entities/ai-chat-session.entity';
import { AiChatTurn } from './entities/ai-chat-turn.entity';
import { Service } from '../services/entities/service.entity';
import { AI_TIMEOUT_MAX_MS } from './ai-config-limits';

/**
 * Every call to the AI Service carries the shared key (05/12/2026).
 *
 * The AI Service runs on a rented GPU with a public port, so anyone who learns
 * the address could use the model directly, skip every limit here and spend the
 * GPU. It now refuses calls without the key. Set on the client once so no call
 * site can forget it. An AI Service that does not check yet ignores the header,
 * which is why this side ships first.
 */
export function aiServiceHttpOptions(config: Pick<ConfigService, 'get'>): HttpModuleOptions {
  const key = (config.get<string>('AI_SERVICE_API_KEY') ?? '').trim();
  return {
    // The ceiling of ai.timeout_ms; the per-call wait the admin sets is applied in AiDiagnosisService.
    timeout: AI_TIMEOUT_MAX_MS,
    ...(key ? { headers: { 'X-API-Key': key } } : {}),
  };
}

@Module({
  imports: [
    TypeOrmModule.forFeature([AiDiagnosis, AiChatSession, AiChatTurn, Service]),
    HttpModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: aiServiceHttpOptions,
    }),
    ConfigModule,
  ],
  controllers: [AiDiagnosisController, AdminAiQualityController],
  providers: [AiDiagnosisService],
  exports: [AiDiagnosisService],
})
export class AiDiagnosisModule {}
