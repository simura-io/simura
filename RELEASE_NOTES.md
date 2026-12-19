# SimuRa Community Edition v0.1.0

Initial public release of **SimuRa Community Edition** (`simura-io/simura`), a
free, self-hosted, single-account LoRaWAN gateway and end-device simulator
licensed under the [MIT License](LICENSE).

SimuRa Community Edition runs locally with Docker Compose and PostgreSQL and
requires no subscription, activation key, license server, or external SimuRa
service.

## Capabilities

- **Browser-controlled radio operations**: manage multiple independent
  simulations (`start`, `pause`, `resume`, `stop`), inspect live radio events
  over Socket.IO, and view structured packet details.
- **Semtech UDP packet forwarder**: simulates `PUSH_DATA`/`PUSH_ACK`,
  `PULL_DATA`/`PULL_ACK`, and `PULL_RESP`/`TX_ACK` with per-gateway radio
  controls (RSSI, SNR, packet loss, CRC error rate, latency, and clock drift)
  plus a reusable network server registry and **Gateways → Check DNS**
  resolution diagnostic.
- **LoRaWAN protocol support**: LoRaWAN `1.0.2`, `1.0.3`, `1.0.4`, and `1.1`
  framing, `OTAA` and `ABP` activation, AES-CMAC and payload encryption,
  PostgreSQL-backed `DevNonce` tracking, `CFList` decoding, and common MAC
  command handling.
- **Regional parameter profiles**: `EU868`, `US915`, `AU915`, `AS923-1`,
  `IN865`, and `KR920` LoRa data rates and channel plans (`RP002-1.0.5`).
- **Traffic scenarios & manual tools**: seeded repeatable scenarios
  (`periodic`, `random`, `burst`, and `join-storm`), manual join/uplink tool
  (text or hex on `FPort` 1–223), and CSV/JSON device import with redacted
  exports.
- **Local Docker Compose deployment**: single local account bootstrapped with
  `SETUP_TOKEN`, Argon2id password hashing, 30-minute idle session expiration,
  and a least-privilege `simura_app` database role. PostgreSQL 16 storage
  persists in a Compose volume. The web app binds to `127.0.0.1:3000` on the
  host by default.

## Validated interoperability path (prior live test)

End-to-end live interoperability was verified prior to release packaging on the
following single configuration:

- **Network server**: ChirpStack `4.19.1` (Gateway Bridge over Semtech UDP,
  typically UDP port `1700`)
- **Region**: `EU868`
- **LoRaWAN version**: `1.0.2`
- **Activation & class**: `OTAA`, Class A

### Validated live results

Using synthetic test identities (matching Gateway EUI, DevEUI, JoinEUI, and
AppKey configured in both ChirpStack and SimuRa):

1. **OTAA join**: Starting the simulation sent an OTAA Join-Request and
   completed the join handshake. SimuRa logged `join request` and `join accept`
   and transitioned the device to **Joined**; ChirpStack logged the `join`
   event in the device's **Events** view.
2. **Uplink (`FPort 10`, `SIMURA-UP`)**: Sending text `SIMURA-UP` on `FPort 10`
   from SimuRa's **Uplink** view produced a matching `up` event in ChirpStack's
   device **Events** view.
3. **Class A downlink (`FPort 1`, `SIMURA-DOWN`)**: Enqueuing hexadecimal
   payload `53494D5552412D444F574E` on `FPort 1` in ChirpStack's device
   **Queue** and sending a follow-up uplink from SimuRa opened the Class A
   receive windows. SimuRa received and decoded `SIMURA-DOWN` on `FPort 1`, and
   the ChirpStack device queue emptied.

### Scope of live testing

The live interoperability test report covers the configuration above.
Automated tests exercise regional parameters, LoRaWAN 1.0.x and 1.1 protocol
behavior, ABP activation, and local Semtech UDP exchanges. Interoperability with
The Things Stack and other LoRaWAN network servers remains unverified for this
release.

## Release verification status (v0.1.0 preparation)

All automated and container checks were rerun during release preparation:

- `npm ci`: passed (clean lockfile install from `registry.npmjs.org`)
- `npm run check`: passed
- `npm test`: passed (`33` passed, `0` failed)
- `npm audit --omit=dev`: passed (`0` vulnerabilities)
- **Isolated Docker Compose verification**: passed against a disposable project
  with throwaway credentials and volume — PostgreSQL migrations
  (`001_baseline.sql`, `002_session_activity.sql`) applied cleanly, `/healthz`
  reported `{"status":"ready"}`, single-account setup and `/auth/me` succeeded,
  and the gateway DNS diagnostic (`GET /api/simulations/:id/connection-diagnostic`)
  verified both positive resolution and unresolvable-host error handling;
  disposable stack and volume removed afterward.
- **Prior live ChirpStack 4.19.1 test**: documented from the completed live
  interoperability run above (not re-executed against the live server during
  packaging).

## Getting started

See [README.md](README.md) for local Docker Compose setup instructions and the
step-by-step ChirpStack `4.19.1` walkthrough.

## License

Released under the [MIT License](LICENSE).
