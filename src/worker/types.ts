export interface PublicUser {
  id: number;
  username: string;
  displayName: string;
  role: string;
}

export interface AuthUser extends PublicUser {
  token: string;
}

export interface AdminPrincipal {
  mode: 'secret' | 'user';
  label: string;
  user: PublicUser | null;
}

export interface WorkerBindings extends Env {
  /** Cloudflare Workers secret for `/admin` portal authentication (`wrangler secret put ADMIN_SECRET`). */
  ADMIN_SECRET?: string;
}

export interface WorkerAppEnv {
  Bindings: WorkerBindings;
  Variables: {
    authUser: AuthUser;
    adminPrincipal: AdminPrincipal;
  };
}
