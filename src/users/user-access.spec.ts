import { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { MongooseModule, getModelToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { Model, Types } from 'mongoose';
import * as request from 'supertest';
import { AuthModule } from 'src/auth/auth.module';
import { Branch, BranchSchema } from 'src/branches/branch.schema';

// Runs against a throwaway MongoDB. Set TEST_MONGO_URI; skipped otherwise.
const uri = process.env.TEST_MONGO_URI;
const describeDb = uri ? describe : describe.skip;

describeDb('who may create, change and delete users', () => {
  let app: INestApplication;
  let server: any;
  let users: Model<any>;
  let branches: Model<any>;
  const A = new Types.ObjectId();
  const B = new Types.ObjectId();
  const ids: Record<string, string> = {};
  const tokens: Record<string, string> = {};

  const people: [string, string, Types.ObjectId][] = [
    ['root', 'superadmin', A],
    ['adminA', 'admin', A],
    ['adminA2', 'admin', A],
    ['leadA', 'teamlead', A],
    ['staffA', 'employee', A],
    ['adminB', 'admin', B],
    ['staffB', 'employee', B],
  ];
  const body = (over: any = {}) => ({
    first_name: 'N', last_name: 'T', email: 'n@test.local', mobile: '9000000000',
    username: 'new' + new Types.ObjectId(), password: 'secret1', password_text: 'secret1',
    role: 'employee', ...over,
  });
  const as = (who: string | null, r: request.Test) =>
    who ? r.set('authorization', 'Bearer ' + tokens[who]) : r;
  const create = (who: string, data: any) => as(who, request(server).post('/users').send(data));
  const patch = (who: string | null, target: string, data: any) =>
    as(who, request(server).patch('/users/' + (ids[target] ?? target)).send(data));
  const remove = (who: string | null, target: string) =>
    as(who, request(server).delete('/users/' + (ids[target] ?? target)));
  const read = (who: string) => users.findById(ids[who]).lean<any>();
  const snapshot = async () => JSON.stringify(await users.find().sort({ _id: 1 }).lean());

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        MongooseModule.forRoot(uri + '_users'),
        MongooseModule.forFeature([{ name: Branch.name, schema: BranchSchema }]),
        AuthModule,
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    server = app.getHttpServer();
    users = app.get(getModelToken('User'), { strict: false });
    branches = app.get(getModelToken('Branch'));
  }, 60000);

  // every test starts from the same people
  beforeEach(async () => {
    await users.deleteMany({});
    await branches.deleteMany({});
    await branches.create(
      [A, B].map((_id) => ({ _id, name: String(_id), address: 'x', max_users: 50, expiry_date: new Date('2099-01-01') })),
    );
    for (const [username, role, branch] of people) {
      const u = await users.create(body({ username, role, branch }));
      ids[username] = String(u._id);
      const res = await request(server).post('/auth/login').send({ username, password: 'secret1' }).expect(201);
      tokens[username] = res.body.accessToken;
    }
  });

  afterAll(async () => {
    await users?.db.dropDatabase().catch(() => undefined);
    await app?.close();
  }, 60000);

  describe.each(['leadA', 'staffA', 'staffB'])('%s (not a manager)', (who) => {
    it('cannot create, change or delete anyone, themselves included', async () => {
      const before = await snapshot();
      await create(who, body({ branch: String(A) })).expect(403);
      for (const target of [who, 'root', 'adminA', 'staffA', 'staffB']) {
        await patch(who, target, { role: 'superadmin' }).expect(403);
        await patch(who, target, { password: 'taken1' }).expect(403);
        await remove(who, target).expect(403);
      }
      await patch(who, who, { $set: { role: 'superadmin' } }).expect(403);
      expect(await snapshot()).toBe(before);
    });
  });

  it('nothing works without logging in', async () => {
    await patch(null, 'staffA', { role: 'admin' }).expect(401);
    await remove(null, 'staffA').expect(401);
    await request(server).post('/users').send(body()).expect(401);
  });

  describe('an admin', () => {
    it('edits an employee the way the edit screen sends it', async () => {
      await patch('adminA', 'staffA', {
        first_name: 'Changed', last_name: 'T', mobile: '9111111111', email: 'c@test.local',
        username: 'staffA', password: 'newpass1', password_text: 'newpass1',
        role: 'employee', target: '500', teamlead: ids.leadA,
      }).expect(200);
      expect(await read('staffA')).toMatchObject({ first_name: 'Changed', target: 500, role: 'employee' });
      await request(server).post('/auth/login').send({ username: 'staffA', password: 'newpass1' }).expect(201);
    });

    it.each(['teamlead', 'employee', 'admin'])('can give the role "%s" in their company', async (role) => {
      await patch('adminA', 'staffA', { role }).expect(200);
      expect((await read('staffA')).role).toBe(role);
    });

    it('creates users, always in their own company', async () => {
      const res = await create('adminA', body({ branch: String(B), teamlead: ids.leadA })).expect(201);
      expect(String(res.body.branch)).toBe(String(A));
    });

    it('deletes a user of their company', async () => {
      await remove('adminA', 'staffA').expect(200);
      expect(await read('staffA')).toBeNull();
    });

    it.each([
      ['make an employee superadmin', 'staffA', { role: 'superadmin' }],
      ['make themselves superadmin', 'adminA', { role: 'superadmin' }],
      ['use $set to get around the check', 'staffA', { $set: { role: 'superadmin' } }],
      ['use $rename to get around the check', 'staffA', { $rename: { first_name: 'role' } }],
      ['send the role as a list', 'staffA', { role: ['superadmin'] }],
      ['give a made-up role', 'staffA', { role: 'owner' }],
      ['reset the superadmin password', 'root', { password: 'taken1' }],
      ['edit a user of another company', 'staffB', { first_name: 'x' }],
      ['edit the admin of another company', 'adminB', { password: 'taken1' }],
      ['move a user to another company', 'staffA', { branch: String(B) }],
      ['remove a user from every company', 'staffA', { branch: null }],
    ])('cannot %s', async (_, target, data) => {
      const before = await snapshot();
      await patch('adminA', target, data).expect(403);
      expect(await snapshot()).toBe(before);
    });

    it('cannot create a superadmin', async () => {
      const before = await snapshot();
      await create('adminA', body({ role: 'superadmin' })).expect(403);
      expect(await snapshot()).toBe(before);
    });

    it('cannot delete the superadmin or another company\'s user', async () => {
      const before = await snapshot();
      await remove('adminA', 'root').expect(403);
      await remove('adminA', 'staffB').expect(403);
      await remove('adminA', 'adminB').expect(403);
      expect(await snapshot()).toBe(before);
    });
  });

  describe('the superadmin', () => {
    it('creates an admin for any company, as the admin screen does', async () => {
      const res = await create('root', body({ role: 'admin', branch: String(B) })).expect(201);
      expect(String(res.body.branch)).toBe(String(B));
    });

    it('edits an admin, moves them, and deletes users', async () => {
      await patch('root', 'adminA', { first_name: 'x', branch: String(B), role: 'admin' }).expect(200);
      expect(String((await read('adminA')).branch)).toBe(String(B));
      await remove('root', 'staffB').expect(200);
    });

    it('is the only one who can make another superadmin', async () => {
      await patch('root', 'adminB', { role: 'superadmin' }).expect(200);
      expect((await read('adminB')).role).toBe('superadmin');
    });
  });

  it('an id that does not exist is "not found"', async () => {
    for (const target of ['abc', String(new Types.ObjectId())]) {
      await patch('adminA', target, { first_name: 'x' }).expect(404);
      await remove('root', target).expect(404);
    }
  });

  it('everyone can still change their own password', async () => {
    await as('staffA', request(server).post('/users/change-password'))
      .send({ old_password: 'secret1', password: 'mine1234' })
      .expect(201);
    await request(server).post('/auth/login').send({ username: 'staffA', password: 'mine1234' }).expect(201);
  });
});
