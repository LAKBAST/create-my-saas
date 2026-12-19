import { SetMetadata } from '@nestjs/common';

export const SKIP_RATE_LIMIT = 'skip-rate-limit';
export const SkipRateLimit = () => SetMetadata(SKIP_RATE_LIMIT, true);
