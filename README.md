# ZFS Snapshot Backup (Node.js + systemd)

Oneshot backup helper that finds ZFS snapshots by suffix, streams them via `zfs send`, compresses with `zstd`, stores them on a target filesystem, and prunes backups that no longer exist at the source. A systemd template service and timer handle scheduling per instance.

## Requirements
- ZFS CLI: `zfs`
- Compressor: `zstd`
- Node.js: 16+ (shebang uses `env node` and ESM imports)
- systemd (for timer/service)

## Files
- `zfs_backup.mjs`: Backup script (executable)
- `zfs_backup-@.service`: systemd template service (oneshot)
- `zfs_backup-@.timer`: systemd template timer (schedules the service)
- `zfs_backup-mail.env`: Example env file for an instance named `mail`

The service expects this repository at: `/opt/scripts/node-MailBackup`
If you place it elsewhere, update the paths in `zfs_backup-@.service` (`EnvironmentFile=` and `ExecStart=`).

## Snapshot naming
The script backs up only snapshots whose name ends with `_${SOURCE_SUFFIX}`.
- Example: `tank/mail@2025-09-07_0300_daily` with `SOURCE_SUFFIX=daily`.
- It does not create snapshots; schedule your own snapshot creator separately.
- Sanoid is recommended to handle snapshotting & pruning.

## Configuration
Create or edit an env file per instance at the repo root, named `zfs_backup-<instance>.env`.

Example (`zfs_backup-mail.env`):

```
# Required
SOURCE_DATASET=tank/mail              # ZFS dataset to read snapshots from
SOURCE_SUFFIX=daily                   # Only snapshots ending with _daily are processed
TARGET_ROOT=/mnt/backups/zfs_backups  # Directory to store compressed streams

# Optional
ZSTD_LEVEL=4                          # Compression level for zstd
# LOCK_ROOT=/run/user/0/backup-locks  # Override lock directory if needed
```

Output files are written under `${TARGET_ROOT}/${SOURCE_DATASET}/<snapshot>.zfs.zst`  
\- Example: `/mnt/backups/zfs_backups/tank_mail/2025-09-07_0300_daily.zfs.zst`

## Quick manual run
You can run the script directly to validate setup:

```
env -i \
  SOURCE_DATASET=tank/mail \
  SOURCE_SUFFIX=daily \
  TARGET_ROOT=/mnt/backups/zfs_backups \
  ZSTD_LEVEL=4 \
  /opt/scripts/node-MailBackup/zfs_backup.mjs
```

## Install systemd units
Symlink the template service and timer into `/etc/systemd/system/`, then reload units:

```
sudo ln -s /opt/scripts/node-MailBackup/zfs_backup-@.service /etc/systemd/system/zfs_backup-@.service
sudo ln -s /opt/scripts/node-MailBackup/zfs_backup-@.timer   /etc/systemd/system/zfs_backup-@.timer
sudo systemctl daemon-reload
```

## Enable a scheduled backup instance
Pick an instance name that matches your env file suffix (e.g., `mail` → `zfs_backup-mail.env`). Enable and start the timer for that instance:

```
sudo systemctl enable --now zfs_backup-@mail.timer
```

The timer triggers the corresponding service `zfs_backup-@mail.service` at the schedule defined in `zfs_backup-@.timer` (default: `OnCalendar=00:30 UTC`). Adjust the timer file if you want a different schedule, then `daemon-reload` and restart the timer.

## Useful commands
```
# Check timer
systemctl status zfs_backup-@mail.timer

# Trigger a run immediately
sudo systemctl start zfs_backup-@mail.service

# Watch logs
journalctl -u zfs_backup-@mail.service -b -f
```

## Uninstall
```
sudo systemctl disable --now zfs_backup-@mail.timer
sudo rm /etc/systemd/system/zfs_backup-@.service /etc/systemd/system/zfs_backup-@.timer
sudo systemctl daemon-reload
```

## Notes
- Concurrency-safe: a lock file prevents overlapping runs per dataset.
- Pruning: backups disappearing from source snapshots are removed from target.
- Permissions: The service runs as root unless you add a `User=` directive and ensure that user can run `zfs send` and write to `TARGET_ROOT`.  

------------------------------------------------------------------

