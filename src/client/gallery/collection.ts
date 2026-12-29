// 策展样题与正式试卷分离。只在读者主动前往书架时使用公开科目 ID。
export const volumes = [
  {
    id: 'cloud', title: '云计算技术', subtitle: 'Cloud Computing',
    cloth: '#153d43', ink: '#fff2cf', foil: '#e7c185', spot: '#ff8750',
    question: '选课系统在开课时自动增加服务器，流量回落后再释放资源。这体现了云计算的哪项特性？',
    choices: ['本地存储', '弹性伸缩', '数据加密'], answer: 1,
    note: '弹性伸缩会随负载调整资源数量，既能应对高峰，也能减少闲置。',
  },
  {
    id: 'coa', title: '计算机组成原理', subtitle: 'Computer Architecture',
    cloth: '#ede4ce', ink: '#162e40', foil: '#254664', spot: '#cb492b',
    question: '一个无符号二进制数只占 8 位，它能表示的最大十进制数是多少？',
    choices: ['127', '256', '255'], answer: 2,
    note: '8 位共有 2⁸ 种组合。从 0 开始计数，最大值就是 256 减 1。',
  },
  {
    id: 'javaee', title: 'JavaEE', subtitle: 'Enterprise Java',
    cloth: '#314464', ink: '#ffefd6', foil: '#b6dbea', spot: '#f2b85a',
    question: '一个 HTTP 请求只想读取某本书的详情。按常见的接口设计，应选择哪种方法？',
    choices: ['GET', 'DELETE', 'PATCH'], answer: 0,
    note: 'GET 用于读取资源。DELETE 用于删除，PATCH 用于局部修改。',
  },
  {
    id: 'maogai', title: '毛概', subtitle: 'Theory & Practice',
    cloth: '#763432', ink: '#fff1ce', foil: '#f1cb8d', spot: '#ffb355',
    question: '调查小组发现实地数据与原来的判断不一致，哪种做法更符合实事求是的原则？',
    choices: ['只保留符合预期的记录', '核实数据并修正判断', '沿用原有结论'], answer: 1,
    note: '从实际出发，先核实材料，再依据调查结果检验和修正认识。',
  },
  {
    id: 'sqt', title: '软件质量测试', subtitle: 'Software Testing',
    cloth: '#c65830', ink: '#fff5da', foil: '#ffe1ab', spot: '#332d26',
    question: '输入框允许填写 1 到 100 的整数。想检查上限附近是否存在错误，哪组数据最合适？',
    choices: ['20、40、60', '1、2、3', '99、100、101'], answer: 2,
    note: '边界值分析关注边界内、边界上和边界外的取值。101 应被拒绝。',
  },
] as const;

export type Volume = (typeof volumes)[number];
export const folio = (index: number) => String(index + 1).padStart(2, '0');
