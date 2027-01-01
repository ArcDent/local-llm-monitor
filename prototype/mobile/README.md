# 手机软件样式稿

直接用浏览器打开 `prototype/mobile/index.html`。桌面窗口宽度超过 720px 时，左侧演示条可以切换场景、外观、屏幕宽度、字号与动效。手机画面内可以点击、编辑、滚动，从左边缘向右拖或按 Escape 返回。样式稿只使用虚构数据，不连接推理机器。手填绑定时不要输入真实管理密钥。

## 审阅场景

- `daily`、`focus` 展示三个模型和常用六项指标。点模型筛选按钮聚焦，再点同一项或「只看」清除。只有八项实例指标参与筛选，显卡和整机读数不随之变化。
- `empty`、`history`、`waiting` 分别展示无数据、仅历史、运行中等待采样。`one`、`two`、`four`、`six`、`seven` 展示筛选栏随模型数量变化。`eight` 和 `nine` 都有三个运行中模型，区别是有采样的生产实例数。超过三个时第三格写「其余几个」，点开菜单再选。`crowd` 含二十个生产实例。
- `picker`、`allmetrics` 可检查指标预设、复选、展开与时间范围。`overnight`、`no_cache` 展示断线后跨日时间轴与无缓存。`recovered`、`recent` 可试「划掉」或横滑。
- `ops` 的两个快捷入口是「开启生产」和「准备新模型」。演示条也可直接进入七个管理子页。`gpu8` 展示八张显卡。`detail` 可以修改端口、保存配置后确认重启。`detail_portbad` 可试换回环空闲端口。
- 「更新」组可逐一查看 16 种检查更新状态。「绑定」组可检查扫码、手填、核对与通知选择。`readonly` 展示只读权限核对页。

## 自动化检查

需要 Node.js、Chrome 和回环监听权限。在仓库根目录运行：

```sh
node prototype/mobile/tests/verify.mjs
SHOTS_DIR="$(mktemp -d)" node prototype/mobile/tests/verify.mjs
```

脚本同时检查四件事：文字对比度不低于 4.5；360、390、430 三种宽度，1 倍和 1.3 倍字号，明暗两色下每个场景有没有报错、横向溢出、文字裁断或重叠、过小的按钮；把主要操作点一遍；逐帧查内容有没有突然跳动。页面里运行的部分在 `tests/walk.mjs`。设置 `SHOTS_DIR` 后会额外输出每个场景的明暗审阅图。只在 `?test` 下提供 `Clock.reset(scene, options)`、`advanceTo(ms)`、`frame(count)`、`inject(event)`、`snapshot()`。`advanceTo` 在指定毫秒采一帧；连续播放用 `frame`，默认每秒 60 帧，可在 `reset` 时指定 `hz: 120`。

安卓核对数据等正式界面同步后再通过 `tests/export_baseline.mjs` 导出。控件的名字按旧版面写在脚本的 `nameAll` 里，导出前要先照新版面改好。
