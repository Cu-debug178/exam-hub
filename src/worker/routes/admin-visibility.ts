import { Hono } from 'hono';
import type { WorkerAppEnv } from '../types';

/** Stub router for Module 3B admin visibility routes (owned by be-ops). */
export const adminVisibilityRoutes = new Hono<WorkerAppEnv>();
