# Experimental backup and signed updater preparation

This development-only change does not publish releases or enable updater artifacts.

- The existing App Store credential handoff is consumed as soon as the primary login completes. Separate Apple verification remains possible. Installed app enumeration uses the trusted connected device.
- The backup panel uses idevice MobileBackup2 over a USB-selected trusted device. It requires local backup encryption to already be enabled. It writes into a unique local partial folder; completion checks include the final protocol status, encrypted Manifest.plist, Manifest.db and finished Status.plist. A completed protocol transfer is not proof of restorability. The upstream backup client does not guarantee every Apple host metadata file is generated. Test with a spare device before using any backup for recovery. No restore, selective app backup or import is implemented here. Existing document export is unchanged.
- Windows build and real USB tests must be approved separately. Test cancellation, disconnect, insufficient disk space, encryption disabled, actual manifest layout, and log privacy. Test App Store prompt on fresh login, stored login, main logout, and separate 2FA.

## Stable update channel

The client only activates against the exact iOSBox GitHub releases latest.json URL with a nonempty public key. Test CI config deliberately disables updates. The app checks at startup and periodically, offers a Settings check and requires user confirmation before signed installation. It never uses iLoader release binaries.

Before publication, the owner must generate a Tauri update signing key locally using the project's Tauri CLI, keep its private half and password outside Git and chat, configure the public half and exact endpoint in tauri.conf.json, and configure a separately approved release job with protected signing secrets. Increment the version in the application and packaging metadata, generate signed updater artifacts and publish the valid latest.json only after review. Keep ci.conf.json disabled for test artifacts. Test valid and tampered signatures, unavailable endpoint, version ordering, restart and active device/download operations before enabling. The existing upstream monitoring task is advisory only: review and port relevant fixes, avoid automatic merges and builds.
