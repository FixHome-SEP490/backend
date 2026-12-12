import { describe, expect, it, vi } from 'vitest';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { PERMISSION_KEY } from '../../common/decorators/require-permission.decorator';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Role } from '../../shared/enums';
import { DashboardController } from './dashboard.controller';

describe('DashboardController operational dashboard access', () => {
  it('uses JWT and staff-role guards while delegating fresh permission checks to the service', async () => {
    const data = { activeOrders: 2 };
    const dashboardService = { getOperationalDashboard: vi.fn().mockResolvedValue(data) };
    const controller = new DashboardController(dashboardService as never);
    const handler = DashboardController.prototype.getOperationalDashboard;

    await expect(controller.getOperationalDashboard({ user: { id: 'sm-1' } })).resolves.toEqual({ data });

    expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toEqual([JwtAuthGuard, RolesGuard]);
    expect(Reflect.getMetadata(ROLES_KEY, handler)).toEqual([Role.SERVICE_MANAGER, Role.ADMIN]);
    expect(Reflect.getMetadata(PERMISSION_KEY, handler)).toBeUndefined();
    expect(dashboardService.getOperationalDashboard).toHaveBeenCalledWith('sm-1');
  });
});
