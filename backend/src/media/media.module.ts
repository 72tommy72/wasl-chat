import { Module } from '@nestjs/common';

import { ImageService } from './image.service';
import { MediaUrlSigner } from './media-url.signer';

@Module({
  providers: [ImageService, MediaUrlSigner],
  exports: [ImageService, MediaUrlSigner],
})
export class MediaModule {}
