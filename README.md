# 穿书 · Web 版

简体中文 · [English](README.en.md)

![穿书应用预览，左侧是书架，中间是与信使的对话，右侧是角色名册](docs/assets/preview.svg)

[![下载 Web 版](https://img.shields.io/badge/下载_Web_版-v0.1.0-176753?style=for-the-badge)](https://github.com/Nokia-fan/chuanshu/releases/latest/download/Chuanshu-Web-v0.1.0.zip)
[![Node.js](https://img.shields.io/badge/Node.js-24.19%2B%20%2824.x%29-34534d?style=for-the-badge)](https://nodejs.org/en/download)
[![MIT](https://img.shields.io/badge/License-MIT-a45f38?style=for-the-badge)](LICENSE)

**读到想改变结局的那一页，试着走进去。** 导入一本小说，选定章节，你可以扮演书中人物，也可以用自己的身份出现。拦下原本要离开的信使，问一句原书里没人问过的话，再看故事会走向哪里。

[立即下载](#立即下载) · [第一次游玩](#第一次游玩) · [主要玩法](#主要玩法) · [数据与隐私](#数据与隐私) · [开发与测试](#开发与测试)

## 立即下载

**[下载穿书 Web 版 ZIP](https://github.com/Nokia-fan/chuanshu/releases/latest/download/Chuanshu-Web-v0.1.0.zip)**　·　[版本记录与校验值](https://github.com/Nokia-fan/chuanshu/releases)

Windows、macOS 和 Linux 使用同一个压缩包。先安装 [Node.js 24](https://nodejs.org/en/download)，最低版本为 24.19.0，建议使用最新的 24.x 补丁版本。无需安装 npm 依赖。压缩包不含 Node.js、模型密钥或小说。

| 系统 | 解压后的启动方式 |
| --- | --- |
| Windows | 双击 `Start.cmd`，保留打开的终端窗口 |
| macOS / Linux | 在解压目录打开终端，运行 `node server.mjs` |

在这台电脑的浏览器打开 **[http://127.0.0.1:4177](http://127.0.0.1:4177)**。退出时在终端按 `Ctrl+C`。这个地址指向你自己的电脑，需要先启动本地服务。

## 第一次游玩

1. **选书**　在工作区导入自己有权使用的文本，打开阅读页检查章节。阅读和本地搜索无需模型。
2. **连接模型**　在设置里添加自己的模型连接。建议选择支持 JSON 输出的对话模型。
3. **进入故事**　打开「扮演」，选起始章节和玩家身份，新建一个存档。
4. **认识角色**　按人名或正则检索原文，生成候选并挑选要加入名册的角色。也可以直接尝试与场景中的路人交谈。
5. **采取行动**　写下想说的话或想做的事。重要决定前可以保存检查点，之后回来试试另一种选择。

> **试试这样开场**  
> 我没有登船。我把那封没有署名的信递给提灯的姑娘，请她看看封口的半枚月亮。

## 主要玩法

| 你想做什么 | 在穿书里怎么做 |
| --- | --- |
| 回到原著的情节 | 点「原文提点」，只让下一轮尽量贴近当前原文。已有分支和玩家的行动仍然有效。 |
| 多停留一会儿 | 在行动区选择自动推进、强制推进或本轮停留。到期的客观时间事件仍会发生。 |
| 找到准确的段落 | 在「本轮原文」里前后移一段，或输入正负数按段、码点跨章调整。预读能衔接下一章。 |
| 提前揭开秘密 | 角色的身份、记忆和条件反应分别管理。即使没读到揭晓的那一章，也能通过行动触发已有记忆。 |
| 留下临时人物 | 直接互动的人物可以临场出现、逐步补充资料。固定后长期保留，也可以收藏常去的地点。 |
| 让两本书里的人相遇 | 在目标存档的「角色名册 → 引渡角色」中，多选其他存档的角色和已关注或固定的临时人物。来源存档保持独立。 |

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

使用 `npm test` 运行单元与集成测试。测试使用隔离数据和模拟模型。前端在 [public](public)，后端在 [server](server)，原文窗口、角色和状态规则在 [shared](shared)。

[反馈问题](https://github.com/Nokia-fan/chuanshu/issues)时请附上操作步骤、系统和浏览器版本，先移除密钥、个人存档和私有正文。

## 许可

穿书以 [MIT 许可证](LICENSE) 发布。首页为使用虚构故事制作的界面示意。用户自行导入的文本与第三方服务遵循各自的使用条件。
