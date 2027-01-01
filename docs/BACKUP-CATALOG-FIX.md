# Backup and catalog test changes

- Keep working Apple ID sessions and updater intact. Branch based on app-versions, not production.
- Device backup starts a paired lockdown session, starts MobileBackup2 with escrow where available, negotiates protocol, requests sync lock and notifications, writes metadata and verifies resulting manifest/status. Encryption setting is not modified. Unencrypted backup requires explicit consent.
- App document copies use permitted House Arrest document access, internal local storage, and add-only restore; no overwrite, no uninstall, no private sandbox/keychain extraction. Full device restore is not implemented. Hardware testing required.
- Catalog aliases from https://github.com/kda2495/IPA_Downloader/blob/main/Files/AppsList.txt under MIT (see notice). IDs matched with actually loaded account history. Unknown/unmatched reference entries have no install/download controls. Reference names do not verify publisher or availability.
- Existing version picker uses ipatool version metadata and downloads, not fabricated version IDs. Signing stays on isideload. No new sapsigner, Unicorn or zsign dependency. Upstream reference: https://github.com/libimobiledevice/libimobiledevice/blob/master/tools/idevicebackup2.c .
- Test: verify trusted USB device, encryption preflight, explicit unencrypted consent, progress/cancel/error, manifest validation, app document saving and add-only restore (test on noncritical documents), and actual purchase matching with all pages loaded. No real device tests or build completed at commit time.
