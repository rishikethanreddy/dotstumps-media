# Doomsday watcher

GitHub Actions job (`.github/workflows/doomsday-watcher.yml`, hourly cron; each run checks every 2 min for ~5.5 h) that reads the District page for
Galaxy Cinemas G[XL], Vellore on 17 and 18 Dec 2026 and sends an ntfy.sh push when Avengers: Doomsday shows appear
(urgent "BOOK NOW" for English G[XL] shows at/after 12:00 PM). It never books. It disables itself after 18 Dec 2026.
State lives in the Actions cache. Delete this folder and the workflow file when done.
