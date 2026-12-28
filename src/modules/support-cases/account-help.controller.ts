import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import type { Request } from 'express';
import { RequirePermission, Roles } from '../../common/decorators';
import { JwtAuthGuard, PermissionGuard, RolesGuard } from '../../common/guards';
import { Role } from '../../shared/enums';
import { AccountHelpService } from './account-help.service';
import { AccountHelpPasswordResetDto, AccountHelpProfileDto } from './dto/account-help.dto';

type AuthedRequest = Request & { user: { id: string; role: string } };

/**
 * FH-12 (UAT 25/12/2026): the service manager in charge of a case helps its person sign in or correct a name. UAT 27/12/2026:
 * an admin does the same on a case escalated to the admin; the service checks which case each may act on.
 */
@ApiTags('Support account help')
@ApiBearerAuth()
@Controller('support/cases/:id/account-help')
@UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
@Roles(Role.SERVICE_MANAGER, Role.ADMIN)
@RequirePermission('support:resolve', 'support:admin_respond')
export class AccountHelpController {
  constructor(private readonly accountHelp: AccountHelpService) {}

  @Get()
  @ApiOperation({ summary: 'Case owner: the account of the person of the case (masked contact), what can be done and what was done. Also needs user:read_all.' })
  async read(@Param('id', ParseUUIDPipe) id: string, @Req() req: AuthedRequest) {
    return { data: await this.accountHelp.read(id, req.user) };
  }

  /** The same limit as POST /auth/forgot-password. */
  @Post('password-reset')
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Case owner: start the forgot-password flow for the person of the case. The code goes only to that person\'s email.' })
  async passwordReset(@Param('id', ParseUUIDPipe) id: string, @Body() dto: AccountHelpPasswordResetDto, @Req() req: AuthedRequest) {
    return { data: await this.accountHelp.sendPasswordReset(id, dto, req.user, req.ip ?? 'unknown') };
  }

  @Patch('profile')
  @ApiOperation({ summary: 'Case owner: correct the full name of an account whose identity is not verified. Returns the same body as the GET.' })
  async profile(@Param('id', ParseUUIDPipe) id: string, @Body() dto: AccountHelpProfileDto, @Req() req: AuthedRequest) {
    return { data: await this.accountHelp.updateProfile(id, dto, req.user) };
  }
}
