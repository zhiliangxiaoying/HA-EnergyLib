# EnergyLIB user guide

For version `0.8.43.dev1` and EnergyLIB inverters connected through a data logger.
[中文使用手册](USER_GUIDE.zh-Hans.md)

The pages follow Home Assistant's language. Entity names use the system language
(**Settings → System → General**); cards use each user's
profile language. 19 languages are included; any other shows English.

## 1. Install

**Home Assistant 2026.11 or newer**

1. Open **Settings → Marketplace** and select **Add from link**.
2. Enter `https://github.com/zhiliangxiaoying/HA-EnergyLib` and add it. Connect your GitHub account when asked.
3. Open **EnergyLIB** in the list and select **Install**.

**Home Assistant 2026.8 to 2026.10**

1. Open **HACS**, then **⋮ → Custom repositories**.

   ![HACS menu](images/user-guide/01-hacs-menu.png)

2. Enter `https://github.com/zhiliangxiaoying/HA-EnergyLib`, choose type **Integration**, then **ADD**.

   ![Add custom repository](images/user-guide/01-hacs-repo.png)

3. Search HACS for **EnergyLIB** and download it.
4. Restart Home Assistant.

## 2. Add the device

**Automatic**: when your network has only one EnergyLIB inverter, it is added by itself about a minute after installation, and its data is shown. To control it (EMS mode, power on/off, battery settings), open **Settings → Repairs**, choose “Is this your inverter?” and **Submit**.

**Discovered**: with several inverters, or after you removed one, go to **Settings → Devices & services**, find **EnergyLIB**
under *Discovered*, select **Add**, then **Submit**. The port and other details are filled in.

**Manually**: select **Add integration** and search for **EnergyLIB**.

![Search for EnergyLIB](images/user-guide/en/02-add-integration.png)

Enter the logger's IP address, its port and the unit ID (usually 1), then **Submit**. For an all-in-one, the data logger's IP address is enough; leave the port and unit ID as they are.

![Manual setup](images/user-guide/en/02-manual.png)

The integration page then shows your device:

![Integration page](images/user-guide/en/06-integration.png)

## 3. Open the dashboard

**EnergyLIB** appears in the sidebar by itself once the inverter is added; open it for the overview.

If it does not appear (for example because you added an EnergyLIB dashboard yourself earlier), add it by hand:

1. Go to **Settings → Dashboards** and select **Add dashboard**.
2. Under **Community dashboards**, choose **EnergyLIB**.

   ![Choose EnergyLIB](images/user-guide/en/03-add-dashboard.png)

3. Enter a title and URL, for example `EnergyLIB` and `energylib-home`, tick
   **Show in sidebar**, then **Create**.

**EnergyLIB** now appears in the sidebar and opens on the overview.

No EnergyLIB option? Check that the integration is installed and added, then reload
the browser. Right after installing or updating, restart Home Assistant if it is still missing.

![Overview](images/user-guide/en/03-overview.png)

## 4. Read the power flow

![Power flow](images/user-guide/en/04-flow.png)

- Dots move along a line from where power comes from to where it goes; faster dots mean
  more power. Circles with power glow.
- **Grid**: → importing, ← exporting. **Battery**: ↓ charging, ↑ discharging; the
  percentage is the state of charge.
- The home ring shows where your power comes from: yellow = PV, purple = battery,
  blue = grid. All yellow means everything comes from PV.

When the grid is down (off-grid) or no battery is connected, that circle turns grey with a red ✕:

![Grid offline, no battery](images/user-guide/en/04-flow-missing.png)

## 5. Alerts

The **Device alerts** card lists current faults, warnings and notices. Open
**Recent occurrences** for the history.

![Device alerts](images/user-guide/en/05-alarms.png)

## 6. Control access (on by default)

New devices have control turned on, so **Controls** appears on the overview. To stop
Home Assistant from changing device settings:

1. Go to **Settings → Devices & services → EnergyLIB** and select the ⚙ gear on the **EnergyLIB** row.
2. Choose **Control access**.

   ![Settings menu](images/user-guide/en/06-options-menu.png)

3. Untick **Allow control** and **Submit** (tick it again when needed).

   ![Control access](images/user-guide/en/06-control.png)

