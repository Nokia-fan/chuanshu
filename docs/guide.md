[穿书](../README.md)　/　图解玩法

# 一封信，两本书，三种走法

[准备试读短文](try.md)　·　[跨书找人](#跨书找人)　·　[改写角色](#改写角色)　·　[把握节奏](#把握节奏)　·　[回到分岔口](#回到分岔口)

以下画面来自隔离书库。人物和剧情为原创示例，模型回复为模拟数据，图中的用量和响应时间不能作为实际费用或性能参考。

## 跨书找人

许棠为什么认得信封上的印章？先把《雾港夜航》和《旧城来信》放进同一个工作区。打开「生成角色」，在「正则条件」旁选择「作品范围」。不勾选作品时，只搜索当前阅读的那本。

| 选作品 | 选章节 |
| --- | --- |
| [![两部作品共同检索](assets/screens/scope.png)](assets/screens/scope.png) | [![勾选第一章，排除第三章](assets/screens/chapters.png)](assets/screens/chapters.png) |
| 正则填 `许棠|贺舟`，一次查找两个人。 | 勾选想看的章节。点 × 排除，再点一次取消排除。 |

先不限定章节，保留命中前后各 500 字，点「预览原文范围」。这次两部作品共命中 6 次，重叠的上下文合并成 4 段。可以先核对原文，再决定是否生成。

[![跨书搜索预览，分书显示命中次数和片段](assets/screens/hits.png)](assets/screens/hits.png)

同一批可以生成多名人物。原文能放进模型上下文时整体送入，超出时分批提取再整合。**原文覆盖率**用于核对处理范围，人物资料仍值得逐项看一眼。

## 控制思考和上下文

- 生成角色时展开「高级设置」，问答则打开助手设置。不勾选思考时，会忽略之前设的强度和预算。扮演可按存档选择「关闭思考」。
- 如果 DeepSeek 中转接口仍然返回推理，而且支持 Responses，在「设置 → AI 连接」编辑该连接，把「思考参数适配」选为「DeepSeek · 关闭时走 Responses」。关闭时改用同一地址下的 `/responses`，开启时保留 Chat Completions。接口不支持时请切回原适配方式。应用不会自动换线路重发。
- 用量栏按接口的回报显示。若已关闭却仍有推理，会给出提示。服务商没有提供推理明细时，无法据此确认用量为零。
- 「每轮人数」用来填角色数。「高级设置 → 模型上下文上限」通常留空。需要限制时，`8K` 和 `8192` 等效。低于 1024 的手填值会改用自动适配，连接声明的限制仍会保留。上限包含提示词、原文和预留输出。

## 改写角色

许棠的身份是夜班信使，她曾捞起铜印则是一段记忆。编辑角色时，可以把两者分开。缺了原文已有的线索，选「补充式生成」。想整理写得太满的简介，选「修改式生成」，写下要求后检查预览。

[![只把认出铜印的经历移进记忆](assets/screens/revise.png)](assets/screens/revise.png)

| [编辑人物](assets/screens/character.png) | [设置文风](assets/screens/style.png) |
| --- | --- |
| [![人物资料与可锁定字段](assets/screens/character.png)](assets/screens/character.png) | [![一份单独挂载的文风](assets/screens/style.png)](assets/screens/style.png) |
| 角色的记忆记录已经发生的事。「可能性」保留条件，激活时再带入对应提示。 | 在「文本提示词库」保存多套写法，各存档可以选择不同的风格。 |

工作区的模板可以反复使用。已经跟你走过几章的人物则属于存档。**引渡会移动这个实例**，原存档中不再保留该实例，仓库模板仍可用。

## 把握节奏

想沿着线索走，打开「原文整合」，把选中的章节与正则命中片段接在一起。调节前后文，预览满意之后再使用。

[![原文整合界面，选择章节、设置前后文并预览](assets/screens/integrate.png)](assets/screens/integrate.png)

- **翻看原文**　滚动只加载更多文字。手动推进或后退可按段落、码点移动。
- **设置模型窗口**　决定每轮随提示词发送多少原文，独立于屏幕显示的长度。
- **设置自动推进**　按固定步长前进，或让 AI 决定本轮前进几码点。想让下一轮尽量贴近原著，点「原文提点」。
- **换一本书**　在「原文」切换同工作区的作品，已有的角色与对话继续留在这个故事里。

[![夜间阅读，右边对照本轮原文](assets/screens/source-night.png)](assets/screens/source-night.png)

## 回到分岔口

如果只想换句话说，撤回上一轮即可。刚调整了人物或地点，也可以撤回修改。在下一次改动前，还能取消撤回。

想分别试试三种走法，就在接信时建个存档点。回溯前，如需保留当前进展，先另外存一个点。

[![给这一刻命名为末班船开走之前](assets/screens/checkpoints.png)](assets/screens/checkpoints.png)

[留在岸上拆信](ashore.md)　·　[登上末班船](aboard.md)　·　[试试第三种走法](try.md#开场设置)

## 换块屏幕看看

桌面和平板适合对照原文。手机竖屏时，点输入栏上方的角色卡看表情和动作，收起浮窗就能把空间还给故事。这里展示的是不同屏幕布局，公开版默认仅在启动服务的电脑上开放。

<p align="center">
  <a href="assets/screens/day.png"><img alt="手机竖屏日间模式" src="assets/screens/day.png" width="24%"></a>
  <a href="assets/screens/tablet.png"><img alt="平板竖屏布局" src="assets/screens/tablet.png" width="46%"></a>
  <a href="assets/screens/cast.png"><img alt="手机夜间角色浮窗" src="assets/screens/cast.png" width="24%"></a>
</p>

[回到首页](../README.md)　·　[下载与升级](https://github.com/Nokia-fan/chuanshu/releases/tag/v0.2.1)
