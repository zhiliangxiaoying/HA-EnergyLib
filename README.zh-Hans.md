# EnergyLIB Home Assistant 集成

面向 **EnergyLIB 混合逆变器**的 Home Assistant 本地集成。逆变器使用 **EnergyLIB Modbus 协议**，
通过通讯棒提供 **Modbus TCP**。集成读取功率、电量和电池数据，供能源面板使用，
并提供控制功能（工作模式、SOC 限制、出口限制、远程充放电、定时充放电），新添加的设备默认开放控制。

| 实时能流 | 运行模式与电池电量区间 |
| --- | --- |
| ![实时能流：光伏、家庭负载、电网和正在充电的电池](docs/images/readme/flow-zh-Hans.webp) | ![运行模式选择和电池电量区间（放电截止、备电 SOC）](docs/images/readme/control-zh-Hans.webp) |

*EnergyLIB 页面，数据来自一台带电池和充电桩的模拟逆变器。*

[English](README.md)

[中文使用手册](docs/USER_GUIDE.zh-Hans.md)：带截图的安装和日常操作步骤；完整细节见 [进阶说明](docs/USER_GUIDE_ADVANCED.zh-Hans.md)。

界面和实体名称跟随 Home Assistant 的语言，共 19 种：英语、简体中文、繁体中文、德语、荷兰语、波兰语、日语、泰语、法语、西班牙语、意大利语、俄语、越南语、阿拉伯语、乌尔都语、瑞典语、挪威语、丹麦语、韩语
（除英语和简体中文外为机器翻译）。其他语言显示英语。

> **开发预览版。** 已在一台实机（EnergyLIB 三相 12 kW，经 EnergyLIB 采集棒）和软件模拟器上验证：
> 实机的数据、告警以及参数控制（SOC 限值、电网充电、出口限制、EMS 模式、TOU）均已写入并回读确认；
> 远程充放电也已在实机验证。新添加的设备默认开启控制，可在集成选项中关闭。详见 [测试说明](docs/TESTING.md)。

## 功能

- 通过 mDNS（`_energylib._tcp.local.`）自动发现，也可以手动添加；网络里只有这一台 EnergyLIB 逆变器时会自动接入（只读），在“修复”里确认后才开放控制
- 读取逆变器 SN 核对身份；设备换地址后不会重复添加
- 默认显示 13 个主要测量实体和 1 个设备告警状态：光伏、电池、负载、电网功率，6 项累计电量，电池总 SOC，运行状态，设备告警，工作模式
- 其他诊断实体默认禁用：电网电压、电流与频率、电池电压/电流/SOH、各路光伏、温度、故障
- 控制（新设备默认开启，可关闭）：EMS 模式、备电 SOC、放电截止 SOC、允许电网充电、出口功率限制、逆变器开关机、有时限的远程充放电
- 通过 Home Assistant 的 HomeKit 桥接接入苹果家庭和 Siri：逆变器开关机，以及选项是文字的 EMS 选择器，不需要逐个填写实体 ID
- 定时充放电编辑（充电、放电各最多 6 段），以及供自动化使用的服务
- 读不到的数据显示“不可用”，不会显示成 0；诊断信息已脱敏

只支持单台逆变器，不支持并机。

## 运行要求

- Home Assistant **2026.8.2** 或更新版本
- 通讯棒能在局域网访问，并提供 Modbus TCP（端口和设备地址以设备设置为准）
- 每根采集棒按单连接使用，请勿同时将 Home Assistant 和 Homey 指向同一根采集棒
- 自动发现需要 HA 和设备之间能传递多播（mDNS）；不行的话可以手动添加

## 安装

**Home Assistant 2026.11 或更新版本：用 Marketplace**（它取代了 HACS；在进入官方目录之前这样装）：

1. **设置 → Marketplace → 从链接添加**，填入 `https://github.com/zhiliangxiaoying/HA-EnergyLib`。这一步 Home Assistant 会要求连接 GitHub 账号。
2. 在列表里打开 **EnergyLIB**，点 **安装**，接着按弹出的步骤完成设置。

访问 GitHub 不稳定时，可以在 Marketplace 右上角 ⋮ → **下载源** 里换成国内镜像。

**Home Assistant 2026.8～2026.10：用 HACS（自定义仓库）**：

