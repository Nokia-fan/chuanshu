<p align="center"><strong>穿书 · Web</strong>　·　<a href="README.en.md">English</a>　·　<a href="https://github.com/Nokia-fan/chuanshu/releases/tag/v0.2.1">v0.2.1 更新记录</a></p>

<p align="center"><img src="docs/assets/storefront.jpg" alt="穿书。读到这一页，你会怎么选？在浏览器里扮演书中人，给故事另一个结局。" width="100%"></p>

<p align="center">
  <a href="https://github.com/Nokia-fan/chuanshu/releases/download/v0.2.1/Chuanshu-Web-v0.2.1-windows-x64.zip"><img src="docs/assets/windows.png" width="46%" alt="下载 Windows x64 版，含 Node.js，解压即用"></a>
  <a href="https://github.com/Nokia-fan/chuanshu/releases/download/v0.2.1/Chuanshu-Web-v0.2.1.zip"><img src="docs/assets/download.png" width="46%" alt="下载通用 Web 版，需自备 Node.js 24"></a>
</p>

<p align="center"><b>本地阅读 × AI 互动故事</b>　·　MIT 开源<br>离线阅读与搜索　·　AI 需自备模型连接</p>

<p align="center"><a href="#第一次游玩">安装开局</a> · <a href="docs/try.md">试读短文</a> · <a href="docs/guide.md">图解玩法</a> · <a href="#数据与隐私">隐私</a></p>

## 今晚试读　《寄自明天的信》

晚上八点五十九分，雾港的末班船就要离岸。许棠替你把灯举高了些。信封上是你自己的笔迹，邮戳上却印着明天的日期。

> 许棠问你，“现在拆，还是上了船再看？”

<p align="center">
  <a href="docs/ashore.md"><img src="docs/assets/take-letter.png" alt="选择一，留在岸上拆信" width="48%"></a>
  <a href="docs/aboard.md"><img src="docs/assets/take-ferry.png" alt="选择二，登上末班船" width="48%"></a>
</p>

**点图选一条路，在 GitHub 看这一轮的结果。** 安装后，你还可以自己写第三种行动。比如把信递给船工，问他昨晚有没有见过另一个你。

<sub>取自穿书实际界面。试读使用原创短文、虚构角色和模拟回复，点击不会调用模型。截图中的用量仅供演示。</sub>

