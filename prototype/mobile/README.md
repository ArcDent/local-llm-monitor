# 手机软件样式稿

直接用浏览器打开 `prototype/mobile/index.html`。桌面窗口宽度超过 720px 时，左侧演示条可以切换场景、外观、屏幕宽度、字号与动效。手机画面内可以点击、编辑、滚动，从左边缘向右拖或按 Escape 返回。样式稿只使用虚构数据，不连接推理机器。手填绑定时不要输入真实管理密钥。

## 审阅场景

- `daily`、`focus` 展示三个模型和常用六项指标。点模型筛选按钮聚焦，再点同一项或「只看」清除。只有八项实例指标参与筛选，显卡和整机读数不随之变化。
- `empty`、`history`、`waiting` 分别展示无数据、仅历史、运行中等待采样。`one`、`two`、`four`、`six`、`seven` 展示筛选栏随模型数量变化。`eight` 和 `nine` 都有三个运行中模型，区别是有采样的生产实例数。`crowd` 含二十个生产实例。
- `picker`、`allmetrics` 可检查指标预设、复选、展开与时间范围。`overnight`、`no_cache` 展示断线后跨日时间轴与无缓存。`recovered`、`recent` 可试「划掉」或横滑。
- `ops` 的两个快捷入口是「开启生产」和「准备新模型」。演示条也可直接进入七个管理子页。`detail` 可以修改端口、保存配置后确认重启。`detail_portbad` 可试换回环空闲端口。
- 「更新」组可逐一查看 16 种检查更新状态。「绑定」组可检查扫码、手填、核对与通知选择。`readonly` 展示只读权限核对页。

## 自动化检查

需要 Node.js、Chrome 和回环监听权限。在仓库根目录运行：

```sh
node prototype/mobile/tests/verify.mjs
SHOTS_DIR="$(mktemp -d)" node prototype/mobile/tests/verify.mjs
```

脚本先计算未取整的颜色对比度，再加载 Hanken 字体，检查 12 组版面与热区、A 至 I 九组交互、像素接缝、帧率、关动画与确定性重放。设置 `SHOTS_DIR` 后会额外输出明暗两套审阅图。只在 `?test` 下提供 `Clock.reset(scene, options)`、`advanceTo(ms)`、`frame(count)`、`inject(event)`、`snapshot()`。`advanceTo` 在指定毫秒采一帧；连续播放用 `frame`，默认每秒 60 帧，可在 `reset` 时指定 `hz: 120`。

安卓核对数据等正式界面同步后再通过 `tests/export_baseline.mjs` 导出。
