import type { NextFunction, Request, Response } from 'express';
import { jwtVerify, SignJWT } from 'jose';
import { env } from './config';

export const roles = ['candidate', 'controller', 'board', 'finance', 'expert', 'hub', 'helpdesk', 'department'] as const;
export type Role = (typeof roles)[number];

export interface Principal {
  subject: string;
  role: Role;
}

const secret = () => new TextEncoder().encode(env('AUTH_SECRET'));

export async function signToken(principal: Principal, expiresIn = '8h') {
  return new SignJWT({ role: principal.role })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(principal.subject)
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(secret());
}

export async function verifyToken(token: string): Promise<Principal> {
  const { payload } = await jwtVerify(token, secret(), { algorithms: ['HS256'] });
  if (!payload.sub || !roles.includes(payload.role as Role)) throw new Error('Invalid token');
  return { subject: payload.sub, role: payload.role as Role };
}

export function requireRole(...allowed: Role[]) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const token = req.headers.authorization?.replace(/^Bearer /, '');
    if (!token) return res.status(401).json({ error: 'Authentication required' });
    let principal: Principal;
    try {
      principal = await verifyToken(token);
    } catch {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }
    if (!allowed.includes(principal.role)) return res.status(403).json({ error: 'Not allowed for this role' });
    res.locals.principal = principal;
    next();
  };
}
