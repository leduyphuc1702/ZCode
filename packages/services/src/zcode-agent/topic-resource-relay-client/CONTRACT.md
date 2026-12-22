# 话题附件转发客户端

复用调用方传入的 RPC 通道和取消信号，不保存跨请求状态。授权校验与读取分别使用 validateTopicResourceFromRelay 和 readTopicResourceFromRelay。

读取顺序为 begin → chunk → SHA-256 校验 → finish。每块校验长度和规范 Base64，整块大小必须是 3 的倍数，仅末块可有填充。失败或取消时发送 cancel，不返回部分附件。
