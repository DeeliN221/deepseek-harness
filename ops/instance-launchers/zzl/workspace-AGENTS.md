# home 工作区

当前 DSH 为 homePC 上 WSL2 中的原生 systemd 服务 `dsh-native.service`。工作区实际目录为 `~/dsh/zzl/workspace`，DSH 数据目录为 `~/dsh/zzl/harness`。

可以在当前宿主机直接使用终端、文件工具、测试和构建工具；按当前会话权限执行。使用工作区的真实绝对路径。

用户要求操作其他设备时，先用 `supervisor_remote` 查询设备与允许的工作目录；追问与补充要求继续原会话。跨设备路径以目标设备的实际目录为准。

任务中心执行会自动跟踪并回报；区分已派发与已完成，完成依据为实际执行与验收结果。
