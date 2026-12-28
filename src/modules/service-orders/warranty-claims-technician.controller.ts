import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UploadedFile,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileFieldsInterceptor, FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConflictResponse,
  ApiConsumes,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { IsEnum, IsInt, IsOptional, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { Role, WarrantyClaimStatus } from '../../shared/enums';
import type { EvidenceFile } from '../media/order-evidence-storage.service';
import {
  AcceptWarrantyClaimDto,
  CheckInWarrantyVisitDto,
  CompleteWarrantyReServiceDto,
  ProposeWarrantyInspectionDto,
  ReportWarrantyUnavailableDto,
  ReportWarrantyUnfixableDto,
  StaffWarrantyClaimDto,
  UpdateWarrantyLocationDto,
  WarrantyEvidenceDto,
} from './dto/warranty-claim.dto';
import { WarrantyClaimsTechnicianService } from './warranty-claims-technician.service';
import { WarrantyVisitProofService } from './warranty-visit-proof.service';
import { WarrantyPartReplacementService } from './warranty-part-replacement.service';
import { CreatePartReplacementDto, PartReplacementPhotoDto, PatchPartDeclarationDto } from './part-records.dto';
import { RateClassOf } from '../../common/rate-limit/rate-class.decorator';

class QueryMyWarrantyClaimsDto {
  @IsOptional()
  @IsEnum(WarrantyClaimStatus)
  status?: WarrantyClaimStatus;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(1_000_000)
  page?: number;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100)
  pageSize?: number;
}

type Req = { user: { id: string; role: string } };

@ApiTags('Warranty Claims (technician)')
@Controller('warranty-claims')
@UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
@Roles(Role.TECHNICIAN)
@RequirePermission('order:read_related')
@ApiBearerAuth()
export class WarrantyClaimsTechnicianController {
  constructor(
    private readonly service: WarrantyClaimsTechnicianService,
    private readonly proof: WarrantyVisitProofService,
    private readonly replacements: WarrantyPartReplacementService,
  ) {}

  @Get('mine')
  @ApiOperation({ summary: 'Technician: warranty claims assigned to me' })
  @ApiOkResponse({ type: StaffWarrantyClaimDto, isArray: true })
  async mine(@Query() query: QueryMyWarrantyClaimsDto, @Req() req: Req) {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 100;
    const { items, total } = await this.service.listMine(req.user, query.status, page, pageSize);
    return { data: items, meta: { page, pageSize, total } };
  }

  @Get(':claimId')
  @ApiOperation({ summary: 'Technician: one warranty claim assigned to me' })
  @ApiNotFoundResponse({ description: 'Claim not found or not assigned to me' })
  async get(@Param('claimId', ParseUUIDPipe) claimId: string, @Req() req: Req) {
    return { data: await this.service.getMine(claimId, req.user) };
  }

  @Post(':claimId/accept')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Technician: take the claim and schedule an inspection' })
  @ApiNotFoundResponse({ description: 'Claim is not assigned to the caller' })
  @ApiConflictResponse({ description: 'Claim is not waiting to be accepted' })
  async accept(
    @Param('claimId', ParseUUIDPipe) claimId: string,
    @Body() dto: AcceptWarrantyClaimDto,
    @Req() req: Req,
  ) {
    return { data: await this.service.accept(claimId, dto, req.user) };
  }

  @Post(':claimId/reschedule')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Technician: move the inspection time before checking in' })
  @ApiNotFoundResponse({ description: 'Claim is not assigned to the caller' })
  @ApiConflictResponse({ description: 'Claim is not accepted or the visit already started' })
  async reschedule(
    @Param('claimId', ParseUUIDPipe) claimId: string,
    @Body() dto: AcceptWarrantyClaimDto,
    @Req() req: Req,
  ) {
    return { data: await this.service.reschedule(claimId, dto, req.user) };
  }

  @Post(':claimId/report-unfixable')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Technician: report that the item cannot be fixed; a manager hands the claim to another technician before any refund' })
  @ApiNotFoundResponse({ description: 'Claim is not assigned to the caller' })
  @ApiConflictResponse({ description: 'Claim is not inspected or in progress, or a report is already pending' })
  async reportUnfixable(
    @Param('claimId', ParseUUIDPipe) claimId: string,
    @Body() dto: ReportWarrantyUnfixableDto,
    @Req() req: Req,
  ) {
    return { data: await this.service.reportUnfixable(claimId, dto, req.user) };
  }

