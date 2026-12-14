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

describeDb('the light / dark look is kept per person', () => {
  let app: INestApplication;
  let server: any;
  let users: Model<any>;
  const A = new Types.ObjectId();
  const ids: Record<string, string> = {};
  const roles: Record<string, string> = {
    root: 'superadmin', boss: 'admin', lead: 'teamlead', staff: 'employee', other: 'employee',
  };

  const login = (username: string) =>
    request(server).post('/auth/login').send({ username, password: 'secret1' });
  const token = async (username: string) => (await login(username).expect(201)).body.accessToken;
  const save = (tok: string | null, body: any) => {
    const r = request(server).patch('/users/theme');
    if (tok) r.set('authorization', 'Bearer ' + tok);
    return r.send(body);
  };
  const stored = (who: string) => users.findById(ids[who]).lean<any>().then((u) => u.theme_mode);

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        MongooseModule.forRoot(uri + '_theme'),
        MongooseModule.forFeature([{ name: Branch.name, schema: BranchSchema }]),
        AuthModule,
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    server = app.getHttpServer();
    users = app.get(getModelToken('User'), { strict: false });
    await (app.get(getModelToken('Branch')) as Model<any>).deleteMany({});
    await (app.get(getModelToken('Branch')) as Model<any>).create({ _id: A, name: 'A', address: 'x', max_users: 50, expiry_date: new Date('2099-01-01') });
  }, 60000);

  beforeEach(async () => {
    await users.deleteMany({});
    for (const [username, role] of Object.entries(roles)) {
      const u = await users.create({
        username, role, branch: A, first_name: username, last_name: 'T', email: username + '@test.local',
        password: 'secret1', password_text: 'secret1',
      });
      ids[username] = String(u._id);
    }
  });

  afterAll(async () => {
    await users?.db.dropDatabase().catch(() => undefined);
    await app?.close();
  }, 60000);

  it('a new account has no saved look, and login says so', async () => {
    expect(await stored('staff')).toBeNull();
    expect((await login('staff').expect(201)).body.themeMode).toBeNull();
  });

  it.each(['root', 'boss', 'lead', 'staff'])('%s can save dark, and the next login brings it back', async (who) => {
    const tok = await token(who);
    await save(tok, { mode: 'dark' }).expect(200).expect({ themeMode: 'dark' });
    expect(await stored(who)).toBe('dark');
    expect((await login(who).expect(201)).body.themeMode).toBe('dark');
  });

  it('the last change is the one kept', async () => {
    const tok = await token('staff');
    await save(tok, { mode: 'dark' }).expect(200);
    await save(tok, { mode: 'light' }).expect(200);
    expect((await login('staff')).body.themeMode).toBe('light');
    await save(tok, { mode: 'dark' }).expect(200);
    expect((await login('staff')).body.themeMode).toBe('dark');
  });

  it('saving the same look twice is fine', async () => {
    const tok = await token('staff');
    await save(tok, { mode: 'dark' }).expect(200);
    await save(tok, { mode: 'dark' }).expect(200);
    expect(await stored('staff')).toBe('dark');
  });

  it('it is only for the person who saved it', async () => {
    await save(await token('staff'), { mode: 'dark' }).expect(200);
    expect(await stored('other')).toBeNull();
    expect(await stored('boss')).toBeNull();
    expect((await login('other')).body.themeMode).toBeNull();
  });

  it('nobody can save it for someone else, even by naming them', async () => {
    const tok = await token('staff');
    await save(tok, { mode: 'dark', userId: ids.other, id: ids.other, user: ids.other }).expect(200);
    expect(await stored('other')).toBeNull();
    expect(await stored('staff')).toBe('dark');
  });

  it('needs a login', async () => {
    await save(null, { mode: 'dark' }).expect(401);
    await request(server).patch('/users/theme').set('authorization', 'Bearer not-a-token').send({ mode: 'dark' }).expect(401);
    expect(await stored('staff')).toBeNull();
  });

  it.each([
    ['nothing', undefined],
    ['an empty body', {}],
    ['an unknown look', { mode: 'blue' }],
    ['a different spelling', { mode: 'DARK' }],
    ['a list', { mode: ['dark'] }],
    ['an object', { mode: { $ne: 'x' } }],
    ['a number', { mode: 1 }],
    ['an empty text', { mode: '' }],
    ['null', { mode: null }],
  ])('refuses %s', async (_, body) => {
    const tok = await token('staff');
    await save(tok, body).expect(400);
    expect(await stored('staff')).toBeNull();
  });

  it('a wrong value does not erase the one already saved', async () => {
    const tok = await token('staff');
    await save(tok, { mode: 'dark' }).expect(200);
    await save(tok, { mode: 'nope' }).expect(400);
    expect(await stored('staff')).toBe('dark');
  });

  it('saving the look changes nothing else about the person', async () => {
    const before = await users.findById(ids.staff).lean<any>();
    await save(await token('staff'), { mode: 'dark' }).expect(200);
    const after = await users.findById(ids.staff).lean<any>();
    expect({ ...after, theme_mode: null }).toEqual({ ...before, theme_mode: null });
    expect(after.role).toBe('employee');
  });

  it('an employee cannot use it to reach the user-edit route, which stays closed to them', async () => {
    const tok = await token('staff');
    await request(server).patch('/users/' + ids.staff).set('authorization', 'Bearer ' + tok).send({ role: 'superadmin' }).expect(403);
    expect((await users.findById(ids.staff).lean<any>()).role).toBe('employee');
  });

  it('a person who was removed after logging in gets "not found"', async () => {
    const tok = await token('staff');
    await users.deleteOne({ _id: ids.staff });
    await save(tok, { mode: 'dark' }).expect(404);
  });

  it('the look is not mixed up with a user called "theme"-something: user routes still work', async () => {
    const tok = await token('boss');
    await request(server).patch('/users/' + ids.staff).set('authorization', 'Bearer ' + tok).send({ first_name: 'Renamed' }).expect(200);
    expect((await users.findById(ids.staff).lean<any>()).first_name).toBe('Renamed');
  });
});