**v0.2.1**　关闭思考时，角色生成和问答会忽略上次的强度与预算。生成角色的上下文上限移到了「高级设置」，留空自动适配。[查看设置说明](docs/guide.md#控制思考和上下文)

## 这一次，带他们去另一本书

![从多部作品中搜索同一个人，再用修改式生成补写经历](docs/assets/find-a-character.jpg)

在《雾港夜航》里，许棠只出现了几行。把《旧城来信》也勾上，你才知道，她曾经捞起过那枚沉进江底的铜印。

- **一起找。** 按作品勾选章节，点 × 排除不需要的章节。用正则时也能选择作品范围，先看命中片段和上下文，再决定要送哪些原文。
- **一起生成，分别挑选。** 一次输入多个人名，查看原文覆盖率。缺资料时选「补充式生成」，想改写已有词条时选「修改式生成」，看过预览再决定。
- **带着故事换书。** 在扮演侧栏的「原文」里切换同工作区的作品，角色、关系和对话仍留在当前存档。还想让旧档里的人也来？可以从名册引渡。

[查看跨书检索、排除章节与角色编辑的完整截图 →](docs/guide.md#跨书找人)

## 实机画面

| [从书页开始](docs/assets/screens/reader.png) | [选定开场时间与地点](docs/assets/screens/new-story.png) | [和同场角色交谈](docs/assets/screens/story.png) |
| :---: | :---: | :---: |
| [![按章阅读与目录](docs/assets/screens/reader.png)](docs/assets/screens/reader.png) | [![新建故事](docs/assets/screens/new-story.png)](docs/assets/screens/new-story.png) | [![渡口对话与角色详情](docs/assets/screens/story.png)](docs/assets/screens/story.png) |
| [对照原文推进](docs/assets/screens/source-night.png) | [管理故事记忆](docs/assets/screens/memory.png) | [撤回后再选一次](docs/assets/screens/undo.png) |
| [![深色模式下的原文窗口](docs/assets/screens/source-night.png)](docs/assets/screens/source-night.png) | [![记忆与压缩设置](docs/assets/screens/memory.png)](docs/assets/screens/memory.png) | [![撤回当前回合与取消撤回](docs/assets/screens/undo.png)](docs/assets/screens/undo.png) |

![手机竖屏，点输入框上方的人名，查看动作、表情和随身物品](docs/assets/mobile.jpg)

电脑上，一边对话，一边翻原文、看人物。手机竖屏时，点输入框上方的人名就能打开顶部浮窗。还可以在角色、原文、章节、记忆和设置之间切换。

[手机亮色](docs/assets/screens/day.png)　·　[手机深色](docs/assets/screens/cast.png)　·　[平板布局](docs/assets/screens/tablet.png)　·　[更多玩法截图](docs/guide.md)

## 第一次游玩

| 下载 | 解压后怎么打开 |
| --- | --- |
| [Windows x64 版](https://github.com/Nokia-fan/chuanshu/releases/download/v0.2.1/Chuanshu-Web-v0.2.1-windows-x64.zip) | 自带 Node.js。完整解压，双击 `Start.cmd`，等浏览器打开。游玩时保留终端窗口。 |
| [通用 Web 版](https://github.com/Nokia-fan/chuanshu/releases/download/v0.2.1/Chuanshu-Web-v0.2.1.zip) | 安装 [Node.js](https://nodejs.org/en/download) 24.19.0 或更新的 24.x 版本。在解压目录运行 `node server.mjs`。Windows 也可双击 `Start.cmd`。 |

两个包都无需安装 npm 依赖。浏览器没自动打开时，访问 [本机页面](http://127.0.0.1:4177)。按 `Ctrl+C` 停止服务。[版本记录和校验值](https://github.com/Nokia-fan/chuanshu/releases/tag/v0.2.1)

1. **导入作品。** 点「工作区」旁的 ＋，再点「导入作品」。选一本有权使用的小说，或解压[两篇原创试读 TXT](https://github.com/Nokia-fan/chuanshu/releases/download/v0.2.1/Chuanshu-Demo-v0.2.1.zip)，逐篇导入。还没有模型也能阅读和检索。
2. **设好开局。** 在「全局设置」中配置自己的模型连接。点「新建故事」，选择起始章节，填下名字、时间、地点和当前处境。
3. **走进故事。** 生成角色并挑选加入名册，或先和路过的人说句话。遇到想重来的时刻，点「存档点」，给这一刻起个名字。

**从旧版升级**　关闭旧服务，备份数据目录，将新版解压到新文件夹。沿用原来的数据目录，设置过 `CHUANSHU_WEB_DATA_DIR` 时请保留原路径。

## 还有哪些玩法

| 你想做什么 | 在穿书里怎么做 |
| --- | --- |
| 试试另一种选择 | 「撤回上一轮」可以重走一步，普通手动修改也可以撤回。在下一次行动或修改前，还可以「取消撤回」。回到更早的时刻可用[存档点](docs/assets/screens/checkpoints.png)。 |
| 让故事走快一点 | 在「原文」中调节送给模型的窗口，选固定步长或让 AI 判断前进的码点数。用[原文整合](docs/assets/screens/integrate.png)把选章和正则命中的前后文接在一起。 |
| 回到原著的情节 | 点「原文提点」，只让下一轮尽量贴近当前原文。已有分支和玩家的行动仍然有效。 |
| 摘录喜欢的句子 | 在「阅读」中选中原文，点「摘录」（正文聚焦时可按 Alt + X），再点「保存选段」。下次从「摘录 → 回到原文」定位，重新分章后仍能查看摘录。摘录仅存在当前浏览器，按工作区和作品分开，清除站点数据后会丢失。 |
| 找到准确的段落 | 「原文」中的手动推进可按段落或码点前进、后退。上下滚动只会加载更多文字。 |
| 修正分章 | 在作品库点「重新分章」，先检查预览，再确认应用。 |
| 调整人物和叙述 | 设置玩家当前处境，锁定希望保留的字段。给不同存档挂载不同文本提示词，或单独写一份。 |
| 核对模型开销 | 角色生成可查看原文覆盖率。扮演时按存档调节思考强度，每轮查看接口报告的输入、输出、推理用量与缓存命中。可用档位和用量明细取决于模型接口。 |
| 提前揭开秘密 | 角色的身份、记忆和条件反应分别管理。即使没读到揭晓的那一章，也能通过行动触发已有记忆。 |
| 留下临时人物 | 直接互动的人物可以临场出现、逐步补充资料。固定后长期保留，也可以收藏常去的地点。 |
| 共用同一个世界观 | 同一工作区的书共用角色仓库。模板可以反复加入不同故事，每个实例独立成长。 |
| 让两本书里的人相遇 | 在目标存档的「角色名册 → 引渡角色」中，多选其他存档的角色和已关注或固定的临时人物。引渡会把所选实例从原档移出，随身带走资料、关系和已知记忆。 |

## 数据与隐私

- 数据默认保存在用户主目录的 `.local/share/chuanshu-web`。关闭应用后再备份整个目录，妥善保管其中的密钥文件。
- `CHUANSHU_WEB_DATA_DIR` 可以指定新的数据目录，`CHUANSHU_WEB_PORT` 可以修改端口。更换目录后显示的是另一套书库。
- Web 界面适配电脑、平板和手机。默认启动仅供本机访问，无登录认证。**请勿直接把这个服务暴露到公网。**
- 外部模型会收到完成任务所需的原文、行动和角色上下文。服务商可能按用量收费，请先确认其数据政策和价格。

## 开发与测试

```sh
git clone https://github.com/Nokia-fan/chuanshu.git
cd chuanshu
node server.mjs
```

在源码目录使用 `npm test` 运行单元与集成测试。测试使用隔离数据和模拟模型。前端在 [public](https://github.com/Nokia-fan/chuanshu/tree/v0.2.1/public)，后端在 [server](https://github.com/Nokia-fan/chuanshu/tree/v0.2.1/server)，原文窗口、角色和状态规则在 [shared](https://github.com/Nokia-fan/chuanshu/tree/v0.2.1/shared)。

[反馈问题](https://github.com/Nokia-fan/chuanshu/issues)时请附上操作步骤、系统和浏览器版本，先移除密钥、个人存档和私有正文。

## 许可

穿书以 [MIT 许可证](LICENSE) 发布。Windows 包内的 [Node.js](https://nodejs.org/dist/v24.24.0/) 及其依赖遵循随包附带的 `runtime/LICENSE`。自行导入的文本与第三方服务遵循各自的使用条件。