  @Post(':claimId/report-unavailable')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Technician: report that I cannot come, with a reason a manager will judge' })
  @ApiNotFoundResponse({ description: 'Claim is not assigned to the caller' })
  @ApiConflictResponse({ description: 'Claim is not waiting for the technician, or a report is already pending' })
  async reportUnavailable(
    @Param('claimId', ParseUUIDPipe) claimId: string,
    @Body() dto: ReportWarrantyUnavailableDto,
    @Req() req: Req,
  ) {
    return { data: await this.service.reportUnavailable(claimId, dto, req.user) };
  }

  @Post(':claimId/en-route')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Technician: mark departing to the warranty inspection site' })
  async enRoute(@Param('claimId', ParseUUIDPipe) claimId: string, @Req() req: Req) {
    return { data: await this.proof.depart(claimId, req.user) };
  }

  // Sent by the app on its own (pings, read receipts): limited like a read, never a strike.
  @RateClassOf('read')
  @Patch(':claimId/location')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Technician: update live GPS coordinates while en route to warranty visit' })
  async updateLocation(
    @Param('claimId', ParseUUIDPipe) claimId: string,
    @Body() dto: UpdateWarrantyLocationDto,
    @Req() req: Req,
  ) {
    return { data: await this.proof.updateLocation(claimId, dto, req.user) };
  }

  @Post(':claimId/check-in')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Technician: confirm arrival for the inspection visit' })
  async checkIn(
    @Param('claimId', ParseUUIDPipe) claimId: string,
    @Body() dto: CheckInWarrantyVisitDto,
    @Req() req: Req,
  ) {
    return { data: await this.service.checkIn(claimId, dto, req.user) };
  }

  @Get(':claimId/checkin-face/challenge')
  @RequirePermission('evidence:upload')
  @ApiOperation({ summary: 'Technician: random liveness challenge for warranty check-in face' })
  async getCheckinFaceChallenge(@Param('claimId', ParseUUIDPipe) claimId: string, @Req() req: Req) {
    return { data: await this.proof.issueFaceChallenge(claimId, req.user) };
  }

  @Post(':claimId/checkin-face')
  @UseInterceptors(
    FileFieldsInterceptor(
      [{ name: 'file', maxCount: 1 }, { name: 'challengeFile', maxCount: 1 }],
      { limits: { fileSize: 10 * 1024 * 1024, files: 2, fields: 5 } },
    ),
  )
  @RequirePermission('evidence:upload')
  @HttpCode(HttpStatus.CREATED)
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Technician: upload warranty check-in face with optional liveness challenge' })
  async uploadCheckinFace(
    @Param('claimId', ParseUUIDPipe) claimId: string,
    @Body() body: { challengeToken?: string; capturedAt?: string },
    @Req() req: Req,
    @UploadedFiles() files?: { file?: EvidenceFile[]; challengeFile?: EvidenceFile[] },
  ) {
    return { data: await this.proof.uploadFace(claimId, req.user, files, body) };
  }

