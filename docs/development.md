# 构建和发版

## 从源码构建

需要 Go 1.26 以上和 Node 22 以上：

```sh
npm --prefix web ci
make build
```

## 发版

每次发版会在 GitHub Release 里附上第三方许可证文件 `THIRD_PARTY_LICENSES.txt`。增减安卓依赖后，在 `android` 目录运行 `./gradlew :app:writeThirdParty` 更新名单。

1. 把要发布的改动合并到 `main`。想先测一遍，就推送 `dev`，GitHub Actions 会跑和发版一样的测试。
2. 打 tag，和 `main` 一起推送，版本号写成 `v1.2.3` 这种格式：

   ```sh
   git tag v1.2.3
   git push origin main v1.2.3
   ```

3. GitHub Actions 只为这个 tag 跑一次，测试和构建全部通过后建 Release。只推送 `main` 不会触发。

没有发布成功时：

- 测试没通过：这个版本还没发布，修好后可以把 tag 移到新的提交再推，`git tag -f v1.2.3 && git push -f origin v1.2.3`。
- 测试通过了，建 Release 时出错：在 Actions 页面只重跑失败的任务。
- 版本已经发布过：换一个新版本号，不要移动旧 tag。安装脚本靠版本号判断要不要升级，同一个版本号换了程序，装过的机器不会更新。

`main` 上每周一和周四会定时跑一遍测试，用来保住编译缓存。没有缓存时，发版要多等一分钟左右。
