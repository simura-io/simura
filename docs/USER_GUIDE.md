# SimuRa Community Edition — User Guide

This guide covers installing, configuring, and operating **SimuRa Community Edition**, a self-hosted, browser-controlled LoRaWAN gateway and end-device simulator.

All network addresses, EUIs, and keys in this guide are synthetic documentation examples (using RFC 5737 `192.0.2.10`, `*.example.test`, and `localhost`). Replace them with your own isolated test lab settings.

---

## Table of Contents

1. [How SimuRa Works](#1-how-simura-works)
2. [Installation & Startup](#2-installation--startup)
3. [First-Time Account Setup](#3-first-time-account-setup)
4. [Creating Your First Simulation (Setup Wizard)](#4-creating-your-first-simulation-setup-wizard)
5. [Workspace Guide](#5-workspace-guide)
   - [Simulations](#simulations)
   - [Operations (Packet Watch)](#operations-packet-watch)
   - [End Devices](#end-devices)
   - [Gateway Bench & Network Servers](#gateway-bench--network-servers)
   - [Manual Uplink & Class A Downlinks](#manual-uplink--class-a-downlinks)
   - [Traffic Scenarios](#traffic-scenarios)
   - [Account Settings](#account-settings)
6. [Testing Radio Faults & Edge Cases](#6-testing-radio-faults--edge-cases)
7. [Bulk Device Import & Exports](#7-bulk-device-import--exports)
8. [Troubleshooting](#8-troubleshooting)

---

## 1. How SimuRa Works

SimuRa simulates one or more **Semtech UDP packet-forwarder gateways** and virtual **LoRaWAN end devices** inside a single self-hosted web application backed by PostgreSQL:

```text
[ Virtual End Devices ]  --->  [ Simulated Gateway (Semtech UDP) ]  -- UDP :1700 -->  [ Gateway Bridge / Network Server ]
  OTAA / ABP, 1.0.2–1.1          RSSI, SNR, loss, CRC, latency,                        (e.g., ChirpStack Gateway Bridge)
  Manual & seeded traffic        clock drift, PUSH/PULL/TX_ACK      <-- PULL_RESP --
```

- **Gateway Bridge UDP endpoint** (for example, `192.0.2.10:1700`, `gwbridge.example.test:1700`, or `host.docker.internal:1700`): this is where SimuRa sends Semtech UDP packets (`PUSH_DATA`, `PULL_DATA`, `TX_ACK`) and receives `PULL_RESP` downlinks.
- **Network Server Web UI** (for example, `http://192.0.2.10:8080` or `http://chirpstack.example.test:8080`): used in your browser to register gateways/devices, inspect live events, and enqueue downlinks. Do **not** enter the HTTP web UI URL as SimuRa's UDP server host.

> **Interoperability scope:** End-to-end live testing for `v0.1.0` was validated against **ChirpStack 4.19.1** on `EU868`, `LoRaWAN 1.0.2`, `OTAA` (Class A), over Semtech UDP. Additional regions (`US915`, `AU915`, `AS923-1`, `IN865`, `KR920`), LoRaWAN `1.0.3` / `1.0.4` / `1.1`, and `ABP` activation are supported and covered by automated tests.

---

## 2. Installation & Startup

### Prerequisites

- Docker with Docker Compose (`docker compose` v2)
- Reachable UDP port (`1700` by default) to your test LoRaWAN Gateway Bridge

### Configure `.env`

1. Clone the repository:

   ```sh
   git clone https://github.com/simura-io/simura.git
   cd simura
   ```

2. Copy `.env.example` to `.env`:

   ```sh
   cp .env.example .env
   ```

3. Set three distinct, randomly generated values in `.env`:
   - `POSTGRES_PASSWORD` — password for the `simura_admin` PostgreSQL role used during database migrations.
   - `APP_DB_PASSWORD` — password for the least-privilege `simura_app` database role used by the running web application.
   - `SETUP_TOKEN` — one-time bootstrap token required to create the single local account.

   Keep `.env` private and never commit it to source control.

### Start, Stop, and Reset

```sh
# Build and start PostgreSQL 16, run migrations, and start the SimuRa app
docker compose up --build -d

# Check container status
docker compose ps

# Stop the stack while preserving PostgreSQL data
docker compose down

# Stop the stack AND delete the PostgreSQL volume (full reset)
docker compose down -v
```

By default, the web interface binds to `127.0.0.1:3000` on the host machine and PostgreSQL persists data in the `postgres-data` Compose volume.

---

## 3. First-Time Account Setup

1. Open `http://localhost:3000` in your browser.
2. Enter the `SETUP_TOKEN` from your `.env` file.
3. Create the single local account using an email address (for example, `operator@example.test`) and a password of at least **12 characters** containing both letters and digits.
4. Once created, SimuRa signs you in and opens the radio console. Sessions expire after **30 minutes** of inactivity.

---

## 4. Creating Your First Simulation (Setup Wizard)

On first sign-in (or anytime via **Simulations → New simulation**), the 5-step wizard configures a working baseline:

1. **Network server** — give the simulation a name (for example, `EU868 ChirpStack test`), enter the Gateway Bridge hostname or IPv4 address (for example, `192.0.2.10`, `gwbridge.example.test`, or `host.docker.internal`), and enter the UDP port (typically `1700`).
2. **Protocol profile** — choose the regional plan (`EU868`, `US915`, `AU915`, `AS923-1`, `IN865`, or `KR920`) and LoRaWAN MAC version (`1.0.2`, `1.0.3`, `1.0.4`, or `1.1`).
3. **First gateway** — enter the 16-hex-character Gateway EUI (matching the gateway registered on your network server), verify uplink channels in MHz (for EU868, default join channels are `868.1, 868.3, 868.5`), and optionally adjust join retry limits or radio conditions.
4. **First device** — enter a device name, choose **OTAA** or **ABP**, and fill in the matching hexadecimal credentials:
   - **OTAA (`1.0.2` / `1.0.3` / `1.0.4`)**: `DevEUI` (16 hex), `JoinEUI / AppEUI` (16 hex), `AppKey` (32 hex).
   - **OTAA (`1.1`)**: also requires `NwkKey` (32 hex).
   - **ABP**: `DevEUI` (16 hex), `DevAddr` (8 hex), `NwkSKey` (32 hex), `AppSKey` (32 hex).
5. **Review and save** — click **Create simulation**.

> Remember to register the matching Gateway EUI, device profile, DevEUI, and OTAA/ABP keys in your network server (such as ChirpStack) before starting the simulation. See the step-by-step [ChirpStack 4.19.1 walkthrough](../README.md#tested-walkthrough-with-chirpstack-4191) in the README for exact values.

---

## 5. Workspace Guide

### Simulations

Manage multiple independent simulations from **Simulations** or the top command bar. Each simulation can target a different LoRaWAN server endpoint, region, and device inventory:

- **Start**: brings simulated gateways online, initiates OTAA Join-Requests (or initial ABP uplinks), and starts any enabled traffic scenarios.
- **Pause / Resume**: pauses scheduled transmissions without discarding simulation configuration.
- **Stop**: stops gateways and scenarios cleanly. Stop a simulation before editing its network server endpoint.

### Operations (Packet Watch)

The **Operations** view displays live simulation telemetry over Socket.IO:

- **Top metrics**: active end devices, gateways online, packet throughput (with sparkline), and uplink success percentage.
- **Radio timeline**: chronological event stream filterable by **All**, **Joins**, **Uplinks**, **Downlinks**, and **Errors**.
- **Packet details**: click **Inspect** on any timeline entry to inspect structured metadata, frequency, data rate, frame counter, `FPort`, hexadecimal payload, decoded text payload, and MAC commands.

![SimuRa Operations Packet Watch showing live join, uplink, and decoded Class A downlink](images/simura-operations.png)

### End Devices

The **Devices** view manages all virtual end devices inside the active simulation:

- Search by name, `DevEUI`, or tag, and filter by activation state (**Joined**, **Joining**, **Not joined**, **Error**).
- Select one or more devices and click **Join selected** to trigger OTAA joins on demand.
- Stored keys remain redacted in the table (`OTAA root keys configured` / `ABP session keys configured`) so credentials are not exposed on screen.

![SimuRa End Devices view showing a joined OTAA device with redacted credentials](images/simura-devices.png)

### Gateway Bench & Network Servers

The **Gateways** view lets you manage simulated Semtech UDP packet forwarders and reusable **Network servers**:

- Register commonly used Gateway Bridge endpoints once under **Network servers** (for example, `ChirpStack EU868 Lab` at `192.0.2.10:1700`) and assign them to multiple gateways, or enter a direct endpoint per gateway.
- Configure per-gateway region, uplink channels, join retry cadence, and radio fault parameters.
- Click **Check DNS** on any gateway to verify hostname resolution from inside the SimuRa container.

![SimuRa Gateway Bench showing synthetic gateway endpoint and reusable network server registry](images/simura-gateways.png)

### Manual Uplink & Class A Downlinks

Use the **Uplink** view to send ad-hoc frames without creating a scenario:

1. Select a device (click **Join selected device** first if an OTAA device is not yet joined).
2. Choose **Payload format** (**Text** or **Hexadecimal**), set **FPort** (`1`–`223`), and enter your payload (for example, `SIMURA-UP` on FPort `10`).
3. Optionally adjust **Frequency (MHz)**, **Spreading factor** (`SF7`–`SF12`), **Bandwidth (kHz)**, or check **Request confirmed uplink**.
4. Click **Send uplink**.

**Testing Class A downlinks:**
1. Enqueue an unencrypted downlink on your network server (for example, in ChirpStack's device **Queue** tab, enqueue hex `53494D5552412D444F574E` on `FPort 1`).
2. Send an uplink from SimuRa's **Uplink** view to open the device's Class A RX1/RX2 receive windows.
3. Open **Operations → Radio timeline**, filter **Downlinks**, and click **Inspect** to confirm the received `port`, `payloadHex`, and decoded `payloadText` (`SIMURA-DOWN`).

![SimuRa Manual Uplink form sending SIMURA-UP on FPort 10](images/simura-uplink.png)

### Traffic Scenarios

Open **Scenarios** to automate repeatable device traffic:

| Profile | Behavior |
| --- | --- |
| **Periodic sensor** (`periodic`) | Sends one uplink from each target device at a fixed interval. |
| **Random telemetry** (`random`) | Sends uplinks at randomized intervals between minimum and maximum bounds. |
| **Burst / alarm** (`burst`) | Emits bursts of packets to test gateway/server spike handling. |
| **Join storm** (`join-storm`) | Exercises repeated OTAA join load across target devices. |

- **Random seed**: keeping the same seed, inputs, and simulation settings produces repeatable simulator-side schedules.
- **Payload template**: supports text/JSON payloads with runtime placeholders `{{counter}}` and `{{timestamp}}` (for example, `{"temperature": 21.4, "sequence": "{{counter}}"}`).
- **Target devices**: select specific devices, or leave none selected to target all active devices in the simulation.

![SimuRa Traffic Scenarios configuration with periodic profile and deterministic seed](images/simura-scenarios.png)

### Account Settings

Open **Settings** to view the configured single local account, change its password (minimum 12 characters with letters and digits), or sign out.

---

## 6. Testing Radio Faults & Edge Cases

Each gateway in **Gateway bench** exposes radio impairment controls so you can observe how your network server and application backend react under degraded RF conditions:

- **Default RSSI (dBm)** and **Default SNR (dB)**: simulate strong or marginal link budgets (for example, `-72 dBm / 7.5 dB` vs `-118 dBm / -10 dB`).
- **Packet loss (`0`–`1`)**: fraction of frames dropped before forwarding (for example, `0.15` for 15% loss).
- **CRC error rate (`0`–`1`)**: fraction of frames forwarded with failed CRC status.
- **Latency (`ms`)**: artificial packet forwarding delay to test RX1/RX2 window timing sensitivity.
- **Clock drift (`ppm`)**: simulates gateway timestamp drift.
- **Join interval & max join packets**: controls OTAA join retry pacing and caps retry attempts.

---

## 7. Bulk Device Import & Exports

- **Import CSV / JSON** (**Devices → Import CSV / JSON**): validates and imports device inventories in a single transaction.
- **UI Device Export** (**Devices → Export**): downloads a JSON device inventory with secret key fields (`appKey`, `nwkKey`, `nwkSKey`, `appSKey`, and runtime session state) stripped.
- **Full Workspace Export (`/api/export`)**: exports the complete workspace JSON, which can contain device configuration and keys. Store full workspace exports privately and never commit or share them publicly.

---

## 8. Troubleshooting

| Symptom | What to Check |
| --- | --- |
| **Check DNS** fails (`Unable to resolve network server`) | Verify the hostname is resolvable from **inside** the Docker container. If your Gateway Bridge runs on your local host machine (Docker Desktop), use `host.docker.internal` instead of `localhost` or `127.0.0.1`. |
| **Check DNS** succeeds, but OTAA never joins | **Check DNS** only tests DNS resolution — it does not send UDP packets. Confirm UDP port `1700` is open in firewalls/security groups, that the Gateway Bridge is listening on UDP `1700`, and that the Gateway EUI in SimuRa matches ChirpStack exactly. |
| Gateway appears online in ChirpStack, but device stays **Joining** | Check **Device profile** (Region `EU868` and MAC version `LoRaWAN 1.0.2` must match SimuRa), `DevEUI`, `JoinEUI`, and `AppKey` (and `NwkKey` for LoRaWAN `1.1`). |
| ChirpStack rejects Join-Request with `DevNonce` error | SimuRa persists `DevNonce` values in PostgreSQL. If you reset the SimuRa database (`docker compose down -v`) while reusing the same device in ChirpStack, delete and re-create the test device (or clear its DevNonces) in ChirpStack. |
| Class A downlink stays queued in ChirpStack | Class A devices only receive downlinks immediately after an uplink. Send a manual uplink (or run a scenario) after enqueuing the downlink, and verify gateway **Latency** isn't pushing frames past the RX1/RX2 window. |
| Entered ChirpStack web URL (`http://...:8080`) in SimuRa | SimuRa needs the **Gateway Bridge** host and **UDP** port (typically `1700`), not the web UI HTTP URL or port `8080`. |
