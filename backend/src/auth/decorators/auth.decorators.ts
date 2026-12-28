import { createParamDecorator, SetMetadata, type ExecutionContext } from '@nestjs/common';

import type { UserRole } from '../../generated/prisma/client';
import type { AuthenticatedRequest, AuthUser } from '../auth.types';

export const IS_PUBLIC = 'isPublic';
export const REQUIRED_ROLES = 'requiredRoles';

/**
 * Routes are authenticated by default (the access token guard is global). `@Public()` is the
 * explicit, greppable opt-out.
 */
export const Public = (): MethodDecorator & ClassDecorator => SetMetadata(IS_PUBLIC, true);

/** Restricts a route to platform roles (e.g. ADMIN). Checked after authentication. */
export const Roles = (...roles: UserRole[]): MethodDecorator & ClassDecorator =>
  SetMetadata(REQUIRED_ROLES, roles);

/** The authenticated caller. Only valid on routes that are not `@Public()`. */
export const CurrentUser = createParamDecorator(
  (_data: unknown, context: ExecutionContext): AuthUser =>
    context.switchToHttp().getRequest<AuthenticatedRequest>().user,
);
