import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Schema as MongooseSchema } from 'mongoose';

export type AccessLogDocument = AccessLog & Document;

// Login records are deleted automatically after this many days.
export const ACCESS_LOG_KEEP_DAYS = 90;

// "pending" until the browser answers; the rest say why there is no location.
export const LOCATION_STATUSES = [
  'pending',
  'captured',
  'denied',
  'unavailable',
  'timeout',
  'unsupported',
] as const;

/**
 * One row per successful login: who, when, from which IP address and device,
 * and where (if the browser was allowed to say). Names are copied in, so the
 * history still reads correctly after a user or company is changed or removed.
 */
@Schema()
export class AccessLog {
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true })
  user: any;

  @Prop({ default: '' })
  username: string;

  @Prop({ default: '' })
  name: string;

  @Prop({ default: '' })
  role: string;

  // empty for an account that is not linked to a company (superadmin)
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Branch', default: null })
  branch: any;

  @Prop({ default: '' })
  branch_name: string;

  @Prop({ required: true })
  login_at: Date;

  @Prop({ default: '' })
  ip: string;

  @Prop({ default: '' })
  user_agent: string;

  @Prop({ type: String, enum: LOCATION_STATUSES, default: 'pending' })
  location_status: string;

  @Prop({ type: Number, default: null })
  latitude: number | null;

  @Prop({ type: Number, default: null })
  longitude: number | null;

  // how far off the position may be, in metres
  @Prop({ type: Number, default: null })
  accuracy: number | null;
}

export const AccessLogSchema = SchemaFactory.createForClass(AccessLog);

AccessLogSchema.index(
  { login_at: 1 },
  { expireAfterSeconds: ACCESS_LOG_KEEP_DAYS * 24 * 60 * 60 },
);
AccessLogSchema.index({ branch: 1, login_at: -1 });

/**
 * One row only: the superadmin's on/off switch for login tracking. No row
 * means "on", so nothing changes until a superadmin turns it off.
 */
@Schema({ collection: 'access_log_settings' })
export class AccessLogSetting {
  @Prop({ required: true, unique: true, default: 'login-tracking' })
  key: string;

  @Prop({ required: true, default: true })
  enabled: boolean;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', default: null })
  changed_by: any;

  @Prop({ default: '' })
  changed_by_name: string;

  @Prop({ type: Date, default: null })
  changed_at: Date | null;
}

export const AccessLogSettingSchema =
  SchemaFactory.createForClass(AccessLogSetting);
