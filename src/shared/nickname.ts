// 昵称屏蔽规则（站长要求）：含「周之父」不拦截报错，直接自动显示为「周之子」；
// 冒充站长本人（周守铜 / zhoushoutong）的名字则拦截并提示改名。
// 允许字间夹空格/标点等分隔符，避免「周 之 父」绕过。

const FATHER_RE = /周[\s·._\-]*之[\s·._\-]*父/g;

export function sanitizeNickname(name: string): string {
  return name.replace(FATHER_RE, '周之子');
}

export function isImpersonatingOwner(name: string): boolean {
  const compact = name.toLowerCase().replace(/[\s·._\-]/g, '');
  return compact.includes('周守铜') || compact.includes('zhoushoutong');
}

export const IMPERSONATION_ERROR = '这个昵称与站长重名，请换一个昵称';
