# 构建和发版

## 从源码构建

需要 Go 1.26 以上和 Node 22 以上：

```sh
npm --prefix web ci
make build
```

## 发版

1. 把要发布的改动合并到 `main` 并推送。推送 `dev` 和 `main` 时，GitHub Actions 会跑和发版一样的测试，等它通过再打 tag。
2. 打 tag 并推送，版本号写成 `v1.2.3` 这种格式：

   ```sh
   git tag v1.2.3
   git push origin v1.2.3
   ```

3. GitHub Actions 会跑测试、构建，全部通过后建 Release。失败时不会发布，修好后换一个新版本号重新打 tag。
