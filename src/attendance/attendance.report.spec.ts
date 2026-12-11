import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { MongooseModule, getModelToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import mongoose, { Model, Types } from 'mongoose';
import * as request from 'supertest';
import { JwtAuthGuard } from 'src/auth/guards/jwt.guard';
import { AttendanceModule } from './attendance.module';
import { AttendanceService } from './attendance.service';

// Runs against a throwaway MongoDB. Set TEST_MONGO_URI; skipped otherwise.
const uri = process.env.TEST_MONGO_URI;
const describeDb = uri ? describe : describe.skip;
const ist = (text: string) => new Date(text.replace(' ', 'T') + ':00+05:30');

describe('daysBetween', () => {
  it('lists every day, both ends included, across months and leap years', () => {
    expect(AttendanceService.daysBetween('2025-03-30', '2025-04-02')).toEqual(['2025-03-30', '2025-03-31', '2025-04-01', '2025-04-02']);
    expect(AttendanceService.daysBetween('2024-02-28', '2024-03-01')).toEqual(['2024-02-28', '2024-02-29', '2024-03-01']);
    expect(AttendanceService.daysBetween('2025-03-10', '2025-03-10')).toEqual(['2025-03-10']);
    expect(AttendanceService.daysBetween('2025-03-11', '2025-03-10')).toEqual([]);
  });
});

describeDb('GET /attendance/report', () => {
  let app: INestApplication;
  let server: any;
  let service: AttendanceService;
  let users: Model<any>;
  let branches: Model<any>;
  let attendance: Model<any>;
  const id = () => new Types.ObjectId();
  const branchA = id();
  const branchB = id();
  const asha = id(), ravi = id(), zed = id(), meena = id(), boss = id(), root = id();

  const people = {
    adminA: { userId: String(boss), role: 'admin', branch: String(branchA), username: 'boss' },
    adminB: { userId: String(id()), role: 'admin', branch: String(branchB), username: 'bossB' },
    root: { userId: String(root), role: 'superadmin', branch: String(branchA), username: 'root' },
    tl: { userId: String(id()), role: 'teamlead', branch: String(branchA), username: 'tl' },
    staff: { userId: String(id()), role: 'employee', branch: String(branchA), username: 'staff' },
  };
  const fakeGuard = {
    canActivate: (ctx) => {
      const req = ctx.switchToHttp().getRequest();
      const raw = req.headers['x-test-user'];
      if (!raw) throw new UnauthorizedException();
      const p = people[String(raw)];
      req.user = { ...p, branch: { _id: p.branch } };
      return true;
    },
  };
  const get = (who: string | null, url: string) => {
    const r = request(server).get(url);
    return who ? r.set('x-test-user', who) : r;
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        MongooseModule.forRoot(uri + '_report'),
        MongooseModule.forFeature([
          { name: 'User', schema: new mongoose.Schema({ username: String, first_name: String, last_name: String, role: String, branch: mongoose.Schema.Types.ObjectId }) },
          { name: 'Branch', schema: new mongoose.Schema({ name: String }) },
        ]),
        AttendanceModule,
      ],
    }).overrideGuard(JwtAuthGuard).useValue(fakeGuard).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    server = app.getHttpServer();
    service = app.get(AttendanceService);
    users = app.get(getModelToken('User'));
    branches = app.get(getModelToken('Branch'));
    attendance = app.get(getModelToken('Attendance'));
    await attendance.init();
  }, 60000);

  afterAll(async () => {
    await mongoose.connection.dropDatabase().catch(() => undefined);
    await app?.close();
  }, 60000);

  beforeEach(async () => {
    await Promise.all([users.deleteMany({}), branches.deleteMany({}), attendance.deleteMany({})]);
    await branches.insertMany([{ _id: branchA, name: 'Company A' }, { _id: branchB, name: 'Company B' }]);
    await users.insertMany([
      { _id: asha, username: 'asha', first_name: 'Asha', last_name: 'K', role: 'employee', branch: branchA },
      { _id: ravi, username: 'ravi', first_name: 'Ravi', last_name: 'S', role: 'teamlead', branch: branchA },
      { _id: zed, username: 'zed', first_name: 'Zed', last_name: '', role: 'employee', branch: branchA },
      { _id: meena, username: 'meena', first_name: 'Meena', last_name: 'P', role: 'employee', branch: branchB },
      { _id: boss, username: 'boss', first_name: 'Big', last_name: 'Boss', role: 'admin', branch: branchA },
      { _id: root, username: 'root', first_name: 'Root', last_name: 'T', role: 'superadmin', branch: branchA },
    ]);
    await service.recordLogin(String(asha), String(branchA), ist('2025-03-10 08:05'));
    await service.recordLogin(String(asha), String(branchA), ist('2025-03-10 09:30')); // same day again
    await service.recordLogin(String(asha), String(branchA), ist('2025-03-12 08:30'));
    await service.recordLogin(String(ravi), String(branchA), ist('2025-03-11 08:20'));
    await service.recordLogin(String(meena), String(branchB), ist('2025-03-10 08:40'));
    await service.recordLogin(String(asha), String(branchA), ist('2025-04-02 08:30')); // outside the range below
  });

  const report = (who: string | null, q = 'from=2025-03-10&to=2025-03-12') => get(who, '/attendance/report?' + q);

  it('needs a login and an admin', async () => {
    await report(null).expect(401);
    await report('tl').expect(403);
    await report('staff').expect(403);
  });

  it('gives every person of the company for every day, with present and absent counts', async () => {
    const res = await report('adminA').expect(200);
    expect(res.body.days).toEqual(['2025-03-10', '2025-03-11', '2025-03-12']);
    const by = Object.fromEntries(res.body.data.map((r) => [r.username, r]));
    expect(Object.keys(by).sort()).toEqual(['asha', 'boss', 'ravi', 'zed']); // not company B, not superadmin
    expect(by.asha).toMatchObject({ name: 'Asha K', role: 'employee', branch_name: 'Company A', days_present: 2, days_absent: 1 });
    expect(Object.keys(by.asha.logins)).toEqual(['2025-03-10', '2025-03-12']);
    expect(by.asha.logins['2025-03-10']).toMatchObject({ login_count: 2 });
    expect(new Date(by.asha.logins['2025-03-10'].first_login_at)).toEqual(ist('2025-03-10 08:05'));
    expect(new Date(by.asha.logins['2025-03-10'].last_login_at)).toEqual(ist('2025-03-10 09:30'));
    expect(by.ravi).toMatchObject({ days_present: 1, days_absent: 2 });
  });

  it('someone who never logged in is listed as absent every day', async () => {
    const res = await report('adminA').expect(200);
    const zedRow = res.body.data.find((r) => r.username === 'zed');
    expect(zedRow).toMatchObject({ days_present: 0, days_absent: 3, logins: {} });
  });

  it('days outside the range are left out', async () => {
    const res = await report('adminA', 'from=2025-03-11&to=2025-03-11').expect(200);
    const by = Object.fromEntries(res.body.data.map((r) => [r.username, r]));
    expect(by.asha.days_present).toBe(0);
    expect(by.ravi.days_present).toBe(1);
    expect(res.body.days).toEqual(['2025-03-11']);
  });

  it('an admin cannot ask for another company', async () => {
    const res = await report('adminA', `from=2025-03-10&to=2025-03-12&branch=${branchB}`).expect(200);
    expect(res.body.data.map((r) => r.username)).not.toContain('meena');
    const b = await report('adminB').expect(200);
    expect(b.body.data.map((r) => r.username)).toEqual(['meena']);
  });

  it('superadmin picks a company, or gets every company', async () => {
    const one = await report('root', `from=2025-03-10&to=2025-03-12&branch=${branchB}`).expect(200);
    expect(one.body.data.map((r) => r.username)).toEqual(['meena']);
    const all = await report('root').expect(200);
    expect(all.body.data.map((r) => r.username)).toEqual(['asha', 'boss', 'ravi', 'zed', 'meena']); // sorted by company then name
    expect(all.body.data.find((r) => r.username === 'meena').branch_name).toBe('Company B');
  });

  it('shows someone who logged in even if their role is not in the usual list', async () => {
    await service.recordLogin(String(root), String(branchA), ist('2025-03-10 08:10'));
    const res = await report('adminA').expect(200);
    expect(res.body.data.find((r) => r.username === 'root')).toMatchObject({ days_present: 1 });
  });

  it('a single day works', async () => {
    const res = await report('adminA', 'from=2025-03-10&to=2025-03-10').expect(200);
    expect(res.body.days).toHaveLength(1);
  });

  it.each([
    ['nothing given', ''],
    ['no end date', 'from=2025-03-10'],
    ['no start date', 'to=2025-03-10'],
    ['start after end', 'from=2025-03-12&to=2025-03-10'],
    ['bad date', 'from=10-03-2025&to=2025-03-12'],
    ['impossible date', 'from=2025-02-30&to=2025-03-12'],
    ['injection', "from=2025-03-10'; drop&to=2025-03-12"],
    ['more than a year', 'from=2024-01-01&to=2025-03-12'],
  ])('refuses: %s', async (_name, q) => {
    await report('adminA', q).expect(400);
  });

  it('a whole leap year (366 days) is allowed, 367 is not', async () => {
    await report('adminA', 'from=2024-01-01&to=2024-12-31').expect(200);
    await report('adminA', 'from=2024-01-01&to=2025-01-01').expect(400);
  });
});
