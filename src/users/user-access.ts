import { ForbiddenException } from '@nestjs/common';
import { Role } from 'src/auth/roles.enum';

// What an admin may give to someone. Only superadmin can make a superadmin.
const ADMIN_MAY_GIVE: string[] = [Role.Admin, Role.TeamLead, Role.Employee];

/**
 * Who may create, change or delete which user. Superadmin may do anything.
 * An admin may only work inside their own company, never on a superadmin, and
 * can never make anyone a superadmin. Nobody else may manage users.
 *
 * actor:  the caller, from the verified login token
 * target: the user being changed or deleted (not given when creating)
 * body:   what the caller wants to write (not given when deleting)
 */
export function assertMayManageUser(
  actor: any,
  target?: { role?: string; branch?: any } | null,
  body?: Record<string, any>,
): void {
  const deny = (why: string): never => {
    throw new ForbiddenException(why);
  };

  // "$set", "$rename" and the like would reach fields around the checks below
  if (Object.keys(body ?? {}).some((k) => k.startsWith('$') || k.includes('.'))) {
    deny('That change is not allowed');
  }

  if (actor?.role === Role.SuperAdmin) return;
  if (actor?.role !== Role.Admin) deny('You are not allowed to manage users');

  const own = String(actor.branch?._id ?? actor.branch ?? '');
  if (!own) deny('Your account is not linked to a company');

  if (target) {
    if (target.role === Role.SuperAdmin) {
      deny('You are not allowed to change this account');
    }
    if (String(target.branch?._id ?? target.branch ?? '') !== own) {
      deny('This user belongs to another company');
    }
  }

  if (body) {
    if (body.role !== undefined && !ADMIN_MAY_GIVE.includes(body.role)) {
      deny('You are not allowed to give this role');
    }
    // when creating, the company is set to the admin's own by the service
    if (target && body.branch !== undefined && String(body.branch) !== own) {
      deny('You cannot move a user to another company');
    }
  }
}
