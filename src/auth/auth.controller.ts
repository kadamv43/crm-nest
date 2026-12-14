import {
  Body,
  Controller,
  Get,
  Logger,
  NotFoundException,
  Param,
  Post,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import { AuthService } from './auth.service';
import { AuthGuard } from '@nestjs/passport';
import { OtpService } from 'src/otp/otp.service';
import { UsersService } from 'src/users/users.service';
import { User } from 'src/users/user.schema';
import { AccessLogsService } from 'src/access-logs/access-logs.service';
import { clientIp } from 'src/access-logs/client-ip.util';

@Controller('auth')
export class AuthController {
  private readonly logger = new Logger(AuthController.name);

  constructor(
    private authService: AuthService,
    private otpService: OtpService,
    private userService: UsersService,
    private accessLogs: AccessLogsService,
  ) {}

  @Post('login')
  async loginUser(
    @Body() loginDto: { username: string; password: string },
    @Request() req,
  ) {
    const user = await this.authService.validateUser(
      loginDto.username,
      loginDto.password,
    );
    const session = await this.authService.loginUser(user);

    // Login history. A problem here must never stop someone from logging in.
    try {
      const accessLogId = await this.accessLogs.record(user, {
        ip: clientIp(req),
        userAgent: req.headers?.['user-agent'],
      });
      return { ...session, accessLogId, themeMode: user.theme_mode ?? null };
    } catch (err) {
      this.logger.error(`could not record the login: ${err}`);
      return { ...session, themeMode: user.theme_mode ?? null };
    }
  }


  @Get('details')
  @UseGuards(AuthGuard('jwt'))
  status(@Request() req) {
    return JSON.stringify(req.user);
  }


  @Get('email/search')
  async findBy(@Query() query: Record<string, any>): Promise<User[]> {
    return this.userService.findBy(query);
  }

  @Get('forgot-password/:id')
  async forgotPassword(@Param('id') id: string) {
    return this.userService.forgotPasswordEmail(id);
  }

  @Post('reset-password/:id')
  resetPassword(@Param('id') id: string, @Body() body: any) {
    return this.userService.resetPassword(id, body);
  }
}
