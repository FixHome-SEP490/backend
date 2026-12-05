import { RateClassOf } from '../../common/rate-limit/rate-class.decorator';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { Role } from '../../shared/enums';
import {
  CreateWarrantyClaimDto,
  RescheduleWarrantyClaimDto,
  RespondWarrantyClaimDto,
  WarrantyClaimViewDto,
} from './dto/warranty-claim.dto';
import { WarrantyClaimsService } from './warranty-claims.service';
import { parseIdList } from '../../shared/dto/id-list-query';

type Req = { user: { id: string; role: string } };

@ApiTags('Warranty Claims')
@Controller()
@ApiBearerAuth()
export class WarrantyClaimsController {
  constructor(private readonly claimsService: WarrantyClaimsService) {}

  @Post('service-orders/:id/warranty-claims')
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
  @Roles(Role.CUSTOMER)
  @RequirePermission('order:read_related')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Customer: submit a warranty claim for one warranty coverage' })
  @ApiCreatedResponse({ type: WarrantyClaimViewDto })
  @ApiConflictResponse({ description: 'The coverage already has an open claim' })
  async create(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateWarrantyClaimDto,
    @Req() req: Req,
  ) {
    return { data: await this.claimsService.create(id, dto, req.user) };
  }

  @Get('warranties/mine')
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
  @Roles(Role.CUSTOMER)
  @RequirePermission('order:read_related')
  @ApiOperation({ summary: 'Customer: coverages and claims of several of their orders (one page of the warranties screen)' })
  async mine(@Query('orderIds') orderIds: string, @Req() req: Req) {
    return { data: await this.claimsService.customerWarranties(parseIdList(orderIds), req.user) };
  }

  @RateClassOf('heavy')
  @Get('service-orders/:id/warranty-claims/available-slots')
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
  @Roles(Role.CUSTOMER)
  @RequirePermission('order:read_related')
  @ApiOperation({ summary: 'Customer: free and busy visit sessions of the technician who did the job' })
  async availableSlots(
    @Param('id', ParseUUIDPipe) id: string,
    @Query('days') days: string | undefined,
    @Query('excludeClaimId') excludeClaimId: string | undefined,
    @Req() req: Req,
  ) {
    return { data: await this.claimsService.availableSlots(id, req.user, Number(days) || 14, excludeClaimId) };
  }

  // Under /customer so it never shares a path with the technician's GET/POST warranty-claims/:claimId routes.
  @Get('customer/warranty-claims/:claimId')
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
  @Roles(Role.CUSTOMER)
  @RequirePermission('order:read_related')
  @ApiOperation({ summary: 'Customer: one warranty claim with the order it is about' })
  @ApiOkResponse({ type: WarrantyClaimViewDto })
  @ApiNotFoundResponse({ description: 'Claim not found' })
  async getOne(@Param('claimId', ParseUUIDPipe) claimId: string, @Req() req: Req) {
    return { data: await this.claimsService.get(claimId, req.user) };
  }

  @Post('customer/warranty-claims/:claimId/reschedule')
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
  @Roles(Role.CUSTOMER)
  @RequirePermission('order:read_related')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Customer: move the warranty visit to another free session' })
  @ApiOkResponse({ type: WarrantyClaimViewDto })
  @ApiConflictResponse({ description: 'The visit can no longer be moved, or the session was taken' })
  async reschedule(
    @Param('claimId', ParseUUIDPipe) claimId: string,
    @Body() dto: RescheduleWarrantyClaimDto,
    @Req() req: Req,
  ) {
    return { data: await this.claimsService.customerReschedule(claimId, dto, req.user) };
  }

  @Get('warranty-claims/:claimId/tracking')
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
  @Roles(Role.CUSTOMER)
  @RequirePermission('order:read_related')
  @ApiOperation({ summary: 'Customer: live technician location while en route to a warranty inspection' })
  @ApiNotFoundResponse({ description: 'Claim not found' })
  async tracking(@Param('claimId', ParseUUIDPipe) claimId: string, @Req() req: Req) {
    return { data: await this.claimsService.tracking(claimId, req.user) };
  }

  @Get('service-orders/:id/warranty-claims')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('order:read_related')
  @ApiOperation({ summary: 'List warranty claims of an order' })
  @ApiOkResponse({ type: WarrantyClaimViewDto, isArray: true })
  async list(@Param('id', ParseUUIDPipe) id: string, @Req() req: Req) {
    return { data: await this.claimsService.list(id, req.user) };
  }

  @Post('service-orders/:id/warranty-claims/:claimId/respond')
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
  @Roles(Role.CUSTOMER)
  @RequirePermission('order:read_related')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Customer: agree with or dispute the warranty decision' })
  @ApiOkResponse({ type: WarrantyClaimViewDto })
  @ApiNotFoundResponse({ description: 'Claim not found' })
  @ApiConflictResponse({ description: 'The claim is not waiting for the customer' })
  async respond(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('claimId', ParseUUIDPipe) claimId: string,
    @Body() dto: RespondWarrantyClaimDto,
    @Req() req: Req,
  ) {
    return { data: await this.claimsService.respond(id, claimId, dto, req.user) };
  }

  @Post('service-orders/:id/warranty-claims/:claimId/cancel')
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
  @Roles(Role.CUSTOMER)
  @RequirePermission('order:read_related')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Customer: withdraw a warranty claim the technician has not accepted yet' })
  @ApiOkResponse({ type: WarrantyClaimViewDto })
  @ApiNotFoundResponse({ description: 'Claim not found' })
  @ApiConflictResponse({ description: 'The claim was already accepted or closed' })
  async cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('claimId', ParseUUIDPipe) claimId: string,
    @Req() req: Req,
  ) {
    return { data: await this.claimsService.cancel(id, claimId, req.user) };
  }
}
