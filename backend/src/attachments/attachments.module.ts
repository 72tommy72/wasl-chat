import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { EnvironmentVariables } from '../config/env.validation';
import { ConversationsModule } from '../conversations/conversations.module';
import { PrismaModule } from '../infrastructure/prisma/prisma.module';
import { MediaModule } from '../media/media.module';
import { StorageModule } from '../storage/storage.module';
import { AttachmentsController } from './attachments.controller';
import { AttachmentsService } from './attachments.service';
import { ClamAvScanner, MalwareScanner, NoMalwareScanner } from './malware-scanner';
import { UploadTmpSweeper } from './upload-cleanup';

@Module({
  imports: [PrismaModule, ConversationsModule, StorageModule, MediaModule],
  controllers: [AttachmentsController],
  providers: [
    AttachmentsService,
    UploadTmpSweeper,
    {
      provide: MalwareScanner,
      inject: [ConfigService],
      useFactory: (config: ConfigService<EnvironmentVariables, true>): MalwareScanner =>
        config.get('MALWARE_SCANNER', { infer: true }) === 'clamav'
          ? new ClamAvScanner(
              config.get('CLAMAV_HOST', { infer: true }),
              config.get('CLAMAV_PORT', { infer: true }),
            )
          : new NoMalwareScanner(),
    },
  ],
  exports: [AttachmentsService],
})
export class AttachmentsModule {}
