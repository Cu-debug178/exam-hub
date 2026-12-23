// 昵称屏蔽规则（站长要求）：含「周之父」不拦截报错，直接自动显示为「周之子」；
// 冒充站长/管理员、脏话昵称则拦截并提示改名。
// 允许字间夹空格/标点等分隔符，避免「周 之 父」「管 理 员」绕过。

const FATHER_RE = /周[\s·._\-]*之[\s·._\-]*父/g;

export function sanitizeNickname(name: string): string {
return name.replace(FATHER_RE, '周之子');
}

function compactName(name: string): string {
// 先做周之父替换，确保它永远不被屏蔽词误拦
return sanitizeNickname(name)
.toLowerCase()
.replace(/[\s·._\-*#@!！?？,，。、/\\|()（）[\]]/g, '');
}

export function isImpersonatingOwner(name: string): boolean {
const compact = compactName(name);
return compact.includes('周守铜') || compact.includes('zhoushoutong');
}

const BLOCKED_WORDS = [
// 冒充管理身份
'管理员',
'站长',
'官方',
'客服',
'系统通知',
'admin',
'administrator',
'root',
'official',
'support',
// 脏话（只收明确辱骂词组，避免误伤正常昵称）
'傻逼',
'傻比',
'煞笔',
'操你',
'草泥马',
'他妈的',
'尼玛',
'狗东西',
'贱人',
'婊子',
'鸡巴',
'王八蛋',
'混蛋',
'畜生',
'fuck',
'shit',
'bitch',
'asshole',
];

export function nicknameBlockError(name: string): string | null {
if (isImpersonatingOwner(name)) return IMPERSONATION_ERROR;
const compact = compactName(name);
if (BLOCKED_WORDS.some((w) => compact.includes(w))) {
return '这个昵称含有不合适的词，请换一个昵称';
}
return null;
}

export const IMPERSONATION_ERROR = '这个昵称与站长重名，请换一个昵称';
