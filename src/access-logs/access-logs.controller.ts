import {
  Body,
  Controller,
  Get,
  Patch,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Request } from 'express';
import { JwtAuthGuard } from 'src/auth/guards/jwt.guard';
import { RolesGuard } from 'src/auth/guards/roles.guard';
import { Roles } from 'src/auth/roles.decorator';
import { Role } from 'src/auth/roles.enum';
import { scopedBranch } from 'src/common/request-context';
import { AccessLogQuery, AccessLogsService } from './access-logs.service';

// Not named "login-...": the web app sends no token to URLs containing /login.
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('access-logs')
export class AccessLogsController {
  constructor(private readonly service: AccessLogsService) {}

  // The login history. Superadmin sees every company (or the one asked for).
  // An admin sees only their own company, whatever ?branch= says, and never
  // the superadmin's own logins.
  @Get()
  @Roles(Role.Admin, Role.SuperAdmin)
  list(@Req() req: Request, @Query() query: AccessLogQuery) {
    const isSuper = (req.user as any)?.role === Role.SuperAdmin;
    return this.service.list(
      { ...query, branch: scopedBranch(req, query.branch) },
      { hideRoles: isSuper ? [] : [Role.SuperAdmin] },
    );
  }

  // The on / off switch for login tracking. Superadmin only.
  @Get('settings')
  @Roles(Role.SuperAdmin)
  getSettings() {
    return this.service.getSettings();
  }

  @Patch('settings')
  @Roles(Role.SuperAdmin)
  async setSettings(@Req() req: Request, @Body() body: any) {
    const me: any = req.user;
    return this.service.setEnabled(body?.enabled, {
      userId: me?.userId,
      username: me?.username,
    });
  }

  // Anyone logged in may add the location to their own, just-made login.
  @Post(':id/location')
  saveLocation(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() body: any,
  ) {
    return this.service.saveLocation(id, (req.user as any)?.userId, body);
  }
}
