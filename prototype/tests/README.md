# 流线原型预览与复测

在仓库根目录运行 `python3 -m http.server 8765 --bind 127.0.0.1 -d prototype/restyle`。打开 [看板](http://127.0.0.1:8765/flow/) 或 [本机与设置](http://127.0.0.1:8765/flow/site.html?theme=light#/settings)。也可直接打开 `prototype/restyle/flow/index.html`。使用 HTTP 更方便复测复制、网址历史和浏览器存储。

这是静态演示。看板使用模拟采样，创建、接管、登录、安装和删除都不访问正式接口。登录页只填示例文字。新建生产实例只在当前文档里保留，刷新会丢失。`cells`、`sum` 和 `lines` 只保留看板，不包含此次流线的全站交互。

## 建议的体验顺序

1. 连点右上角的外观按钮，依次是跟随系统、深色、浅色，图标随之变化。在弧线尚未走完时再点一次，看它怎么折返。看板底部的「演示」可设为 `0.35×`。也可直接打开[浅色慢放](http://127.0.0.1:8765/flow/?theme=light&motion=slow)。系统开启减动效时，以系统设置为准。
2. 鼠标停在 `coder-14b` 名称上，核对「已停止」和「启动」不被明细遮挡。点击名称打开对应详情；点击行空白处可聚焦该实例。按 Esc 关闭明细。
3. 打开「开启生产」，在三个档位之间来回点，看右侧占用和中间的连线。手改一个启动参数再换档位，会先问一次。提交后进入详情，改上下文，底部出现保存条，再试停止和启动，看吞吐带的线尾。
4. 在「框架版本」点「获取新版本」，切换三个标签，安装一个版本，看新任务怎么插进来。「演示」里的[播放安装过程](http://127.0.0.1:8765/flow/site.html?route=frameworks&scene=install_play)可以从头看到装好，也可以中途取消、让它失败再重装；[任务的各种状态](http://127.0.0.1:8765/flow/site.html?route=frameworks&scene=install_states)一次列出全部状态。每个版本右边的菜单里有参数目录、刷新探测和删除登记。
5. 在「本机与设置」切换分区，拨一个开关再点「撤销」。开机自启里连续上移、下移，底部出现保存条，不保存就切到别的分区，目录上会留一个圆点。
6. 在全站「演示」里切换[接管推进](http://127.0.0.1:8765/flow/site.html?route=takeover&scene=switching&motion=slow)、[显存不足](http://127.0.0.1:8765/flow/site.html?route=launch&scene=oom)、[外部修改](http://127.0.0.1:8765/flow/site.html?route=detail&scene=manual_diff)、[要重存配置](http://127.0.0.1:8765/flow/site.html?route=detail&scene=resave)或[登录失效](http://127.0.0.1:8765/flow/site.html?route=login&scene=error)。Strata 有三个场景：[已准备好模型](http://127.0.0.1:8765/flow/site.html?route=launch&scene=strata)、[准备新模型](http://127.0.0.1:8765/flow/site.html?route=launch&scene=strata_prepare)、[任务的各种状态](http://127.0.0.1:8765/flow/site.html?route=launch&scene=strata_jobs)。统一端口从[第一次开启](http://127.0.0.1:8765/flow/site.html?route=settings&scene=entry_first)看起，再看[日常清单](http://127.0.0.1:8765/flow/site.html?route=settings&scene=entry_list)、[5 个标识](http://127.0.0.1:8765/flow/site.html?route=detail&scene=entry_ids)、[接过地址](http://127.0.0.1:8765/flow/site.html?route=detail&scene=entry_adopt)、[接过失败后恢复](http://127.0.0.1:8765/flow/site.html?route=detail&scene=entry_adopt_back)和[端口被占](http://127.0.0.1:8765/flow/site.html?route=detail&scene=entry_port)。管理 API 从[第一次用](http://127.0.0.1:8765/flow/site.html?route=settings&scene=keys_first)看起，再看[日常](http://127.0.0.1:8765/flow/site.html?route=settings&scene=keys_list)，顶上两排「演示」可以切换状态、让下一次操作失败。开启生产页看[标识被占](http://127.0.0.1:8765/flow/site.html?route=launch&scene=entry_taken)、[一个参数填多个值](http://127.0.0.1:8765/flow/site.html?route=launch&scene=args_multi)和[Strata 不能在线准备](http://127.0.0.1:8765/flow/site.html?route=launch&scene=strata_offline)。看板底部的「演示」里可以切换统一端口链接的五种状态。`nodemo=1` 可隐藏演示条。选择样例场景会载入对应示例，不能用它保存草稿。

## 浏览器验收

需要 Node.js 22 或更新版本及 Chrome。脚本使用 Node 内置 WebSocket 连接新建的无头 Chrome，不依赖外部 npm 包，不连接用户已打开的浏览器。macOS 默认使用系统应用目录的 Google Chrome，其余平台默认执行 `google-chrome`。用 `CHROME_BIN` 指向其他 Chrome 可执行文件。每个脚本自动启动只监听回环地址的静态站点，独立运行，不需要先启动 8765。

```sh
export FLOW_SHOTS="$(mktemp -d)"
for task in regression_test verify_flow_site verify_flow_motion verify_flow_journey \
  verify_flow_panels verify_flow_actions verify_flow_continuity verify_flow_theme verify_flow_sync verify_flow_tasks verify_flow_resave verify_flow_strata verify_flow_entry verify_flow_keys; do
  node "prototype/tests/$task.mjs" || exit 1
done
node prototype/tests/verify_restyle.mjs --full
```

| 脚本 | 核对内容 |
| --- | --- |
| `regression_test` | 共享层和四套看板 84 项行为，包括定格、告警、回退与键盘焦点。 |
| `verify_restyle --full` | 4 套看板各 15 张截图与 `boards/report.json`。 |
| `verify_flow_site` | 分区、断点、窄屏和操作确认 14 项，保存 18 张截图。其中 33 个场景各测 320 到 1440px 十种宽度，核对不溢出、只有一个实心主按钮、按钮不裁字。 |
| `verify_flow_motion` | 14 项动效过程与脚本异常检查，含 3 组 5 帧截图及 8 种宽度的顶栏坐标。 |
| `verify_flow_journey` | 19 项跨分区行为，含保存并重启、换档位确认、开关撤销，以及保留演示条时真实点击手机吸底按钮。 |
| `verify_flow_panels` | 桌面和手机的设置分区切换、旧令牌地址、草稿保留、各页过渡和快速切页，共 10 组。其中 4 组逐帧核对目录标记和内容的进度、方向和停下的时刻。 |
| `verify_flow_actions` | 悬浮明细避让、点击命中、鼠标键盘触摸、禁用和减动效。遍历部分只检查反馈层，不代替业务验收。 |
| `verify_flow_continuity` | 桌面 15 项、手机 14 项，采样切换后的高度和位置，连线、吞吐带、分区和保存条的半途反向，以及焦点归属。 |
| `verify_flow_sync` | 28 项联动检查，逐帧核对同一次操作带动的变化是否同时停下、方向一致、中途不叠字。含五种切页形状互不相同，接管、框架、连线和看板换图，以及两处「远程」菜单一致。可传 `page`、`inner`、`menu` 分三组同时跑。 |
| `verify_flow_tasks` | 8 项安装任务检查：各状态的文字和行高、手机换行、完整安装过程、重装和取消、失败第一帧可读、从面板开始安装、第一个任务、关闭动效。每项各开一个浏览器，最多同时 4 个。 |
| `verify_flow_resave` | 9 项重新保存配置检查：已停止、运行中、启动失败时的主按钮和焦点，提示条收起，没存成，中途改参数，手机换行，关闭动效。每项各开一个浏览器，最多同时 4 个。 |
| `verify_flow_strata` | 27 项 Strata 检查：选已准备好的模型、准备新模型、取消后继续、不支持的权重、在线安装，以及三个场景在六种宽度下不溢出。每项各开一个浏览器，最多同时 4 个。 |
| `verify_flow_entry` | 78 项统一端口检查：第一次开启和第二行没存成、清单增删改和换归属、五种服务状态、设置冲突和关闭、怎么调用、标识编辑、接过地址的成功、失败、拒绝和恢复失败、端口被占、标识跟随服务名、多值参数、Strata 不能在线准备、看板链接，以及十个场景在五种宽度下不溢出。可传一段名字只跑对得上的。每项各开一个浏览器，最多同时 4 个。 |
| `verify_flow_keys` | 46 项管理 API 检查：第一次用的五种情况、新建密钥、只显示一次的弹窗、复制失败、没复制就关、放弃和吊销失败、后退和切分区先拦住、二维码在五种窗口和像素比下的尺寸和放大、清单编辑和查找、监听设置的四种确认、各种服务状态，以及窄屏和深色不溢出。可传一段正则只跑对得上的。每项各开一个浏览器，最多同时 4 个。 |
| `verify_flow_theme` | 三种外观的轮换、图标和保存，真实点击明暗、折返、编辑草稿与确认保留、关闭动效、登录和浏览器降级。测试动画本身需要支持原生视图过渡的 Chrome。 |

正式页面另跑 `npm --prefix web run typecheck && npm --prefix web test && npm --prefix web run build`。不要把原型的模拟登录、测试钩子、演示地址和样例数据接到正式页面。
