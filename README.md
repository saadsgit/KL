# KL Transit 3D: recorded bus positions

This branch only holds data. `pipeline/scheduled_collect.py` on the `main` branch writes it, normally from an hourly scheduled task.

Each pair of files covers up to 25 minutes of the data.gov.my GTFS-Realtime vehicle position feeds for Rapid KL buses (`kl`) and MRT feeder buses (`feeder`), downloaded every 30 seconds.

- `chunks/<KL date>/<UTC start>-<UTC end>-<id>.positions.csv.gz` has one row per bus report: `feed`, `vehicle_id`, `ts` (Unix time of the GPS fix), `trip_id`, `route_id`, `lat`, `lon`, `bearing`, `speed` (m/s for `kl`, km/h for `feeder`) and `fetched_at` (Unix time it was downloaded).
- `chunks/<KL date>/<UTC start>-<UTC end>-<id>.polls.csv.gz` has one row per download attempt: `feed`, `fetched_at`, `header_ts`, `vehicles`, `ok` and `error`. It shows when the recording itself had gaps, so they aren't mistaken for gaps between buses.

Pieces from consecutive runs overlap by a few minutes. To use the data:

```bash
git clone --branch data --single-branch https://github.com/saadsgit/KL.git kl-data
cd KL/pipeline                       # a checkout of the main branch
python load_chunks.py ../../kl-data/chunks
python reliability.py
```

Source: [data.gov.my](https://developer.data.gov.my/realtime-api/gtfs-realtime) GTFS Realtime (Prasarana), licensed under CC BY 4.0.
