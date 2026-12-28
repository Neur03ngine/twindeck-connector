# Changelog

## 0.1.10

- Include Home Assistant model IDs for matching power profiles. Allow bounded device usage queries for known lights, switches, fans, media players and input booleans. Return only operating state, brightness and timestamps.

## 0.1.9

- Validate and run TwinDeck weekly heating and lighting schedules, including brightness, vacation dates and automatic schedule resumption.

## 0.1.8

- Pick up power commands as soon as TwinDeck signals new work and send light and switch state changes back to the dashboard. Periodic polling continues during interruptions.

## 0.1.7

- Read daily Home Assistant meter statistics for TwinDeck's neighborhood energy comparison.

## 0.1.6

- Check the camera's advertised playback capabilities and exchange WebRTC candidates in both directions. Report when the Home Assistant camera only offers other playback modes.

## 0.1.5

- Set up on-demand WebRTC camera viewing in TwinDeck through Home Assistant. The connector relays signaling while Home Assistant sends video directly to the browser.
- Relay supported media player power and volume actions for TwinDeck Wall Mode.

## 0.1.4

- Supply observations for archived device groups, retain pending deliveries across reconnects, and read bounded Home Assistant Recorder history.

## 0.1.3

- Add optional document OCR through the paired home connection, with separate local OCR processing.

## 0.1.2

- Validate command deadlines using the authenticated TwinDeck response time instead of the Home Assistant host clock. Fix state reads and temperature commands being rejected when the host clock differs from the cloud.
- Account conservatively for response rounding and network delay, and use monotonic elapsed time so clock corrections do not extend command validity.

## 0.1.1

- Publish bounded TwinDeck sensor/schedule automations with light and thermostat power actions. Rebuild definitions locally and return only configuration fingerprints for conflict detection.

- Include Home Assistant floor names, area floor assignments, labels and device/entity label assignments for automatic TwinDeck setup suggestions; refresh them on registry changes.

- Relay appliance select/input-select options and button/input-button press actions with bounded payload validation.
- Preserve select options in device snapshots so TwinDeck can show the settings supported by each appliance.

## 0.1.0

- Initial Home Assistant app repository release for amd64 and aarch64.
- Versioned, signed multi-architecture GHCR images, native container checks, and gated stable-branch promotion.
- One-use home-scoped pairing, persistent revocable connector credentials, and outbound HTTPS synchronization.
- Home Assistant WebSocket discovery/state updates and restricted REST command/history relay.
- Automatic reconnection, command expiry, response bounds, and local automation reconstruction.
- Abort in-flight cloud requests on shutdown and prevent startup after a stop during pairing.
