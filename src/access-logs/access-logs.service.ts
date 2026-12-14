import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  AccessLog,
  AccessLogSetting,
  ACCESS_LOG_KEEP_DAYS,
  LOCATION_STATUSES,
} from './access-log.schema';

// The browser has this long after a login to send the location.
export const LOCATION_WINDOW_MS = 10 * 60 * 1000;

export interface AccessLogQuery {
  page?: string;
  size?: string;
  branch?: string;
  q?: string;
  from?: string;
  to?: string;
}

const SETTING_KEY = 'login-tracking';

const DAY_MS = 24 * 60 * 60 * 1000;

// midnight India time at the start of "YYYY-MM-DD"
function dayStart(text: string): Date {
  const valid =
    typeof text === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(text) &&
    !isNaN(new Date(text + 'T00:00:00Z').getTime()) &&
    new Date(text + 'T00:00:00Z').toISOString().slice(0, 10) === text;
  if (!valid) {
    throw new BadRequestException('dates must look like 2025-01-31');
  }
  return new Date(text + 'T00:00:00+05:30');
}

const isNumberBetween = (value: unknown, min: number, max: number) =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  value >= min &&
  value <= max;

@Injectable()
export class AccessLogsService {
  constructor(
    @InjectModel(AccessLog.name) private readonly model: Model<AccessLog>,
    @InjectModel(AccessLogSetting.name)
    private readonly settingModel: Model<AccessLogSetting>,
  ) {}

  /** Is login tracking on? No saved switch means on. */
  async isEnabled(): Promise<boolean> {
    const setting = await this.settingModel
      .findOne({ key: SETTING_KEY })
      .lean();
    return setting ? setting.enabled !== false : true;
  }

  async getSettings() {
    const setting: any = await this.settingModel
      .findOne({ key: SETTING_KEY })
      .lean();
    return {
      enabled: setting ? setting.enabled !== false : true,
      changed_by_name: setting?.changed_by_name ?? '',
      changed_at: setting?.changed_at ?? null,
    };
  }

  /** Superadmin turns login tracking on or off. */
  async setEnabled(enabled: unknown, user: any) {
    if (typeof enabled !== 'boolean') {
      throw new BadRequestException('enabled must be true or false');
    }
    const name = [user?.first_name, user?.last_name]
      .filter((x) => x)
      .join(' ');
    await this.settingModel.updateOne(
      { key: SETTING_KEY },
      {
        $set: {
          enabled,
          changed_by: Types.ObjectId.isValid(user?.userId)
            ? new Types.ObjectId(user.userId)
            : null,
          changed_by_name: name || user?.username || '',
          changed_at: new Date(),
        },
      },
      { upsert: true },
    );
    return this.getSettings();
  }

  /**
   * Saves one successful login and returns the id of the record. Returns null
   * (and saves nothing) while a superadmin has login tracking turned off.
   */
  async record(
    user: any,
    client: { ip?: string; userAgent?: string },
    when = new Date(),
  ): Promise<string | null> {
    if (!(await this.isEnabled())) {
      return null;
    }
    const branchId = user?.branch?._id ?? user?.branch ?? null;
    const created = await this.model.create({
      user: user._id,
      username: user.username ?? '',
      name: [user.first_name, user.last_name].filter((x) => x).join(' '),
      role: user.role ?? '',
      branch: branchId,
      branch_name: user?.branch?.name ?? '',
      login_at: when,
      ip: client.ip ?? '',
      user_agent: String(client.userAgent ?? '').slice(0, 300),
    });
    return String(created._id);
  }

  /**
   * Adds the location to a login record. Only the person who logged in can do
   * it, only once, and only shortly after the login, so history cannot be
   * rewritten later.
   */
  async saveLocation(id: string, userId: string, body: any, now = new Date()) {
    if (!(await this.isEnabled())) {
      throw new NotFoundException('Login tracking is turned off');
    }
    const status = body?.status;
    if (status === 'pending' || !LOCATION_STATUSES.includes(status)) {
      throw new BadRequestException('unknown location status');
    }
    const update: any = { location_status: status };
    if (status === 'captured') {
      const { latitude, longitude, accuracy } = body;
      if (
        !isNumberBetween(latitude, -90, 90) ||
        !isNumberBetween(longitude, -180, 180)
      ) {
        throw new BadRequestException('latitude or longitude is not valid');
      }
      update.latitude = latitude;
      update.longitude = longitude;
      update.accuracy = isNumberBetween(accuracy, 0, 1e8)
        ? Math.round(accuracy)
        : null;
    }

    const saved =
      Types.ObjectId.isValid(id) && Types.ObjectId.isValid(userId)
        ? await this.model.findOneAndUpdate(
            {
              _id: new Types.ObjectId(id),
              user: new Types.ObjectId(userId),
              location_status: 'pending',
              login_at: { $gte: new Date(now.getTime() - LOCATION_WINDOW_MS) },
            },
            { $set: update },
          )
        : null;
    if (!saved) {
      throw new NotFoundException('No login is waiting for a location');
    }
    return { saved: true };
  }

  /** Newest first. Dates are whole days in India time, both ends included. */
  async list(query: AccessLogQuery, options: { hideRoles?: string[] } = {}) {
    const page = Math.max(0, Math.floor(Number(query.page)) || 0);
    const size = Math.min(
      100,
      Math.max(1, Math.floor(Number(query.size)) || 25),
    );

    const filter: any = {};
    if (options.hideRoles?.length) {
      filter.role = { $nin: options.hideRoles };
    }
    if (query.branch) {
      if (!Types.ObjectId.isValid(query.branch)) {
        throw new BadRequestException('branch is not valid');
      }
      filter.branch = new Types.ObjectId(query.branch);
    }
    if (query.q !== undefined && String(query.q).trim()) {
      // plain text search: special characters mean themselves
      const text = String(query.q)
        .trim()
        .slice(0, 100)
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const like = { $regex: text, $options: 'i' };
      filter.$or = [{ username: like }, { name: like }, { ip: like }];
    }
    // the 90-day delete runs in the background, so hide older rows here too
    const oldest = new Date(Date.now() - ACCESS_LOG_KEEP_DAYS * DAY_MS);
    const range: any = { $gte: oldest };
    if (query.from) {
      const from = dayStart(query.from);
      if (from > oldest) range.$gte = from;
    }
    if (query.to) {
      range.$lt = new Date(dayStart(query.to).getTime() + DAY_MS);
    }
    filter.login_at = range;

    const [data, total] = await Promise.all([
      this.model
        .find(filter)
        .sort({ login_at: -1, _id: -1 })
        .skip(page * size)
        .limit(size)
        .lean(),
      this.model.countDocuments(filter),
    ]);
    return { data, total, keepDays: ACCESS_LOG_KEEP_DAYS };
  }
}