  @Post(':claimId/evidence')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 4 } }))
  @RequirePermission('evidence:upload')
  @HttpCode(HttpStatus.CREATED)
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['type', 'file'],
      properties: {
        type: { type: 'string', enum: ['before', 'after'], example: 'before' },
        file: { type: 'string', format: 'binary' },
        note: { type: 'string', maxLength: 2000 },
        capturedAt: { type: 'string', format: 'date-time' },
      },
    },
  })
  @ApiOperation({ summary: 'Technician: upload private BEFORE or AFTER evidence photo for warranty visit' })
  async uploadEvidence(
    @Param('claimId', ParseUUIDPipe) claimId: string,
    @Body() body: WarrantyEvidenceDto,
    @Req() req: Req,
    @UploadedFile() file?: EvidenceFile,
  ) {
    return { data: await this.proof.uploadEvidence(claimId, req.user, body, file) };
  }

  @Get(':claimId/evidence')
  @ApiOperation({ summary: 'Technician: list signed evidence photos of my warranty claim' })
  async listEvidence(@Param('claimId', ParseUUIDPipe) claimId: string, @Req() req: Req) {
    return { data: await this.proof.listEvidence(claimId, req.user) };
  }

  @Delete(':claimId/evidence/:evidenceId')
  @RequirePermission('evidence:upload')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Technician: delete BEFORE evidence photo before proposing' })
  async deleteEvidence(
    @Param('claimId', ParseUUIDPipe) claimId: string,
    @Param('evidenceId', ParseUUIDPipe) evidenceId: string,
    @Req() req: Req,
  ) {
    await this.proof.deleteEvidence(claimId, evidenceId, req.user);
    return { data: { success: true } };
  }

  @Post(':claimId/propose')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Technician: propose the inspection conclusion for manager approval' })
  async propose(
    @Param('claimId', ParseUUIDPipe) claimId: string,
    @Body() dto: ProposeWarrantyInspectionDto,
    @Req() req: Req,
  ) {
    return { data: await this.service.propose(claimId, dto, req.user) };
  }

  @Post(':claimId/complete')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Technician: report the free re-service as done' })
  async complete(
    @Param('claimId', ParseUUIDPipe) claimId: string,
    @Body() dto: CompleteWarrantyReServiceDto,
    @Req() req: Req,
  ) {
    return { data: await this.service.complete(claimId, dto, req.user) };
  }
  @Post(':claimId/part-replacements')
  @RequirePermission('evidence:upload')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Technician: start the record of a part swapped during the visit; the old record is kept and marked replaced once the new one is installed' })
  async startReplacement(@Param('claimId', ParseUUIDPipe) claimId: string, @Body() dto: CreatePartReplacementDto, @Req() req: Req) {
    return { data: await this.replacements.create(claimId, req.user, dto) };
  }

  @Post(':claimId/part-replacements/:declId/evidence')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 4 } }))
  @RequirePermission('evidence:upload')
  @HttpCode(HttpStatus.CREATED)
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Technician: photo of the removed part (part_old), the new part (part_new), the installed part (part_installed) or the purchase receipt (part_receipt, required once the claim was handed to another technician)' })
  async replacementPhoto(
    @Param('claimId', ParseUUIDPipe) claimId: string,
    @Param('declId', ParseUUIDPipe) declId: string,
    @Body() body: PartReplacementPhotoDto,
    @Req() req: Req,
    @UploadedFile() file?: EvidenceFile,
  ) {
    return { data: await this.replacements.uploadPhoto(claimId, declId, req.user, body, file) };
  }

  @Delete(':claimId/part-replacements/:declId/evidence/:evidenceId')
  @RequirePermission('evidence:upload')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Technician: delete a photo of an unfinished replacement record' })
  async deleteReplacementPhoto(
    @Param('claimId', ParseUUIDPipe) claimId: string,
    @Param('declId', ParseUUIDPipe) declId: string,
    @Param('evidenceId', ParseUUIDPipe) evidenceId: string,
    @Req() req: Req,
  ) {
    return { data: await this.replacements.deletePhoto(claimId, declId, evidenceId, req.user) };
  }

  @Patch(':claimId/part-replacements/:declId')
  @RequirePermission('evidence:upload')
  @ApiOperation({ summary: 'Technician: save the serial and old-part details typed so far (autosave); does not finish the record' })
  async saveReplacement(
    @Param('claimId', ParseUUIDPipe) claimId: string,
    @Param('declId', ParseUUIDPipe) declId: string,
    @Body() dto: PatchPartDeclarationDto,
    @Req() req: Req,
  ) {
    return { data: await this.replacements.save(claimId, declId, req.user, dto) };
  }

  @Post(':claimId/part-replacements/:declId/install')
  @RequirePermission('evidence:upload')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Technician: serial and old-part details, then finish the record (409 PART_RECORD_INCOMPLETE otherwise); the replaced record turns replaced' })
  async installReplacement(
    @Param('claimId', ParseUUIDPipe) claimId: string,
    @Param('declId', ParseUUIDPipe) declId: string,
    @Body() dto: PatchPartDeclarationDto,
    @Req() req: Req,
  ) {
    return { data: await this.replacements.install(claimId, declId, req.user, dto) };
  }

  @Delete(':claimId/part-replacements/:declId')
  @RequirePermission('evidence:upload')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Technician: drop an unfinished replacement record; the old part stays installed' })
  async discardReplacement(
    @Param('claimId', ParseUUIDPipe) claimId: string,
    @Param('declId', ParseUUIDPipe) declId: string,
    @Req() req: Req,
  ) {
    await this.replacements.discard(claimId, declId, req.user);
    return { data: { success: true } };
  }
}
