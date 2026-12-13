import {
  Body,
  Controller,
  Get,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiBody,
  ApiConflictResponse,
  ApiConsumes,
  ApiCreatedResponse,
  ApiExtraModels,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiPayloadTooLargeResponse,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { Response } from 'express';
import { JwtAuthGuard, RolesGuard } from '../../common/guards';
import { CurrentUser, Roles } from '../../common/decorators';
import { Role } from '../../shared/enums';
import {
  CreateSupplementalDocumentDto,
  OwnerSupplementalDocumentDto,
  QueryStaffSupplementalDocumentsDto,
  QuerySupplementalDocumentsDto,
  STAFF_SUPPLEMENT_CATEGORIES,
  StaffSupplementalDocumentDto,
} from './dto/supplemental-documents.dto';
import { SupplementalDocumentsService, SupplementalUpload } from './supplemental-documents.service';
import { StaffSupplementUploadInterceptor } from './staff-supplement-upload.interceptor';
export { STAFF_SUPPLEMENT_UPLOAD_LIMITS } from './staff-supplement-upload.interceptor';

@ApiTags('Admin / Technician Verifications')
@Controller('admin/technician-verifications')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN, Role.SERVICE_MANAGER)
@ApiBearerAuth()
@ApiExtraModels(StaffSupplementalDocumentDto)
export class AdminSupplementalDocumentsController {
  constructor(private readonly supplements: SupplementalDocumentsService) {}

  @Post(':id/supplemental-documents')
  @Roles(Role.SERVICE_MANAGER)
  @UseInterceptors(StaffSupplementUploadInterceptor)
  @ApiOperation({ summary: 'Service Manager: Append a private supplemental document to a technician KYC attempt' })
  @ApiConsumes('multipart/form-data')
  @ApiBody({ schema: {
    type: 'object',
    required: ['file', 'requestId', 'category'],
    properties: {
      file: { type: 'string', format: 'binary' },
      requestId: { type: 'string', format: 'uuid' },
      category: { type: 'string', enum: [...STAFF_SUPPLEMENT_CATEGORIES] },
      internalNote: { type: 'string', maxLength: 1000 },
    },
  } })
  @ApiCreatedResponse({ type: StaffSupplementalDocumentDto })
  @ApiOkResponse({ description: 'Same requestId and content was already recorded', type: StaffSupplementalDocumentDto })
  @ApiBadRequestResponse({ description: 'Invalid request fields or document content' })
  @ApiUnauthorizedResponse({ description: 'Authentication required' })
  @ApiForbiddenResponse({ description: 'Active Service Manager account required' })
  @ApiNotFoundResponse({ description: 'Verification request not found' })
  @ApiConflictResponse({ description: 'Verification attempt is stale or requestId conflicts' })
  @ApiPayloadTooLargeResponse({ description: 'Document exceeds 10 MiB' })
  @ApiServiceUnavailableResponse({ description: 'Private KYC storage is unavailable' })
  async create(
    @Param('id', ParseUUIDPipe) verificationId: string,
    @CurrentUser() actor: { id: string; role: Role },
    @Body() dto: CreateSupplementalDocumentDto,
    @UploadedFile() file: SupplementalUpload | undefined,
    @Res() response: Response,
  ) {
    const result = await this.supplements.create(verificationId, actor, dto, file);
    const status = result.replayed ? HttpStatus.OK : HttpStatus.CREATED;
    // Match the global TransformInterceptor envelope while choosing 200 for a replay.
    response.status(status).json({ success: true, statusCode: status, message: 'Success', data: result.data });
  }

  @Get(':id/supplemental-documents')
  @ApiOperation({ summary: 'Staff: List private supplemental documents for one KYC attempt' })
  @ApiOkResponse({
    description: 'Paginated documents; pagination metadata is included in the response envelope',
    type: StaffSupplementalDocumentDto,
    isArray: true,
  })
  async list(
    @Param('id', ParseUUIDPipe) verificationId: string,
    @CurrentUser() actor: { id: string; role: Role },
    @Query() query: QueryStaffSupplementalDocumentsDto,
  ) {
    return this.supplements.listForStaff(verificationId, actor, query);
  }

  @Get(':id/supplemental-documents/:documentId/content')
  @ApiOperation({ summary: 'Staff: Stream one authorized private supplemental document' })
  @ApiOkResponse({
    description: 'Private document bytes with safe content headers',
    content: {
      'image/jpeg': { schema: { type: 'string', format: 'binary' } },
      'image/png': { schema: { type: 'string', format: 'binary' } },
      'application/pdf': { schema: { type: 'string', format: 'binary' } },
    },
  })
  async content(
    @Param('id', ParseUUIDPipe) verificationId: string,
    @Param('documentId', ParseUUIDPipe) documentId: string,
    @CurrentUser() actor: { id: string; role: Role },
    @Res() response: Response,
  ): Promise<void> {
    const content = await this.supplements.contentForStaff(verificationId, documentId, actor);
    sendPrivateContent(response, content);
  }
}

@ApiTags('Technician Verification')
@Controller('technicians/me/verification/supplemental-documents')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.TECHNICIAN)
@ApiBearerAuth()
@ApiExtraModels(OwnerSupplementalDocumentDto)
export class OwnerSupplementalDocumentsController {
  constructor(private readonly supplements: SupplementalDocumentsService) {}

  @Get()
  @ApiOperation({ summary: 'Technician: List supplemental documents on own KYC history' })
  @ApiOkResponse({
    description: 'Paginated documents; pagination metadata is included in the response envelope',
    type: OwnerSupplementalDocumentDto,
    isArray: true,
  })
  async list(
    @CurrentUser() actor: { id: string; role: Role },
    @Query() query: QuerySupplementalDocumentsDto,
  ) {
    return this.supplements.listForOwner(actor, query);
  }

  @Get(':documentId/content')
  @ApiOperation({ summary: 'Technician: Stream one authorized supplemental document from own KYC history' })
  @ApiOkResponse({
    description: 'Private document bytes with safe content headers',
    content: {
      'image/jpeg': { schema: { type: 'string', format: 'binary' } },
      'image/png': { schema: { type: 'string', format: 'binary' } },
      'application/pdf': { schema: { type: 'string', format: 'binary' } },
    },
  })
  async content(
    @Param('documentId', ParseUUIDPipe) documentId: string,
    @CurrentUser() actor: { id: string; role: Role },
    @Res() response: Response,
  ): Promise<void> {
    const content = await this.supplements.contentForOwner(documentId, actor);
    sendPrivateContent(response, content);
  }
}

function sendPrivateContent(response: Response, content: { buffer: Buffer; mimeType: string; fileName: string }): void {
  const disposition = content.mimeType === 'application/pdf' ? 'attachment' : 'inline';
  const safeName = /^supplement-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|pdf)$/i.test(content.fileName)
    ? content.fileName
    : 'supplement';
  response.status(HttpStatus.OK);
  response.setHeader('Content-Type', content.mimeType);
  response.setHeader('Content-Length', content.buffer.length);
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Cache-Control', 'private, no-store');
  response.setHeader('Content-Disposition', `${disposition}; filename="${safeName}"`);
  response.send(content.buffer);
}