## 7. EMS mode and settings

With control on, **Controls** appears on the right of the overview. Changes are written
to the device and read back to confirm.

![Controls](images/user-guide/en/07-controls.png)

| EMS mode | In one sentence |
|---|---|
| Self consumption | Everyday choice: PV powers the home first, then charges the battery, then exports |
| Scheduled | Charges or discharges in the periods from section 9; suits peak/off-peak tariffs |
| Battery backup | Keeps the battery full (charging from the grid if needed); use before an outage |
| Solar first | PV charges the battery first; the home runs from the grid; the grid never charges the battery |
| Export first | PV powers the home first, exports the surplus, and charges the battery last |

EMS mode and inverter power are bridged to Apple Home; you can tell Siri “Turn on Self consumption”. Devices upgraded from an earlier version also show “EMS mode (legacy)” under Configuration on the device page, kept for existing automations; once your automations use the “Set EMS mode” action, you can disable it.

| Setting | What it does |
|---|---|
| Backup SOC | Discharge stops here, keeping a reserve for outages |
| Minimum SOC | Lowest battery level |
| Grid charging | When off, the grid never charges the battery |
| Inverter power | Tap the icon and confirm to switch on or off; when off, PV and the battery stop, and without the grid the home loses power |
| Export limit + Export limit enabled | Caps how much power is exported; set both |

## 8. Time-of-use schedule

1. In the **Time-of-use schedule** section select **Edit schedule**, then the ⚙ gear on the
   **EnergyLIB** row → **Time-of-use schedule**.

   ![Time-of-use schedule](images/user-guide/en/09-tou-card.png)

2. Select **Add period**.

   ![Draft menu](images/user-guide/en/09-tou-menu.png)

3. Choose **Charge** or **Discharge**, enter the start, end and power, then **Submit**.

   ![Add period](images/user-guide/en/09-tou-period.png)

4. Back in the menu, select **Preview and save**. To apply it now, tick
   **Switch to time-of-use after saving**.

Note: a period cannot cross midnight (split 23:00–01:00 into two periods).

## 9. Forced battery charge / discharge (temporary)

Charge or discharge the battery at a set power for a while; the previous mode returns afterwards.

![Forced battery charge / discharge](images/user-guide/en/08-dispatch.png)

1. Turn on **Allow remote charge / discharge** and wait about 30 seconds for the card to load.
2. Choose **Charge** or **Discharge** and enter the power (kW) and duration (minutes).
3. Select **Start charging** or **Start discharging**; **Stop** ends it at any time.

Tip: discharge power is the inverter's total output (PV + battery), so with strong PV
the battery discharges less.

## 10. Energy dashboard (long-term statistics)

In **Settings → Dashboards → Energy**, pick these EnergyLIB totals:

| Energy dashboard item | Choose |
|---|---|
| Grid consumption | Grid import energy |
| Return to grid | Grid export energy |
| Solar production | Solar energy |
| Battery in / out | Battery charge energy / Battery discharge energy |

## 11. Troubleshooting

| Problem | What to do |
|---|---|
| Not discovered | Add it manually (section 2) |
| Marketplace or HACS cannot be found | 2026.11 and newer: **Settings → Marketplace** (administrators only). Older: HACS must be installed first |
| HACS shows "icon not available" | Some HACS versions still load icons from the old public brands repository; EnergyLIB ships its own icon, which HA uses after installation. See the [HACS issue](https://github.com/hacs/integration/issues/5402) |
| Old look after an update | Hard-reload the browser (Ctrl+Shift+R) |
| No Controls card | Check **Allow control** (section 7) |
| Want voltages, individual PV strings, etc. | Device page → **disabled entities**, enable what you need |
| Numbers differ from the mobile app | They refresh at different times (HA about every 10 s); compare again later |
| The inverter got a new IP address and stays offline | **Settings → Devices & services → EnergyLIB** → **⋮ → Reconfigure** on the entry, enter the new address; history and settings stay |
| Names still in the old language | They follow the system language and update by themselves; for an offline device they change once it reconnects |

To report a problem: device page → ⋮ → **Download diagnostics**, and send it with a short description.
