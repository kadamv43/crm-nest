import { INestApplication } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { MongooseModule, getModelToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Model, Types } from 'mongoose';
import * as request from 'supertest';
import { AuthModule } from 'src/auth/auth.module';
import { Branch, BranchSchema } from 'src/branches/branch.schema';
import { AccessLogsService } from './access-logs.service';
import { clientIp } from './client-ip.util';

// Runs against a throwaway MongoDB. Set TEST_MONGO_URI; skipped otherwise.
const uri = process.env.TEST_MONGO_URI;
const describeDb = uri ? describe : describe.skip;

describe('clientIp', () => {
  it('writes an IPv4 address plainly and copes with nothing', () => {
    expect(clientIp({ ip: '::ffff:10.1.2.3' } as any)).toBe('10.1.2.3');
    expect(clientIp({ ip: '2001:db8::1' } as any)).toBe('2001:db8::1');
    expect(clientIp({ socket: { remoteAddress: '1.2.3.4' } } as any)).toBe('1.2.3.4');
    expect(clientIp({} as any)).toBe('');
  });
});

describeDb('login history (real login, real tokens)', () => {
  let app: INestApplication;
  let server: any;
  let logs: Model<any>;
  let service: AccessLogsService;
  const branchA = new Types.ObjectId();
  const branchB = new Types.ObjectId();
  const dead = new Types.ObjectId();
  const CHROME = 'Mozilla/5.0 (Windows NT 10.0) Chrome/120 Safari/537.36';
  const tokens: Record<string, string> = {};
  const ids: Record<string, string> = {};

  const login = (username: string, password = 'secret1', ip?: string) => {
    const r = request(server).post('/auth/login').set('user-agent', CHROME);
    if (ip) r.set('x-forwarded-for', ip);
    return r.send({ username, password });
  };
  const list = (who: string | null, query = '') => {
    const r = request(server).get('/access-logs' + query);
    return who ? r.set('authorization', 'Bearer ' + tokens[who]) : r;
  };
  const where = (who: string | null, id: string, body: any) => {
    const r = request(server).post(`/access-logs/${id}/location`);
    if (who) r.set('authorization', 'Bearer ' + tokens[who]);
    return r.send(body);
  };
  const here = { status: 'captured', latitude: 23.0225, longitude: 72.5714, accuracy: 18.6 };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), MongooseModule.forRoot(uri + '_access'), MongooseModule.forFeature([{ name: Branch.name, schema: BranchSchema }]), AuthModule],
    }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    (app as NestExpressApplication).set('trust proxy', 'loopback'); // as in main.ts
    await app.init();
    server = app.getHttpServer();
    logs = app.get(getModelToken('AccessLog'));
    service = app.get(AccessLogsService);
    const branches: Model<any> = app.get(getModelToken('Branch'), { strict: false });
    const users: Model<any> = app.get(getModelToken('User'), { strict: false });
    await logs.db.dropDatabase();
    await logs.syncIndexes();
    const company = (_id, name, status = 'Active') => ({
      _id, name, status, address: 'x', max_users: 10, expiry_date: new Date('2099-01-01'),
    });
    await branches.create([company(branchA, 'Alpha'), company(branchB, 'Beta'), company(dead, 'Gone', 'Inactive')]);
    const person = async (username: string, role: string, branch: Types.ObjectId) => {
      const u = await users.create({
        username, role, branch, first_name: username.toUpperCase(), last_name: 'T',
        email: username + '@test.local', password: 'secret1', password_text: 'secret1',
      });
      ids[username] = String(u._id);
    };
    await person('root', 'superadmin', branchA);
    await person('boss', 'admin', branchA);
    await person('lead', 'teamlead', branchA);
    await person('staff', 'employee', branchA);
    await person('other', 'employee', branchB);
    await person('closed', 'employee', dead);
  }, 60000);

  afterAll(async () => {
    await logs?.db.dropDatabase().catch(() => undefined);
    await app?.close();
  }, 60000);

  describe('recording', () => {
    it.each(['root', 'boss', 'lead', 'staff', 'other'])('%s: one record per successful login', async (who) => {
      const res = await login(who).expect(201);
      tokens[who] = res.body.accessToken;
      ids['log_' + who] = res.body.accessLogId;
      const row = await logs.findById(res.body.accessLogId).lean<any>();
      expect(row).toMatchObject({
        username: who, name: who.toUpperCase() + ' T', ip: '127.0.0.1',
        user_agent: CHROME, location_status: 'pending', latitude: null,
        branch_name: who === 'other' ? 'Beta' : 'Alpha',
      });
      expect(String(row.user)).toBe(ids[who]);
      expect(Math.abs(Date.now() - row.login_at.getTime())).toBeLessThan(10000);
    });

    it('takes the visitor address passed on by a web server on this machine', async () => {
      const res = await login('staff', 'secret1', '203.0.113.7').expect(201);
      expect((await logs.findById(res.body.accessLogId).lean<any>()).ip).toBe('203.0.113.7');
    });

    it('a visitor cannot fake the address by adding one in front', async () => {
      const res = await login('staff', 'secret1', '9.9.9.9, 203.0.113.8').expect(201);
      expect((await logs.findById(res.body.accessLogId).lean<any>()).ip).toBe('203.0.113.8');
    });

    it('wrong password, unknown user and inactive company record nothing', async () => {
      const before = await logs.countDocuments();
      await login('staff', 'wrong').expect(401);
      await login('nobody').expect(401);
      await login('closed').expect(403);
      expect(await logs.countDocuments()).toBe(before);
    });

    it('a failure to record never stops the login', async () => {
      const spy = jest.spyOn(service, 'record').mockRejectedValueOnce(new Error('db down'));
      const res = await login('staff').expect(201);
      expect(res.body.accessToken).toBeTruthy();
      expect(res.body.accessLogId).toBeUndefined();
      spy.mockRestore();
    });

    it('records are removed automatically after 90 days', async () => {
      const index = (await logs.collection.indexes()).find((i) => i.key.login_at === 1);
      expect(index.expireAfterSeconds).toBe(90 * 24 * 60 * 60);
    });
  });

  describe('adding the location', () => {
    it('needs a login', async () => {
      await where(null, ids.log_staff, here).expect(401);
    });

    it('nobody else can add it, not even superadmin', async () => {
      await where('lead', ids.log_staff, here).expect(404);
      await where('root', ids.log_staff, here).expect(404);
    });

    it.each([
      ['no body', {}],
      ['an unknown status', { status: 'here' }],
      ['"pending"', { status: 'pending' }],
      ['no coordinates', { status: 'captured' }],
      ['latitude out of range', { ...here, latitude: 91 }],
      ['longitude out of range', { ...here, longitude: -181 }],
      ['text instead of numbers', { ...here, latitude: '23' }],
    ])('refuses %s', async (_, body) => {
      await where('staff', ids.log_staff, body).expect(400);
      expect((await logs.findById(ids.log_staff).lean<any>()).location_status).toBe('pending');
    });

    it('saves it once, and it cannot be changed afterwards', async () => {
      await where('staff', ids.log_staff, here).expect(201);
      await where('staff', ids.log_staff, { ...here, latitude: 1 }).expect(404);
      expect(await logs.findById(ids.log_staff).lean<any>()).toMatchObject({
        location_status: 'captured', latitude: 23.0225, longitude: 72.5714, accuracy: 19,
      });
    });

    it.each(['denied', 'unavailable', 'timeout', 'unsupported'])('saves "%s" without coordinates', async (status) => {
      const { body } = await login('lead').expect(201);
      await where('lead', body.accessLogId, { status, latitude: 5, longitude: 5 }).expect(201);
      expect(await logs.findById(body.accessLogId).lean<any>()).toMatchObject({
        location_status: status, latitude: null, longitude: null,
      });
    });

    it('is refused more than 10 minutes after the login', async () => {
      await logs.updateOne({ _id: ids.log_boss }, { login_at: new Date(Date.now() - 11 * 60 * 1000) });
      await where('boss', ids.log_boss, here).expect(404);
    });

    it('copes with an id that is not one', async () => {
      await where('staff', 'abc', here).expect(404);
      await where('staff', String(new Types.ObjectId()), here).expect(404);
    });
  });

  describe('the list', () => {
    it('is refused without a login or with a forged token', async () => {
      await list(null).expect(401);
      const forged = new JwtService({ secret: 'not-the-key' }).sign({ sub: ids.root, role: 'superadmin' });
      await request(server).get('/access-logs').set('authorization', 'Bearer ' + forged).expect(401);
    });

    it.each(['lead', 'staff', 'other'])('is refused to %s', async (who) => {
      const res = await list(who).expect(403);
      expect(res.body.data).toBeUndefined();
    });

    describe('an admin sees only their own company', () => {
      it('only company A, with IP and time, and never the superadmin\'s own logins', async () => {
        const { body } = await list('boss', '?size=100').expect(200);
        expect(body.total).toBeGreaterThan(0);
        expect(new Set(body.data.map((r) => r.branch_name))).toEqual(new Set(['Alpha']));
        expect(body.data.map((r) => r.username)).not.toContain('root');
        expect(body.data.map((r) => r.username)).not.toContain('other');
        expect(body.data[0].ip).toBeTruthy();
        expect(body.data[0].login_at).toBeTruthy();
        expect(JSON.stringify(body)).not.toMatch(/password|secret1/);
      });

      it('cannot reach another company by asking for it', async () => {
        const { body } = await list('boss', '?size=100&branch=' + String(branchB)).expect(200);
        expect(body.data.map((r) => r.username)).not.toContain('other');
        expect(new Set(body.data.map((r) => r.branch_name))).toEqual(new Set(['Alpha']));
        expect((await list('boss', '?branch=' + String(branchB) + '&q=OTH')).body.total).toBe(0);
      });

      it('cannot find another company\'s people with the search either', async () => {
        expect((await list('boss', '?q=other')).body.total).toBe(0);
        expect((await list('boss', '?q=staff')).body.total).toBeGreaterThan(0);
      });

      it('the superadmin still sees everyone, including their own logins and company B', async () => {
        const { body } = await list('root', '?size=100').expect(200);
        const names = body.data.map((r) => r.username);
        expect(names).toContain('root');
        expect(names).toContain('other');
      });

      it('an admin still cannot read or change the tracking switch', async () => {
        await request(server).get('/access-logs/settings').set('authorization', 'Bearer ' + tokens.boss).expect(403);
        await request(server).patch('/access-logs/settings').set('authorization', 'Bearer ' + tokens.boss).send({ enabled: false }).expect(403);
      });
    });

    it('superadmin sees every company, newest first, with no password data', async () => {
      const { body } = await list('root', '?size=100').expect(200);
      expect(body.total).toBe(await logs.countDocuments());
      expect(body.keepDays).toBe(90);
      const times = body.data.map((r) => r.login_at);
      expect(times).toEqual([...times].sort().reverse());
      expect(new Set(body.data.map((r) => r.branch_name))).toEqual(new Set(['Alpha', 'Beta']));
      expect(JSON.stringify(body)).not.toMatch(/password|secret1/);
    });

    it('pages, and caps the page size', async () => {
      const one = (await list('root', '?size=2&page=0').expect(200)).body;
      const two = (await list('root', '?size=2&page=1').expect(200)).body;
      expect(one.data).toHaveLength(2);
      expect(two.data[0]._id).not.toBe(one.data[0]._id);
      expect(one.total).toBe(two.total);
      await list('root', '?size=100000&page=-3').expect(200);
      await list('root', '?size=abc&page=abc').expect(200);
    });

    it('filters by company', async () => {
      const { body } = await list('root', '?branch=' + String(branchB)).expect(200);
      expect(body.data.map((r) => r.username)).toEqual(['other']);
      await list('root', '?branch=xyz').expect(400);
    });

    it('searches name, username or IP as plain text', async () => {
      expect((await list('root', '?q=OTH')).body.total).toBe(1);
      expect((await list('root', '?q=203.0.113.7')).body.total).toBe(1);
      expect((await list('root', '?q=.*')).body.total).toBe(0);
      await list('root', '?q=(').expect(200);
    });

    it('filters by whole India days, both ends included', async () => {
      const day = (offset: number) =>
        new Date(Date.now() + 5.5 * 3600000 - offset * 86400000).toISOString().slice(0, 10);
      const at = (d: string, time: string) => new Date(`${d}T${time}+05:30`);
      const base = { user: new Types.ObjectId(), username: 'dated', branch: null };
      await logs.create([
        { ...base, login_at: at(day(11), '23:59:59') },
        { ...base, login_at: at(day(10), '00:00:00') },
        { ...base, login_at: at(day(10), '23:59:59') },
        { ...base, login_at: at(day(9), '00:00:00') },
      ]);
      const q = (s: string) => list('root', '?q=dated&' + s).then((r) => r.body.total);
      expect(await q(`from=${day(10)}&to=${day(10)}`)).toBe(2);
      expect(await q(`from=${day(10)}`)).toBe(3);
      expect(await q(`to=${day(10)}`)).toBe(3);
      expect(await q(`from=${day(9)}&to=${day(10)}`)).toBe(0);
      await list('root', '?from=31-01-2025').expect(400);
      await list('root', '?to=2025-02-30').expect(400);
    });

    it('never shows anything older than 90 days', async () => {
      await logs.create({ user: new Types.ObjectId(), username: 'ancient', login_at: new Date(Date.now() - 91 * 86400000) });
      expect((await list('root', '?q=ancient')).body.total).toBe(0);
      expect((await list('root', '?q=ancient&from=2000-01-01')).body.total).toBe(0);
    });
  });

  describe('tracking switch (superadmin turns login tracking on or off)', () => {
    const settings = (who: string | null) => {
      const r = request(server).get('/access-logs/settings');
      return who ? r.set('authorization', 'Bearer ' + tokens[who]) : r;
    };
    const turn = (who: string | null, body: any) => {
      const r = request(server).patch('/access-logs/settings');
      if (who) r.set('authorization', 'Bearer ' + tokens[who]);
      return r.send(body);
    };
    const count = (username: string) => logs.countDocuments({ username });

    it('is on when nobody has ever touched it', async () => {
      await logs.db.collection('access_log_settings').deleteMany({});
      expect((await settings('root').expect(200)).body.enabled).toBe(true);
      expect(await service.isEnabled()).toBe(true);
    });

    it.each(['boss', 'lead', 'staff', 'other'])('%s cannot read or change it', async (who) => {
      await settings(who).expect(403);
      await turn(who, { enabled: false }).expect(403);
      expect(await service.isEnabled()).toBe(true);
    });

    it('needs a login', async () => {
      await settings(null).expect(401);
      await turn(null, { enabled: false }).expect(401);
    });

    it.each([undefined, null, 'false', 0, 1, {}, []])('refuses %p (must be true or false)', async (bad) => {
      await turn('root', { enabled: bad }).expect(400);
      expect(await service.isEnabled()).toBe(true);
    });

    it('off: logins still work but nothing is recorded', async () => {
      const res = await turn('root', { enabled: false }).expect(200);
      expect(res.body).toMatchObject({ enabled: false, changed_by_name: 'root' });
      expect(res.body.changed_at).toBeTruthy();
      const before = await count('staff');
      const total = await logs.countDocuments({});
      const loginRes = await login('staff').expect(201);
      expect(loginRes.body.accessToken).toBeTruthy();
      expect(loginRes.body.accessLogId ?? null).toBeNull();
      expect(await count('staff')).toBe(before);
      expect(await logs.countDocuments({})).toBe(total);
    });

    it('off: a login made earlier can no longer get a location', async () => {
      const fresh = await logs.create({ user: new Types.ObjectId(ids['staff']), username: 'staff', login_at: new Date() });
      await where('staff', String(fresh._id), here).expect(404);
      expect((await logs.findById(fresh._id).lean<any>()).location_status).toBe('pending');
    });

    it('off: the list of old records is still readable by the superadmin', async () => {
      expect((await list('root').expect(200)).body.total).toBeGreaterThan(0);
    });

    it('off: a wrong password still fails the same way', async () => {
      await login('staff', 'wrong').expect(401);
    });

    it('on again: recording and locations work again', async () => {
      const res = await turn('root', { enabled: true }).expect(200);
      expect(res.body.enabled).toBe(true);
      const before = await count('lead');
      const loginRes = await login('lead').expect(201);
      expect(loginRes.body.accessLogId).toBeTruthy();
      expect(await count('lead')).toBe(before + 1);
      tokens.lead = loginRes.body.accessToken;
      await where('lead', loginRes.body.accessLogId, here).expect(201);
    });

    it('stays off after it was saved (one row, not many)', async () => {
      await turn('root', { enabled: false }).expect(200);
      await turn('root', { enabled: false }).expect(200);
      expect(await logs.db.collection('access_log_settings').countDocuments({})).toBe(1);
      expect(await service.isEnabled()).toBe(false);
      await turn('root', { enabled: true }).expect(200);
    });
  });
});
