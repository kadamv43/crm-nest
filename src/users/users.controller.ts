import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  UseGuards,
  Query,
  Req,
  UnauthorizedException,
  ForbiddenException,
} from '@nestjs/common';
import { UsersService } from './users.service';
import { Request } from 'express';
import { User } from './user.schema';
import { RolesGuard } from 'src/auth/guards/roles.guard';
import { Roles } from 'src/auth/roles.decorator';
import { Role } from 'src/auth/roles.enum';
import { JwtAuthGuard } from 'src/auth/guards/jwt.guard';
import { AuthGuard } from '@nestjs/passport';
import { EmailService } from 'src/email/email.service';
import { assertMayManageUser } from './user-access';

@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('users')
export class UsersController {
  constructor(
    private readonly usersService: UsersService,
    private emailService: EmailService,
  ) {}

  @Post()
  @Roles(Role.Admin, Role.SuperAdmin)
  async create(@Body() createUserDto: User, @Req() req: Request) {
    assertMayManageUser(req.user, null, createUserDto as any);
    return this.usersService.create(createUserDto, req);
  }

  @Post('change-password')
  // @Roles(Role.Admin)
  async changePassword(@Body() createUserDto: any, @Req() req: Request) {
    return this.usersService.changePassword(createUserDto, req);
  }

  @Get('/')
  findAll(@Query() query: Record<string, any>, @Req() req: Request) {
    if (req.user['role'] == 'admin') {
      query.branch = req.user['branch']['_id'];
    }
    query.IsSuperAdmin = req.user['role'] == 'superadmin';
    return this.usersService.findAll(query);
  }

  @Get('search')
  async findBy(@Query() query: Record<string, any>): Promise<User[]> {
    return this.usersService.findBy(query);
  }

  @Get('user-details')
  @UseGuards(AuthGuard('jwt'))
  getUserDetails(@Req() req: Request) {
    return this.usersService.findOne(req.user['userId']);
    // return JSON.stringify(req.user);
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.usersService.findOne(id);
  }

  // Anyone logged in may save their own look. Declared before ':id' so that
  // "theme" is not taken for a user id.
  @Patch('theme')
  setTheme(@Body() body: { mode?: unknown }, @Req() req: Request) {
    return this.usersService.setThemeMode(req.user['userId'], body?.mode);
  }

  @Patch(':id')
  @Roles(Role.Admin, Role.SuperAdmin)
  async update(
    @Param('id') id: string,
    @Body() updateUserDto: User,
    @Req() req: Request,
  ) {
    const target = await this.usersService.findAccessInfo(id);
    assertMayManageUser(req.user, target, updateUserDto as any);
    return this.usersService.update(id, updateUserDto);
  }

  @Delete(':id')
  @Roles(Role.Admin, Role.SuperAdmin)
  async remove(@Param('id') id: string, @Req() req: Request) {
    const target = await this.usersService.findAccessInfo(id);
    assertMayManageUser(req.user, target);
    return this.usersService.remove(id);
  }
}
