import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AccessLog, AccessLogSchema } from './access-log.schema';
import { AccessLogsController } from './access-logs.controller';
import { AccessLogsService } from './access-logs.service';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: AccessLog.name, schema: AccessLogSchema },
    ]),
  ],
  providers: [AccessLogsService],
  controllers: [AccessLogsController],
  exports: [AccessLogsService],
})
export class AccessLogsModule {}
