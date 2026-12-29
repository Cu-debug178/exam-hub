# JavaWeb 思维导图 · 文本大纲版

> 与 `mindmap.mmd` 同一棵树，纯文本可直接背诵/打印。题量与配比来自 627 题实测统计
> （`~/workspace/javaweb-knowledge-20261228/00-共同提示词与实测统计.md`），
> 叶子挂代表题与易错钩子；知识点展开见独立任务 `../01-知识点梳理/README.md`。

- **JavaWeb 475 题**
  - **SSM 请求全链路**（吸收 V2 图谱法，裁判指定补入）
    - DispatcherServlet 前端控制器 → HandlerMapping 找 Controller → Controller 接参数
    - → Service（事务代理）→ Mapper（映射 SQL）→ DB → 视图 ModelAndView / JSON 返回
    - 四问：请求怎么进（MVC）／对象谁创建（IoC 装 Bean，默认 singleton）／事务在哪层（Service，REQUIRED）／SQL 写哪（Mapper XML 或注解，foreach 遍历集合）
    - 钩子：进门 MVC、管家 Spring、仓库 MyBatis；易错：以为 Controller 直连 DB，实际经 Service 事务层
  - **MyBatis 系 189 题 · 配比 3**
    - 核心配置：SqlSessionFactory 总开关；四件套 properties／typeAliases／environments／mappers（代表 `javaee-mock-42`）
      - environments 的 default 必须与 environment 的 id 一致（一致性空）；JDBC＋POOLED 固定词；`${key}` 填 key 不填值
    - Mapper 映射：namespace＝接口全限定名，语句 id＝方法名；resultType 实体别名，resultMap 列↔属性；关联映射一对一／一对多
    - 动态 SQL：if/where 拼条件；foreach 遍历拼 IN（mock-42 的 id 数组）
      - collection 看传参：array／list／Map 的 key／@Param 名；item 与 `#{ }` 内名同步
    - SqlSession：工厂创建会话，getMapper 拿代理；XML 映射 ≈ 注解 @Select＋script
    - MyBatis-Plus 19 题：@TableName 绑表、@TableId 主键（value 填列名）、@TableField 驼峰↔下划线（代表 `javaee-mock-41`）
      - 三层骨架：BaseMapper／IService → ServiceImpl → Controller，selectById 按主键查
  - **Spring 核心 186 题 · 配比 3**
    - IoC/DI：容器创建 Bean 并注入；构造器注入推荐（单构造器可省 @Autowired），setter 注入见 `javaee-selftest-471`，字段注入 @Autowired
      - 易错：new 出来的对象不受容器管（无注入/AOP/事务）
    - Bean 作用域：默认 singleton 单例，prototype 每次新建（钩子：默认一户一份）
    - AOP 44 题：Joinpoint 候选点／Pointcut 选中的交叉点／Aspect 切面模块／Advice 通知（前置、后置、环绕、异常、最终）（代表 `javaee-10`）
      - 钩子：候选人 Joinpoint、入选名单 Pointcut、节目 Aspect、表演 Advice；@Transactional 本质代理增强
    - 事务 28 题：Service 层开事务；传播默认 REQUIRED（有车上车）；隔离级别管并发可见性
    - Spring JDBC 19 题：JdbcTemplate 封装 JDBC 样板代码
  - **Spring MVC 105 题 · 配比 2**
    - DispatcherServlet 前端控制器：统一入口分发（中文表述多，实际权重高于英文直提 2 次）
    - 注解映射：@RequestMapping 定路径
    - 数据绑定：`?id=` 用 @RequestParam，`/{id}` 用 @PathVariable（钩子：问号 Param，斜杠 Path）
    - 拦截器 HandlerInterceptor：preHandle 返回 false 中断请求（门卫拦人）
    - JSON/RESTful：@ResponseBody 出 JSON；@RestController＝@Controller＋@ResponseBody
    - 文件上传下载等边角随刷随记
  - **JavaWeb 地基 99 题 · 配比 1.5**
    - Servlet 生命周期：init 一次、service 多次、destroy 一次（生一次、干多次、死一次）
    - 作用域：request／session／application 范围递增；Session 服务器端、Cookie 客户端
    - 转发与重定向：转发一次请求、地址不变（内部转交）；重定向两次请求、地址变（重新敲门）
    - JSP 内置对象与 EL 表达式
  - **SSM 整合 27 题 · 配比 0.5**
    - 三层分工：Controller 接参数、Service 管业务与事务、Mapper 管 SQL，Spring 统一装配
    - 配置串联：web.xml 挂 DispatcherServlet 与 Spring 监听器，Spring 扫包并装配 SqlSessionFactory/Mapper
    - 母题：mock-41（MP 三层按 id 查学生，8 空）、mock-42（核心配置＋映射，id 数组查用户）
  - **应试配比**
    - 判断 298 题（47.5%）：对占 67%，拿不准倾向判对，先找绝对化词
    - 单选 230 题（36.7%）：A57/B42/C66/D65，B 偏少，别轻易排除也别硬选
    - 填空 96 题（15.3%）：先分固定词空与一致性空
    - 应用 3 题（0.5%）：分录母题骨架优先，换主体只换表名/主键列/传参形式
    - 复习配比：MyBatis 3 : Spring 3 : MVC 2 : JavaWeb 1.5 : SSM 0.5
