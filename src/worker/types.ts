export interface PublicUser {
  id: number;
  username: string;
  displayName: string;
  role: string;
}

export interface AuthUser extends PublicUser {
  token: string;
}

export interface WorkerAppEnv {
  Bindings: Env;
  Variables: {
    authUser: AuthUser;
  };
}