1. HACS → 右上角 ⋮ → **自定义存储库** → 填入本仓库地址，类别选 **Integration**。
2. 搜索 **EnergyLIB**，下载后重启 Home Assistant。

部分 HACS 版本的仓库列表会显示“图标不可用”：列表仍从旧的公共品牌库取图，
而 EnergyLIB 图标已随集成提供。安装后 Home Assistant 可以使用本地图标；
详见 [HACS 相关问题](https://github.com/hacs/integration/issues/5402)。

**手动安装**：把 `custom_components/energylib` 复制到 HA 配置目录的 `custom_components/` 下，重启 HA。

## 配置

- **自动接入**：网络里只有这一台 EnergyLIB 逆变器、而且之前没添加或删除过时，安装后约 1 分钟会自动出现，只显示读数。要开放控制，打开“设置 → 修复 → 这是你家的逆变器吗？”，点“提交”。仅凭发现不会开放控制。删除过逆变器，或者同时有多个采集棒在广播时，改为下面的“自动发现”方式，由你确认添加。
- **自动发现**：在“设置 → 设备与服务”的“已发现”里会出现 **EnergyLIB**，点“添加”，核对地址后提交。
  新版发现要求 `sn`、`model`、`fw`、`transport`、`api_ver`、`auth` 六个字段，可选 `unit_id` 自动预填设备地址。
  采集棒 SN 与逆变器 SN 分开保存，已有设备和实体身份保持不变。旧 `id` 广播需升级固件或改用手动添加。
- **手动添加**：“添加集成 → EnergyLIB”，填写 IP、Modbus TCP 端口（默认 502，可修改）和设备地址（默认 1）。自动发现时使用设备广播的实际端口。

  ![连接 EnergyLIB：IP、Modbus TCP 端口和设备地址](docs/images/readme/setup-zh-Hans.webp)

### 能源面板

使用这几个累计电量：购电量、馈电量、光伏发电量、电池充电量、电池放电量。使用前请先和逆变器屏幕上的数值核对。

### EnergyLIB 页面

添加逆变器后，侧边栏会自动出现 **EnergyLIB** 页面（如果你已经用这个策略添加过页面，就不再重复添加）。也可以手动添加：“设置 → 仪表盘 → 添加仪表盘 → EnergyLIB”会按你的设备自动生成页面：能流、当天曲线（可翻看前几天）和时段、今日和累计电量、24 小时功率和电池电量、定时充放电、健康检查、告警、停电记录和运行记录。在 Home Assistant 的能源面板里配置好这台逆变器后，这里也会显示能源面板的图表。打开“允许控制”后才显示控制卡片。实体改名后页面自动跟随；有多台设备时每台一个标签页，在线的排在前面。能流图由集成自带，不需要另装前端卡片；电网断开或电池未接入时用红色 ✕ 标出。YAML 写法：`strategy: {type: custom:energylib}`。

### 功率正负

| 实体 | 正数 | 负数 |
|---|---|---|
| 电网功率 | 买电 | 卖电 |
| 电池功率 | 放电 | 充电 |

逆变器上报的方向正好相反（电池正数为充电，电网正数为馈电），集成已做转换。

## 控制（新设备默认开启）

1. “设置 → 设备与服务 → EnergyLIB → 配置 → 控制权限”，可勾选或取消**允许控制**；0.8.43 起新添加的设备默认勾选。
2. 只有逆变器能读到所需控制寄存器时才会出现控制实体。新创建的 EMS、SOC、电网充电和出口限制实体在开放控制后默认启用；以前被用户禁用的实体仍保留原设置，可在设备页恢复。强制充放电需另外开启远程权限。

| 实体 | 作用 |
|---|---|
| EMS模式（选择） | 自发自用、定时充放电、备电、光伏优先充电、卖电优先、削峰填谷（30 kW 及以上机型）；选项使用 Home Assistant 的语言，支持苹果家庭和 Siri |
| EMS模式（旧）（选择） | 只在从旧版本升级的设备上：按代码的旧选择器，保留实体 ID，供原有自动化使用 |
| 备电 SOC / 放电截止 SOC（数值） | 电池保留电量和放电下限（截止 SOC 不能高于备电 SOC） |
| 允许电网充电（开关） | 是否允许用电网给电池充电 |
| 出口功率限制（数值） | 最大馈网功率，上限为逆变器额定功率 |
| 逆变器开关机（开关） | 开 = 开机，关 = 关机；状态读自逆变器运行位，关机后光伏和电池停止工作 |
| 目标功率 + 时长（草稿数值）、开始充电 / 开始放电和停止按钮 | 填写正数 kW 和整数分钟（1–1440），再明确点击开始或停止 |
| 电池充放电卡片 | 选择方向、填写功率和分钟数、点击开始；状态、倒计时和停止在同一卡片内 |

修改草稿不会写入逆变器，也不会改变正在运行的任务。草稿会保留；HA 重启后任务不会自动恢复。见[远程充放电说明](docs/REMOTE_DISPATCH.md)。

远程充放电另有独立的“允许远程充放电”开关，默认关闭。开启只解锁总览里的统一操作区，点击开始才执行任务；设备页分散的权限开关、功率、时长和操作按钮默认停用并收起。旧版滑块和开关已从界面移除，公开服务接口保持兼容。

新设备只显示一个 EMS 选择器。已有设备保留旧的 EMS 模式选择器及实体 ID，避免旧自动化失效；将旧自动化迁移到下述动作后，可在 HA 中禁用旧实体。新的自动化建议使用 `energylib.set_ems_mode`，提供 `device_id` 和固定英文模式键，例如 `self_consumption` 或 `backup`。

远程控制期间会持续发送心跳；HA 停止后，逆变器会在超时后自动回到自发自用。

### 苹果家庭和 Siri

逆变器开关机和 EMS 是主控件，HomeKit 桥接只要包含 `switch` 和 `select` 两类，就会自动同步，不需要逐个填写实体 ID；换一台逆变器也一样。其他控制项是配置类实体，HomeKit 默认不同步，要逐个列出才行。建议在苹果家庭里把逆变器单独放一个房间，避免“关闭所有”时把它关掉。

### 定时充放电

“配置 → 定时充放电”：添加 / 编辑 / 删除时段（类型、开始、结束、功率），设置“星期与时段外模式”，
最后点“预览并保存”（可选择同时切换为定时充放电模式）。限制：充电、放电各最多 6 段；整张表共用一套星期；
时段不能重叠；不支持跨零点；不能写 `24:00`。
保存或清空计划时保留设备的生效日期范围，状态实体按这个范围判断；当前编辑器里生效日期只读。

### 服务

```yaml
action: energylib.set_tou_schedule
data:
  device_id: <EnergyLIB 设备>
  periods:
    - {type: charge, start: "01:00", end: "06:00", power: 3}
    - {type: discharge, start: "18:00", end: "22:00", power: 2.5}
  weekdays: [mon, tue, wed, thu, fri]
  outside_mode: self_consumption
  activate: true
```

- `energylib.set_battery_power`：`power_kw`（负数为充电）和 `duration`（秒）
- `energylib.stop_battery_power`：立即停止远程充放电
- `energylib.set_ems_mode`：按设备 ID 和固定模式键设置 EMS 模式
- `energylib.clear_tou_schedule`：清空所有时段

每次调用 `set_tou_schedule` 都会替换整张时段表。

## 排障

- “设置 → 设备与服务 → EnergyLIB → ⋮ → 下载诊断信息”：包含探测到的能力和最近一次命令状态，不含 SN 和地址。
- “故障与告警状态”显示具体的故障、告警、提示名称和最近的发生记录（[告警说明和自动化示例](docs/ALARMS.md)）。“当前告警”保留数量；`complete: false` 表示有部分告警来源没读到，不代表“没有告警”。
- 已经不存在的设备仍出现在“已发现”里时，等 mDNS 缓存过期后会自动消失，期间可以点“忽略”。

## 开发

```bash
python -m pip install -r requirements-dev.txt
python -m ruff check . && python -m ruff format --check .
python -m unittest discover -v
```

本地测试用的协议模拟器见 [docs/OPERATIONS.md](docs/OPERATIONS.md)、[docs/SIMULATOR.md](docs/SIMULATOR.md)。
架构见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)，更新记录见 [CHANGELOG.md](CHANGELOG.md)。

## 免责声明

使用风险自负。修改逆变器参数会影响电池、馈网和备用供电，请遵守当地法规和厂家指导。
商标和品牌图片归各自所有者所有。

## 许可证

[Apache License 2.0](LICENSE)，版权所有 © 2026 zhiliangxiaoying，另见 [NOTICE](NOTICE)。
协议原件不包含在本项目中；许可证不涵盖品牌图片和商标。
