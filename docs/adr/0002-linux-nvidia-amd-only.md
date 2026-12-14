# 第一版只支持 Linux 和 WSL2，显卡覆盖 NVIDIA 和 AMD

工具会由不同的人装在各自的机器上使用。SGLang 和 KTransformers 只能在 Linux 上跑，生产实例又靠 systemd 托管，所以第一版只支持 Linux 和开启了 systemd 的 WSL2，显卡覆盖 NVIDIA 和 AMD，没有显卡时只跑 llama.cpp 纯 CPU 版。原生 Windows 和 macOS 只能跑 llama.cpp，服务托管也要另做一套，第一版先不支持；托管和硬件检测这两层按可替换的方式设计，以后再补。

## Consequences

- 硬件检测要覆盖 NVIDIA 显卡、AMD 显卡、多张显卡和没有显卡的情况。CPU 要识别 AVX2、AVX-512 和 AMX，用来决定 KTransformers 走哪种计算方式。
- 同一个框架在不同机器上能用的功能不一样，比如 SGLang 和 KTransformers 对消费级 AMD 显卡支持有限。某个框架在本机能不能选，以工具实际检测的结果为准，不按框架名写死。
