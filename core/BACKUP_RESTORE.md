# Core SQLite Backup and Restore

**Status:** Local rollback snapshot and isolated restore/migration rehearsal are verified; off-host Borg coverage remains unverified. Do not treat the Core as independently backed up until a recent archive is shown to contain its database and a restore is inspected in isolation.

## Current evidence (2026-12-03)

- Core database path from the user service: `~/.local/share/clawclip/clawclip.sqlite`. Read-only inspection reported `journal_mode=delete` and `PRAGMA integrity_check=ok`. This is a point-in-time health check, not a backup/restore proof.
- Before the 3 Dec Core chat/API migration, Node SQLite online backup created `~/.local/share/clawclip/backups/clawclip-pre-chat-20261203T100507553Z.sqlite` (mode `0600`). The snapshot passed read-only `PRAGMA integrity_check=ok`; schema versions were 1–3 and aggregate counts were 1 project, 0 tasks, 0 proposals. The live Core has since migrated to schema v4 and passed another read-only integrity check. This snapshot is a local rollback point only, not verified off-host coverage.
- **Borg UI / Storage Box:** The enabled `brain` plan sources `/` through `root@192.168.1.33`, and the visible exclusion list does not exclude ClawClip. The latest listed archive is `brain-brain-2026-11-30T11:00:10.047` (30 Nov 2026, 12:00:20 CET); the repository has eight archives, all predating the Core service start on 3 Dec. A repository search for `clawclip.sqlite` returned no matching files. The remote Storage Box repository therefore does **not** contain the current Core database; it cannot be used to restore this database.
- The Borg UI plan is enabled on `0 */12 * * *`, but its latest run is failed and shows `LOCK_ERROR` / Borg lock timeout. The dashboard showed 0 of 13 runs successful in the displayed 30-day window. No backup, prune, restore, or lock action was started.
- **Separate local USB Borg:** The system timer is active/enabled; `clowy2brain-borg.service` completed successfully on 3 Dec from 07:03 to 07:10 CET, after the Core service was running. The repository is `/mnt/borg-usb/borg-repo`; the directory is traversable by the service user, but Borg metadata is root-only. A read-only `borg list --short` as `brain` failed with `PermissionError` on the repository `config`; non-interactive `sudo` is not authorized without a password. The root-owned backup runner remains unreadable, and its status helper does not expose the archive file inventory. USB archive inclusion therefore remains unverified; no privilege escalation or restore was performed.
- Borg UI was accessed using the existing internal Vaultwarden login for read-only inspection, then explicitly logged out. No credential value or secret reference was recorded. No service, database, backup plan, repository, or archive was changed.

## Backup requirements

1. Preserve a consistent SQLite snapshot, not an arbitrary copy while the Core is writing.
2. Keep the backup under restrictive permissions and outside the live database directory, so the active Core cannot open it and the backup does not recursively grow the live source.
3. Ensure a separate, encrypted off-host or removable-media copy with an explicit retention policy. Record archive timestamp and source database schema version.
4. Verify each backup with a read-only integrity check and perform a restore test into an isolated location before relying on it.
5. Keep credential JSON/systemd credentials separate from the database backup. Restore the database only alongside the matching, separately provisioned protected credentials; never put credential values in the archive by copying ad-hoc files.

## Controlled offline snapshot

Node 24.22.1's built-in `node:sqlite` exposes the `backup()` online snapshot helper. It was successfully used against the live database through a read-only source connection, then the snapshot was integrity-checked and restored into an isolated copy for migration rehearsal. Prefer this method; retain the stopped-service copy only as a fallback if online backup fails:

1. Announce/coordinate Core downtime and ensure no proposal/review operation is in flight.
2. Stop only the Core user service:
   `systemctl --user stop clawclip-core.service`
3. Confirm it is stopped and there is no Core process using the database. If any SQLite journal/WAL sidecar remains or the database cannot be read, stop here; do not copy only the main file and guess.
4. Create a private staging directory on a backup target that is not inside the live database directory:
   `install -d -m 0700 /path/to/approved/clawclip-backups`
   Copy the stopped database to a new timestamped filename with mode 0600. Do not overwrite an existing backup.
5. Verify the copied file read-only using Node's built-in SQLite API:
   `node --input-type=module - /path/to/backup.sqlite`
   Open argv[2] with `new DatabaseSync(path, { readOnly: true })`; require `PRAGMA integrity_check` to return exactly `ok`, and record `schema_migrations` versions and aggregate project/task/proposal counts only. Do not print task titles, proposal payloads, or credentials.
6. Restart the Core:
   `systemctl --user start clawclip-core.service`
   Confirm service active and `curl --fail --silent http://127.0.0.1:4317/healthz` returns `{"status":"ok"}`. Keep the downtime minimal.
7. Only after an independently verified destination and retention policy are selected, transfer the snapshot into encrypted backup storage and confirm its archive entry and checksum/size. Remove transient copies only after the archived copy is verified.

This stopped-service sequence remains a fallback procedure, not the method used for the 3 Dec 2026 deployment. Do not infer off-host backup coverage from a verified local snapshot.

## Isolated restore verification

1. Select a specific completed archive and extract only the ClawClip database into a new private staging directory. Never restore over the active path.
2. Keep original ownership private; set the candidate database to the Core service user's ownership and mode 0600.
3. Run read-only `PRAGMA integrity_check` and inspect only schema migration numbers and aggregate counts. Record the archive ID/time and results.
4. Start the current Core source against this candidate path on a separate loopback port using the existing protected credential mechanism or disposable test credentials. Do not reuse the production port or allow the test process to touch the live database.
5. Verify startup/migrations and read-only health/list behavior; do not submit or approve a proposal against production data. Stop and remove the isolated process and temporary files.
6. A restore is proven only when the isolated candidate starts correctly and expected non-sensitive counts/schema match. If it fails, leave the production database and service untouched and mark the archive unusable.

## Live restore (not authorized/performed)

Restoring production requires a separate maintenance decision: preserve a fresh rollback copy, stop the Core, restore the selected database and any required consistent SQLite sidecars, verify ownership/mode, then start and check health plus expected schema/data before reopening use. Do not restore an older archive over newer work without an explicit recovery-point decision. Do not delete the rollback copy until the restored service and independent backup are confirmed.

## Open tasks

- Have an authorized operator provide a read-only Borg listing or narrowly scoped read-only inventory access for `/mnt/borg-usb/borg-repo`; verify whether `~/.local/share/clawclip/clawclip.sqlite` is present, then perform an isolated restore from a named completed archive and record integrity/schema/count results. Do not copy the repository or change its permissions merely to work around the current access boundary.
- Resolve the Borg UI / Storage Box plan's repeated `LOCK_ERROR` / lock-timeout failures through a separately scoped operational task; after a successful fresh archive, verify whether it contains the Core DB. The currently listed remote archives do not.
- Choose retention and an approved backup destination; verify periodic archive freshness and alerting.
- Keep using and periodically verifying the built-in Node `node:sqlite.backup()` snapshot method; use the stopped-service procedure only as a fallback.
- Add protected credential-file handling to the restore checklist without backing secret values up in the same ad-hoc bundle.
