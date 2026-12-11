import { BadRequestException, Injectable, Optional } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { Connection, Model, Types } from 'mongoose';
import { Attendance, AttendanceDocument } from './attendance.schema';
import { attendanceDate } from 'src/common/time.util';

const oid = (id: any) => new Types.ObjectId(String(id));

@Injectable()
export class AttendanceService {
  constructor(
    @InjectModel(Attendance.name)
    private readonly model: Model<AttendanceDocument>,
    // only the report needs it, to list people who never logged in
    @Optional() @InjectConnection() private readonly connection?: Connection,
  ) {}

  /**
   * A successful login. The first login of the attendance day creates the
   * row and fixes the first-login time; later logins that day only raise the
   * count. Safe when two logins arrive at the same moment.
   */
  async recordLogin(
    userId: string,
    branchId: string,
    now: Date = new Date(),
  ): Promise<AttendanceDocument> {
    const filter = { user: oid(userId), date: attendanceDate(now) };
    const update = {
      $setOnInsert: { branch: oid(branchId) },
      $min: { first_login_at: now }, // earliest wins even if requests race
      $max: { last_login_at: now },
      $inc: { login_count: 1 },
    };
    const options = { upsert: true, new: true };

    try {
      return await this.model.findOneAndUpdate(filter, update, options);
    } catch (err: any) {
      // two first logins at once: one insert wins, the other retries as an update
      if (err?.code !== 11000) {
        throw err;
      }
      return this.model.findOneAndUpdate(filter, update, options);
    }
  }

  /** Who logged in on an attendance day, earliest first. */
  async list(date: string, branch?: string) {
    const filter: Record<string, any> = { date };
    if (branch) {
      filter.branch = oid(branch);
    }
    const data = await this.model
      .find(filter)
      .sort({ first_login_at: 1 })
      .populate('user', 'username first_name last_name role mobile')
      .populate('branch', 'name')
      .lean()
      .exec();
    return { date, data, total: data.length };
  }

  /**
   * Who logged in during a range of attendance days (one day when `to` is
   * left out): the earliest first-login and how many of the days they were
   * present. Limited to some people and/or one company when asked.
   */
  async rangeSummary(
    from: string,
    to: string = from,
    options: { branch?: string; users?: string[] } = {},
  ): Promise<{ user: string; first_login_at: Date; days_present: number }[]> {
    const match: Record<string, any> = { date: { $gte: from, $lte: to } };
    if (options.branch) {
      match.branch = oid(options.branch);
    }
    if (options.users) {
      match.user = { $in: options.users.map(oid) };
    }
    const rows = await this.model.aggregate([
      { $match: match },
      {
        $group: {
          _id: '$user',
          first_login_at: { $min: '$first_login_at' },
          days_present: { $sum: 1 },
        },
      },
    ]);
    return rows.map((r) => ({
      user: String(r._id),
      first_login_at: r.first_login_at,
      days_present: r.days_present,
    }));
  }

  /** Ids of the people who logged in on an attendance day. */
  async loggedInUserIds(date: string, branch?: string): Promise<string[]> {
    const filter: Record<string, any> = { date };
    if (branch) {
      filter.branch = oid(branch);
    }
    const rows = await this.model.find(filter).select('user').lean().exec();
    return rows.map((r: any) => String(r.user));
  }

  /** Every day from `from` to `to`, both included, as "YYYY-MM-DD". */
  static daysBetween(from: string, to: string): string[] {
    const days: string[] = [];
    const end = new Date(to + 'T00:00:00Z').getTime();
    for (
      let t = new Date(from + 'T00:00:00Z').getTime();
      t <= end;
      t += 24 * 60 * 60 * 1000
    ) {
      days.push(new Date(t).toISOString().slice(0, 10));
    }
    return days;
  }

  /**
   * The attendance of every person for a range of attendance days: who was
   * there on which day (first and last login, how many logins), and how many
   * days they were present or absent. People who never logged in are listed
   * too (all absent). One company, or every company when `branch` is left out.
   */
  async report(from: string, to: string, branch?: string) {
    const days = AttendanceService.daysBetween(from, to);
    const match: Record<string, any> = { date: { $gte: from, $lte: to } };
    if (branch) match.branch = oid(branch);
    const rows: any[] = await this.model.find(match).lean().exec();

    const people = new Map<string, any>();
    if (this.connection) {
      const userFilter: Record<string, any> = {
        role: { $in: ['employee', 'teamlead', 'admin'] },
      };
      if (branch) userFilter.branch = oid(branch);
      const users: any[] = await this.connection
        .model('User')
        .find(userFilter)
        .select('username first_name last_name role branch')
        .lean()
        .exec();
      users.forEach((u) => people.set(String(u._id), u));
      // someone who logged in but is not in the list above (another role, or
      // moved company): still shown, because they were there
      const missing = [...new Set(rows.map((r) => String(r.user)))].filter(
        (id) => !people.has(id),
      );
      if (missing.length) {
        const more: any[] = await this.connection
          .model('User')
          .find({ _id: { $in: missing.map(oid) } })
          .select('username first_name last_name role branch')
          .lean()
          .exec();
        more.forEach((u) => people.set(String(u._id), u));
      }
    }

    const branchIds = [
      ...new Set([...people.values()].map((u) => String(u.branch ?? ''))),
    ].filter((id) => Types.ObjectId.isValid(id));
    const names = new Map<string, string>();
    if (this.connection && branchIds.length) {
      const found: any[] = await this.connection
        .model('Branch')
        .find({ _id: { $in: branchIds.map(oid) } })
        .select('name')
        .lean()
        .exec();
      found.forEach((b) => names.set(String(b._id), b.name));
    }

    const byUser = new Map<string, Record<string, any>>();
    for (const r of rows) {
      const key = String(r.user);
      const logins = byUser.get(key) ?? {};
      logins[r.date] = {
        first_login_at: r.first_login_at,
        last_login_at: r.last_login_at,
        login_count: r.login_count,
      };
      byUser.set(key, logins);
    }

    const data = [...people.values()].map((u) => {
      const logins = byUser.get(String(u._id)) ?? {};
      const present = Object.keys(logins).length;
      return {
        _id: u._id,
        username: u.username ?? '',
        name: [u.first_name, u.last_name].filter((x) => x).join(' '),
        role: u.role ?? '',
        branch_name: names.get(String(u.branch ?? '')) ?? '',
        days_present: present,
        days_absent: days.length - present,
        logins,
      };
    });
    data.sort(
      (a, b) =>
        a.branch_name.localeCompare(b.branch_name) ||
        a.username.localeCompare(b.username),
    );
    return { from, to, days, data, total: data.length };
  }
}
