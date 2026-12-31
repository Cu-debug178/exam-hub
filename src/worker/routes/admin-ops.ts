import { Hono } from 'hono';
import type { WorkerAppEnv } from '../types';

/** Stub router for Module 3A/3C admin ops routes (force-refresh, quota inspection, manual drain). */
export const adminOpsRoutes = new Hono<WorkerAppEnv>();
