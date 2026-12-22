"""Real HA check: an all-in-one added by typing its address, then found on the network.

Run inside the target HA image: python -m tools.ha_aecc_check.
Temporary config and a simulated device on loopback only.
"""

import asyncio
import json
import shutil
import tempfile
from ipaddress import ip_address
from pathlib import Path

from tools import aecc_local_simulator as simulator
from tools.ha_runtime_check import StaticPaths


async def check():
    from homeassistant import loader
    from homeassistant.bootstrap import async_load_base_functionality
    from homeassistant.components.frontend import DATA_EXTRA_MODULE_URL, UrlManager
    from homeassistant.config_entries import ConfigEntries, ConfigEntryState
    from homeassistant.core import HomeAssistant
    from homeassistant.helpers import entity_registry as er
    from homeassistant.helpers.service_info.zeroconf import ZeroconfServiceInfo
    from homeassistant.setup import async_setup_component

    root = Path(__file__).resolve().parents[1]
    tmp = tempfile.TemporaryDirectory(prefix="energylib-aecc-check-")
    config = Path(tmp.name)
    shutil.copytree(
        root / "custom_components" / "energylib", config / "custom_components" / "energylib"
    )
    hass = HomeAssistant(str(config))
    loader.async_setup(hass)
    hass.config_entries = ConfigEntries(hass, {})
    assert await async_load_base_functionality(hass)
    hass.config.components.update({"zeroconf", "http", "frontend"})
    hass.http = StaticPaths()
    hass.data[DATA_EXTRA_MODULE_URL] = UrlManager(lambda *args: None, [])
    results, servers = [], []
    flows = hass.config_entries.flow

    async def device(port=0):
        server = await asyncio.start_server(simulator.serve_client, "127.0.0.1", port)
        servers.append(server)
        return server.sockets[0].getsockname()[1]

    async def typed(port):
        form = await flows.async_init("energylib", context={"source": "user"})
        assert form["type"] == "form", form
        result = await flows.async_configure(
            form["flow_id"], {"host": "127.0.0.1", "port": port, "unit_id": 1}
        )
        await hass.async_block_till_done()
        return result

    async def found(serial, port):
        result = await flows.async_init(
            "energylib",
            context={"source": "zeroconf"},
            data=ZeroconfServiceInfo(
                ip_address=ip_address("127.0.0.1"),
                ip_addresses=[ip_address("127.0.0.1")],
                port=port,
                hostname=f"sxd-{serial.lower()}.local.",
                name=f"SXD-mDNS-IF-{serial}.{simulator.SERVICE}",
                type=simulator.SERVICE,
                properties={
                    "s_sn": serial,
                    "s_ip": "127.0.0.1",
                    "s_type": "131",
                    "s_port": str(port),
                },
            ),
        )
        await hass.async_block_till_done()
        return result

    def entries():
        return hass.config_entries.async_entries("energylib")

    try:
        assert await async_setup_component(hass, "homeassistant", {})
        from custom_components.energylib import config_flow

        # Nothing at the address: the form stays, with the usual message.
        config_flow.AECC_PORT = 1
        result = await typed(9)
        assert result["errors"] == {"base": "cannot_connect"}, result
        flows.async_abort(result["flow_id"])
        results.append("an address where nothing answers keeps the form")

        port = config_flow.AECC_PORT = await device()
        result = await typed(9)
        assert result["type"] == "create_entry", result
        entry = result["result"]
        assert entry.unique_id == "aecc_SGRSIM0001" and entry.state is ConfigEntryState.LOADED
        assert entry.options == {"allow_control": False}, entry.options
        registry = er.async_get(hass)

        def identities():
            return {
                (e.entity_id, e.unique_id)
                for e in er.async_entries_for_config_entry(registry, entry.entry_id)
            }

        before = identities()
        controls = [e for e, _ in before if e.split(".")[0] in ("select", "number", "switch")]
        assert before and not controls, controls
        soc = next(e for e, uid in before if uid.endswith("battery_total_soc"))
        assert float(hass.states.get(soc).state) == 64, hass.states.get(soc)
        results.append(f"added by its address alone, read only: {len(before)} entities")

        again = await typed(9)
        assert again["reason"] == "already_configured" and len(entries()) == 1, again
        results.append("typing the same address again adds nothing")

        result = await found("EMS0001", port)
        assert result["reason"] == "already_configured", result
        assert entry.data["ems_serial"] == "EMS0001" and len(entries()) == 1
        assert identities() == before and entry.state is ConfigEntryState.LOADED
        results.append("found on the network later: the same device, history kept")

        # It gets another address: the announcement alone moves it.
        moved = await device()
        result = await found("EMS0001", moved)
        assert result["reason"] == "already_configured", result
        assert entry.data["port"] == moved and entry.state is ConfigEntryState.LOADED
        assert entry.runtime_data.device.client.port == moved
        assert identities() == before
        results.append("a new address is followed and the entry reloaded")

        # A second one is offered; typing its address in instead closes that card.
        simulator.INVERTER_SERIAL = "SGRSIM0002"
        config_flow.AECC_PORT = await device()
        # (One loopback address for all of them: the first entry must not share it.)
        hass.config_entries.async_update_entry(entry, data={**entry.data, "host": "localhost"})
        await hass.async_block_till_done()
        card = await found("EMS0002", config_flow.AECC_PORT)
        assert card["type"] == "form" and card["step_id"] == "aecc_confirm", card
        result = await typed(9)
        assert result["type"] == "create_entry", result
        assert result["result"].unique_id == "aecc_EMS0002", result["result"].unique_id
        assert result["result"].data["inverter_serial"] == "SGRSIM0002"
        assert not flows.async_progress_by_handler("energylib")
        assert len(entries()) == 2
        results.append("typing the address of one waiting to be confirmed closes its card")

        assert await hass.config_entries.async_remove(result["result"].entry_id)
        await hass.async_block_till_done()
        simulator.INVERTER_SERIAL = ""
        config_flow.AECC_PORT = await device()
        result = await typed(9)
        assert result["errors"] == {"base": "no_serial"}, result
        flows.async_abort(result["flow_id"])
        results.append("without a serial it is not added and says why")
        print(json.dumps({"result": "passed", "checks": results}, indent=1))
    finally:
        for entry in list(entries()):
            if entry.state is ConfigEntryState.LOADED:
                await hass.config_entries.async_unload(entry.entry_id)
        await hass.async_stop(force=True)
        for server in servers:
            server.close()
        tmp.cleanup()


if __name__ == "__main__":
    asyncio.run(check())
