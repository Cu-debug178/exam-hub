import { Hono } from 'hono';
import type { WorkerAppEnv } from '../types';

/** Stub router for Module 1/2 admin registration-policy, unified codes & privilege-user routes (owned by be-auth). */
export const adminCodesRoutes = new Hono<WorkerAppEnv>();
