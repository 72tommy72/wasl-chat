import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module';
import { PrismaModule } from '../infrastructure/prisma/prisma.module';
import { BlocksService } from './blocks.service';
import { ContactsService } from './contacts.service';
import { ReadReceiptPolicy } from './read-receipt.policy';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';

@Module({
  imports: [PrismaModule, AuthModule],
  controllers: [UsersController],
  providers: [UsersService, BlocksService, ContactsService, ReadReceiptPolicy],
  exports: [UsersService, BlocksService, ContactsService, ReadReceiptPolicy],
})
export class UsersModule {}
