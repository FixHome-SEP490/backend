import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RolesGuard } from '../../common/guards';
import { Roles } from '../../common/decorators';
import { Role } from '../../shared/enums';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import {
  ApproveProfileDto,
  BookOfficeVisitDto,
  CreateVisitOfficeDto,
  MarkOfficeVisitDto,
  ProfileReviewListQueryDto,
  QueryOfficeVisitsDto,
  ReopenProfileDto,
  RejectProfileDto,
  SetProfileReviewModeDto,
  UpdateVisitOfficeDto,
} from './dto/office-visit.dto';
import { OfficeVisitsService } from './office-visits.service';
import { ProfileReviewService } from './profile-review.service';

type Req = { user: { id: string; role: Role } };

@ApiTags('Technician Office Visit')
@Controller('technicians/me/office-visit')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.TECHNICIAN)
@ApiBearerAuth()
export class TechnicianOfficeVisitController {
  constructor(private readonly visits: OfficeVisitsService) {}

  @Get()
  @ApiOperation({ summary: 'Technician: current office visit, offices by distance and open slots' })
  getMine(@Req() req: Req) {
    return this.visits.getMine(req.user.id);
  }

  @Post()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Technician: book or change the office visit (office + time)' })
  book(@Req() req: Req, @Body() dto: BookOfficeVisitDto) {
    return this.visits.book(req.user.id, dto);
  }
}

@ApiTags('Admin Visit Offices')
@Controller('admin/visit-offices')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN)
@ApiBearerAuth()
export class AdminVisitOfficesController {
  constructor(private readonly visits: OfficeVisitsService) {}

  @Get()
  @ApiOperation({ summary: 'Admin: list offices where technicians come to meet' })
  list() {
    return this.visits.listOffices();
  }

  @Post()
  @ApiOperation({ summary: 'Admin: create an office' })
  create(@Body() dto: CreateVisitOfficeDto) {
    return this.visits.createOffice(dto);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Admin: update an office (hours, capacity, active)' })
  update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateVisitOfficeDto) {
    return this.visits.updateOffice(id, dto);
  }
}

@ApiTags('Admin Office Visits')
@Controller('admin/technician-office-visits')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN, Role.SERVICE_MANAGER)
@ApiBearerAuth()
export class AdminOfficeVisitsController {
  constructor(private readonly visits: OfficeVisitsService) {}

  @Get()
  @ApiOperation({ summary: 'Admin/SM: appointments by office, date and status' })
  list(@Query() query: QueryOfficeVisitsDto) {
    return this.visits.listVisits(query);
  }

  @Roles(Role.SERVICE_MANAGER)
  @Patch(':id/attended')
  @ApiOperation({ summary: 'Admin/SM: the technician came to the office' })
  attended(@Param('id', ParseUUIDPipe) id: string, @Req() req: Req, @Body() dto: MarkOfficeVisitDto) {
    return this.visits.markAttended(id, req.user.id, dto, req.user.role);
  }

  @Roles(Role.SERVICE_MANAGER)
  @Patch(':id/missed')
  @ApiOperation({ summary: 'Admin/SM: the technician did not come' })
  missed(@Param('id', ParseUUIDPipe) id: string, @Req() req: Req, @Body() dto: MarkOfficeVisitDto) {
    return this.visits.markMissed(id, req.user.id, dto, req.user.role);
  }

  @Roles(Role.SERVICE_MANAGER)
  @Post('technicians/:technicianId/reset')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Admin/SM: allow a blocked technician to book again' })
  reset(@Param('technicianId', ParseUUIDPipe) technicianId: string, @Req() req: Req) {
    return this.visits.resetMissed(technicianId, req.user.id, req.user.role);
  }
}

@ApiTags('Admin Profile Reviews')
@Controller('admin/technician-profile-reviews')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN, Role.SERVICE_MANAGER)
@ApiBearerAuth()
export class AdminProfileReviewsController {
  constructor(private readonly reviews: ProfileReviewService) {}

  @Get()
  @ApiOperation({ summary: 'Admin: technicians with confirmed identity waiting for the profile review (first 200; with stage: 200 of that stage)' })
  list(@Query() query: ProfileReviewListQueryDto) {
    // FINAL F09: page or limit asks for the paged envelope; without them the array stays as before.
    if (query.page !== undefined || query.limit !== undefined) return this.reviews.listPage(query);
    return this.reviews.list(query.stage, { search: query.search, dateFrom: query.dateFrom, dateTo: query.dateTo });
  }

  /** V6 WEB-02: exact counts per stage over the whole queue; `{ state: 'unavailable' }` when it cannot be counted exactly. */
  @Get('summary')
  @ApiOperation({ summary: 'Admin: count of the review queue per stage (cards and badge), or unavailable' })
  summary() {
    return this.reviews.summary();
  }

  @Get(':technicianId')
  @ApiOperation({ summary: 'Admin: profile to review (skills, declared level, certificates, visits)' })
  get(@Param('technicianId', ParseUUIDPipe) technicianId: string) {
    return this.reviews.get(technicianId);
  }

  @Roles(Role.SERVICE_MANAGER)
  @Patch(':technicianId/review-mode')
  @ApiOperation({ summary: 'Admin: select the current profile verification mode' })
  setReviewMode(
    @Param('technicianId', ParseUUIDPipe) technicianId: string,
    @Req() req: Req,
    @Body() dto: SetProfileReviewModeDto,
  ) {
    return this.reviews.setReviewMode(technicianId, req.user.id, dto);
  }

  @Roles(Role.SERVICE_MANAGER)
  @Patch(':technicianId/approve')
  @ApiOperation({ summary: 'Admin: final profile approval after the office visit (confirms skill levels)' })
  approve(@Param('technicianId', ParseUUIDPipe) technicianId: string, @Req() req: Req, @Body() dto: ApproveProfileDto) {
    return this.reviews.approve(technicianId, req.user.id, dto);
  }

  @Roles(Role.SERVICE_MANAGER)
  @Patch(':technicianId/reopen')
  @ApiOperation({ summary: 'Admin: reopen a rejected profile for a fresh review attempt' })
  reopen(
    @Param('technicianId', ParseUUIDPipe) technicianId: string,
    @Req() req: Req,
    @Body() dto: ReopenProfileDto,
  ) {
    return this.reviews.reopen(technicianId, req.user.id, dto);
  }

  @Roles(Role.SERVICE_MANAGER)
  @Patch(':technicianId/reject')
  @ApiOperation({ summary: 'Admin: reject the profile with a reason' })
  reject(@Param('technicianId', ParseUUIDPipe) technicianId: string, @Req() req: Req, @Body() dto: RejectProfileDto) {
    return this.reviews.reject(technicianId, req.user.id, dto);
  }
}
