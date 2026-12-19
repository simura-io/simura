# SimuRa Community Edition

SimuRa is a self-hosted, browser-controlled LoRaWAN test lab. Simulate gateways
and end devices, run seeded traffic scenarios, and observe how a network server
responds to simulated packet loss, CRC errors, latency, and clock drift.

The Community Edition runs with one local account. It requires no subscription,
payment, activation key, or connection to any external SimuRa service.

![SimuRa Community Edition Packet Watch console showing live OTAA join, uplink, and decoded Class A downlink](docs/images/simura-operations.png)

> [!TIP]
> **New to SimuRa?** Open the complete **[User Guide (`docs/USER_GUIDE.md`)](docs/USER_GUIDE.md)** for illustrated step-by-step instructions covering setup, every console view, radio fault simulation, traffic scenarios, and troubleshooting.

## Documentation Quick Guide

Jump directly to any section of **[docs/USER_GUIDE.md](docs/USER_GUIDE.md)**:

| Topic | What you'll find |
| --- | --- |
| [1. How SimuRa Works](docs/USER_GUIDE.md#1-how-simura-works) | Semtech UDP architecture and Gateway Bridge (`:1700`) vs. web UI (`:8080`) |
| [2. Installation & Startup](docs/USER_GUIDE.md#2-installation--startup) | `.env` setup, Docker Compose startup, stopping, and full reset |
| [3. First-Time Account Setup](docs/USER_GUIDE.md#3-first-time-account-setup) | `SETUP_TOKEN` bootstrap, password policy, and 30-minute idle timeout |
| [4. Setup Wizard](docs/USER_GUIDE.md#4-creating-your-first-simulation-setup-wizard) | 5-step first simulation setup for OTAA/ABP and LoRaWAN `1.0.2`–`1.1` |
| [5. Workspace Guide](docs/USER_GUIDE.md#5-workspace-guide) | Illustrated walkthrough of [Operations](docs/USER_GUIDE.md#operations-packet-watch), [Devices](docs/USER_GUIDE.md#end-devices), [Gateways](docs/USER_GUIDE.md#gateway-bench--network-servers), [Uplink & Downlinks](docs/USER_GUIDE.md#manual-uplink--class-a-downlinks), and [Scenarios](docs/USER_GUIDE.md#traffic-scenarios) |
| [6. Radio Faults & Edge Cases](docs/USER_GUIDE.md#6-testing-radio-faults--edge-cases) | Simulating RSSI, SNR, packet loss, CRC errors, latency, and clock drift |
| [7. Bulk Import & Exports](docs/USER_GUIDE.md#7-bulk-device-import--exports) | CSV/JSON device import, redacted UI export, and private `/api/export` |
| [8. Troubleshooting](docs/USER_GUIDE.md#8-troubleshooting) | Fixes for `Check DNS`, Docker networking, UDP `1700`, `DevNonce`, and downlinks |

## Run locally with Docker Compose

1. Install Docker with Docker Compose.
2. Copy [.env.example](.env.example) to `.env` and fill in three distinct,
   randomly generated values:
   - `POSTGRES_PASSWORD`: password for the `simura_admin` PostgreSQL role used
     by migrations.
   - `APP_DB_PASSWORD`: password for the least-privilege `simura_app` database
     role used by the web application.
   - `SETUP_TOKEN`: one-time token required to create the single local account.

   Keep `.env` private and never commit it.
3. Build and start the stack:

   ```sh
   docker compose up --build -d
   ```

   Compose starts PostgreSQL 16, applies database migrations, verifies the
   `simura_app` login, and starts the SimuRa web application.
4. Open <http://localhost:3000>. Enter the `SETUP_TOKEN` from your `.env`, then
   create the single local account using an email address (for example,
   `operator@example.test`) and a password of at least 12 characters containing
   both letters and digits.

The first build downloads container images and Node.js dependencies. The app
binds to `127.0.0.1:3000` by default, and PostgreSQL data persists in the
Compose volume (`postgres-data`). Run `docker compose down` to stop the stack
while keeping your data, or `docker compose down -v` to remove the volume as
well.

## Tested walkthrough with ChirpStack 4.19.1

The end-to-end interoperability path verified for `v0.1.0` uses:

- **Network server**: ChirpStack `4.19.1`
- **Region**: `EU868`
- **LoRaWAN version**: `1.0.2`
- **Activation**: `OTAA`
- **Packet forwarder protocol**: Semtech UDP

### Understand the two ChirpStack addresses

- **ChirpStack Gateway Bridge UDP endpoint** (for example, `192.0.2.10:1700` or
  `gwbridge.example.test:1700`, or `host.docker.internal:1700` when the Gateway
  Bridge runs on your Docker Desktop host): enter this host and UDP port
  (typically `1700`) in SimuRa.
- **ChirpStack web UI URL** (for example, `http://192.0.2.10:8080` or
  `http://chirpstack.example.test:8080`): open this URL in your browser to
  register the gateway and device, inspect live events, and enqueue downlinks.
  Do not enter the browser HTTP URL as SimuRa's UDP server host.

### 1. Register a test gateway and OTAA device in ChirpStack

Use the synthetic identifiers and sample key below for a disposable test.
Generate a fresh AppKey for any shared or persistent setup.

| Field | Synthetic example value |
| --- | --- |
| Gateway EUI | `AA555A0000000001` |
| DevEUI | `0102030405060708` |
| JoinEUI / AppEUI | `0000000000000000` |
| AppKey | `00112233445566778899AABBCCDDEEFF` |

In the ChirpStack web UI:

1. Open **Gateways** and add a gateway with Gateway EUI `AA555A0000000001`.
2. Open **Device profiles** and create a profile with Region **EU868**, MAC
   version **LoRaWAN 1.0.2**, and **OTAA** enabled (Class A).
3. Open **Applications**, create or select a test application, and add a device
   using that profile with DevEUI `0102030405060708`.
4. Under the device's **OTAA keys** tab, set the Application key (`AppKey`) to
   `00112233445566778899AABBCCDDEEFF` and save.

### 2. Create and start the matching simulation in SimuRa

In SimuRa (<http://localhost:3000>):

1. Open the setup wizard. It appears on first sign-in, or you can open it from
   **Simulations → New simulation**:
   - **1. Network server**: enter a simulation name (for example,
     `EU868 ChirpStack test`), the Gateway Bridge host (for example,
     `192.0.2.10` or `host.docker.internal`), and UDP port `1700`.
   - **2. Protocol profile**: select **EU868** and LoRaWAN version **1.0.2**.
   - **3. First gateway**: enter Gateway EUI `AA555A0000000001` and keep the
     default EU868 join channels (`868.1, 868.3, 868.5`).
   - **4. First device**: enter a device name (for example, `test-device-01`),
     select **OTAA**, and enter DevEUI `0102030405060708`, JoinEUI
     `0000000000000000`, and AppKey `00112233445566778899AABBCCDDEEFF`.
   - **5. Review and save**: click **Create simulation**.
2. Click **Start** in the top command bar. Starting the simulation brings the
   simulated Semtech UDP gateway online and sends an initial OTAA Join-Request.
3. Confirm the join in both tools:
   - **SimuRa**: open **Operations → Radio timeline** (filter **Joins**) and
     confirm `join request` is followed by `join accept`. In **Devices**, the
     device status changes to **Joined**.
   - **ChirpStack**: open the device's **Events** tab and confirm a `join`
     event appears with an assigned `DevAddr`.

### 3. Send a manual uplink (`SIMURA-UP` on FPort 10)

1. In SimuRa, open **Uplink**.
2. Select your joined device (`test-device-01`).
3. Set **Payload format** to **Text**, **FPort** to `10`, and **Payload** to
   `SIMURA-UP`.
4. Click **Send uplink**.
5. Confirm the uplink:
   - **SimuRa**: **Operations → Radio timeline** logs an `uplink` event.
   - **ChirpStack**: the device's **Events** tab shows a matching `up` event on
     FPort `10` with payload `SIMURA-UP` (Base64 `U0lNVVJBLVVQ`).

### 4. Test a Class A downlink (`SIMURA-DOWN` on FPort 1)

After transmitting an uplink, a Class A device opens its scheduled RX1 and,
if needed, RX2 receive windows.

1. In ChirpStack, open the device's **Queue** tab. In the **Enqueue** form,
   leave **Confirmed** and **Is encrypted** unchecked and enter:
   - **FPort**: `1`
   - **HEX**: `53494D5552412D444F574E` (ASCII `SIMURA-DOWN`)

   Click **Enqueue**.
2. Return to SimuRa's **Uplink** view and send another uplink (for example,
   `SIMURA-UP` on FPort `10`) to trigger the Class A receive windows.
3. Confirm the downlink:
   - **SimuRa**: open **Operations → Radio timeline**, filter **Downlinks**,
     and click **Inspect** on the `downlink` event. Verify `port` is `1`,
     `payloadHex` is `53494D5552412D444F574E`, and `payloadText` is
     `SIMURA-DOWN`.
   - **ChirpStack**: verify the item has cleared from the device's **Queue**.

### 5. Run repeatable traffic scenarios (optional)

Open **Scenarios** to define a `periodic`, `random`, `burst`, or `join-storm`
profile targeting one or more devices. Keeping the same seed, inputs, and
simulation settings produces repeatable simulator-side schedules (network-server
response timing may still vary).

## Troubleshooting gateway connectivity

To verify endpoint resolution for a saved gateway, open **Gateways** and click
**Check DNS**. SimuRa reports the configured hostname, UDP port, and IP
addresses resolved from inside the app container.

**Check DNS** only checks name resolution — it does not send UDP packets or
probe the Gateway Bridge. Verify live UDP communication by starting the
simulation and confirming the OTAA join and uplink/downlink exchange in both
SimuRa and ChirpStack.

## The Things Stack

For a test deployment of The Things Stack that accepts Semtech UDP, point the
gateway at its Gateway Server UDP endpoint and configure the matching gateway
and device credentials in the same workflow. Check the target deployment's
supported packet forwarders before configuring it; this edition implements
Semtech UDP and assumes an isolated test environment.

## Development

Use Node.js 20 or later. Run local verification with:

```sh
npm ci
npm run check
npm test
npm audit --omit=dev
```

Use a fresh PostgreSQL database when running `npm run migrate`.

> [!NOTE]
> Workspace exports (`/api/export`) can contain device configuration and keys.
> Store exported files privately.

## Donations

If SimuRa has been useful to you, consider making a donation to support its maintenance, LoRaWAN interoperability testing, and documentation. Donation details will be added here when available.

## Sponsor development

Sponsorship helps fund SimuRa’s maintenance, LoRaWAN interoperability testing, and documentation. We’ll add a project email address for sponsorship inquiries when it’s ready.

## License

[MIT](LICENSE)
