# KL Transit 3D

A live 3D map of Kuala Lumpur's public transport, in the spirit of [Mini Tokyo 3D](https://minitokyo3d.com).

**Live site: [saadsgit.github.io/KL](https://saadsgit.github.io/KL/)**

![KL Transit 3D at night](docs/night.jpg)

| The Kelana Jaya Line, live | Tour mode at night |
| --- | --- |
| ![The Kelana Jaya Line's diagram: every station with the next train each way, and the line's trains moving along it](docs/line.jpg) | ![The tour's chase camera following a Kelana Jaya Line train](docs/tour.jpg) |
| **KLCC station by day** | **On a phone** |
| ![KLCC station's next trains by day](docs/day.jpg) | <img src="docs/phone.jpg" width="220" alt="A Kelana Jaya Line train on a phone, with the panel as a half-height sheet"> |

- **Buses are live.** Every Rapid KL and MRT feeder bus sits at its real GPS position from Prasarana's GTFS-Realtime feed on [data.gov.my](https://developer.data.gov.my/realtime-api/gtfs-realtime). The feed refreshes every 30 s; buses are drawn 60 s behind live so they can glide between reports along their route instead of jumping.
- **Trains are estimated.** Prasarana publishes no live positions for the LRT, MRT and Monorail, so each train is placed where the timetable says it should be: how often trains run (`frequencies.txt`) plus the running time between stations (`stop_times.txt`), with smooth acceleration and braking. The Sunway BRT runs buses, so it shows live buses.
- **Light trails.** Every vehicle leaves a streak showing where it was over the last minute or so, like a long-exposure photo. At night they add up into glowing light; the streaks are longer when you zoom out.
- **One panel for everything.** The panel on the left (a bottom sheet on phones) opens on what is running right now: trains and buses on the road, each line's frequency, bunched buses. From there it drills into lines, stations, trains, buses, bus routes and reliability, with a back button between them, and it takes on the colour of whatever it shows. Fold it away to see the whole map.
- **Live line diagrams.** Open a line to see every station with the next train in each direction, and the line's trains moving down the diagram as they run. Click a train on it to ride along. Pointing at a line in the list lights it up on the map.
- **Station departures.** Click a station on the map or in a line, or search for it, to see the next three trains each way on every line that stops there.
- **Search.** Press <kbd>/</kbd> and type a station, a line code such as KJ, or a bus route such as 300.
- **Vehicles.** Click a train or bus for its next stops, speed and timetable, with a marker sliding between stops. A beam of light marks it on the map, and it shows through buildings that hide it. **Follow** keeps it in the middle of the map.
- **Tour.** Press **Tour** (or <kbd>T</kbd>) and the camera rides behind one train or bus after another through central KL. **Ride a train** on a line's page does the same with that line's trains. Add `?tour` to the address to start the tour on its own, for leaving the map on a screen.
- **3D city** from OpenStreetMap buildings: an ink-blue city under street-light haze at night, a white architectural model by day. In Auto, the colours and light follow the real sun over KL.
- **Bunching alerts.** Buses on the same route and direction less than 300 m apart right now, counted on the panel's front page and tied together on the map with pulsing red rings.
- **Reliability table.** For each route, the gap between buses the timetable promises vs the gap the live feed actually recorded, plus extra waiting time and how often buses bunched. It needs history, which `pipeline/collector.py` records.

Keyboard: <kbd>/</kbd> search, <kbd>T</kbd> tour, <kbd>L</kbd> lighting, <kbd>F</kbd> follow, <kbd>Esc</kbd> back.

The arrival-time prediction model from the original plan is not built yet.

## Why MapLibre + deck.gl

Short version: it's the best-looking result for the least code, and it runs in any browser.

| Option | Verdict |
| --- | --- |
| **MapLibre GL JS + deck.gl** (chosen) | MapLibre draws the map, 3D buildings, sky and labels from free vector tiles. deck.gl draws thousands of moving 3D vehicles on the GPU. Both are WebGL2 under the hood. Free, no API key, ships as a static website. Mini Tokyo 3D itself uses the same family: Mapbox GL JS (which MapLibre forked), three.js and deck.gl. |
| three.js alone | Great 3D engine, but it has no map. You would build tile loading, map projection, labels and building extrusion yourself. |
| Raw WebGL | Everything by hand. Weeks of work for what MapLibre gives you. |
| Unity (WebGL export) | Large downloads, no built-in map tiles or geographic coordinates, awkward with live web data, and harder to share as a link. |

## Run it

You need Node.js 20.19+ (or 22.12+). The timetable data is already built into `web/public/data`, so Python (3.10+) is only needed for the data pipeline.

```bash
cd web
npm install
npm run dev        # http://localhost:5173
```

`npm run build` writes a static site to `web/dist`. There is no backend: the browser reads the live feed straight from data.gov.my, which allows cross-origin requests.

Controls: drag to pan, scroll to zoom, right-drag or Ctrl + drag to tilt and rotate. Click a vehicle or station for details, then **Follow** to ride along. Click a line in the panel for its live diagram.

## Deploy

`.github/workflows/deploy.yml` builds the site for every pull request. For every push to `main` it also publishes `web/dist` to the `gh-pages` branch, which GitHub Pages serves at [saadsgit.github.io/KL](https://saadsgit.github.io/KL/). The site is updated a minute or two after a push.

Other static hosts (Netlify, Cloudflare Pages) work too: set the base directory to `web`, the build command to `npm run build` and the output directory to `dist`.

## Data pipeline (Python)

```bash
cd pipeline
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt

python build_static.py --refresh   # re-download GTFS static, rebuild web/public/data/{rail,bus}.json
python collector.py                # record live bus positions to data/positions.sqlite (Ctrl+C to stop)
python load_chunks.py DIR          # or: add pieces recorded by scheduled_collect.py (see below)
python reliability.py              # write web/public/data/reliability.json from what was recorded
python -m pytest tests             # unit tests
```

Run `collector.py` on an always-on machine (a spare laptop, a Raspberry Pi, a small VPS, or the e2-micro VM in Google Cloud's free tier) for a few days before trusting the reliability numbers. It polls each feed every 30 s, logs every poll so recording gaps are never mistaken for bus gaps, and stores roughly 60-90 MB a day (about 124 bytes per bus report, at 0.5-0.75 million reports a day). GitHub Actions is not a good home for it: [GitHub's terms](https://docs.github.com/en/site-policy/github-terms/github-terms-for-additional-products-and-features#actions) limit Actions to developing and testing a project, and rule out using it as part of a serverless application.

### Recording with an hourly scheduled task

Schedulers that can only start a job once an hour, such as a Kiro Web scheduled task, can run `pipeline/scheduled_collect.py` instead. Each run calls it until it prints `DONE`. The first call sets the run's end to 6 minutes past the next hour, so runs overlap and nothing is lost while the next one starts. Each call records for up to 25 minutes, polling every 30 s like `collector.py`, and pushes the piece as two gzipped CSV files to the `data` branch. It installs its own dependencies on first use. The `data` branch grows by about 10 MB a day; `load_chunks.py` turns it into the database `reliability.py` reads.

How often and how long, measured on the 30 Dec recording and the timetable:

- **How often:** every 30 s, the rate the feed updates. Snapshots every minute still time a bus at a stop within 18 s for 90% of passes; every 2 minutes within 39 s; every 5 minutes within 85 s. At 5 minutes, 1 gap between buses in 10 is off by 2.4 minutes or more, as large as the bunching threshold on a route that runs every 10 minutes.
- **How long:** for the average gap to be within about 10%, a route needs roughly 200 measured gaps, assuming buses are as irregular as on a badly bunched route. Weekday numbers get there for 77% of routes after 2 weeks and 94% after 3 weeks. Weekend numbers take about three times as long, because a week has only two weekend days. The arrival-time model needs about 4 weeks: 3 to train on and 1 to test.
- **Holidays:** the feeds run special timetables on 31 Dec and 1 Jan, so leave those days out of the normal weekday and weekend numbers.

To set it up in Kiro Web, open **Schedule** in the left sidebar and create a scheduled task for this repository, with internet access that allows `api.data.gov.my` and PyPI. Use a CRON schedule of `cron(0 0-16,21-23 * * ? *)`, which runs every hour from 5 am to midnight Kuala Lumpur time (schedules are in UTC; buses run from about 5 am to 1 am). Use this prompt:

```text
Record live Kuala Lumpur bus positions for the KL Transit 3D project.

This task only records data. Don't edit files, create branches, commit or open a pull request yourself: the script saves its recordings to the repository's `data` branch on its own.

1. In the KL repository folder, run this command in the foreground (not in the background), with a 30-minute timeout:
   python3 pipeline/scheduled_collect.py
   Each call records for up to 25 minutes.
2. If the last line of the output is MORE, run the same command again. Keep going until the last line is DONE. That usually takes three calls.
3. If a call fails, run it once more. If it fails again, stop.
4. Finish with one or two sentences: how many bus reports this run recorded, and any WARNING or ERROR lines the script printed.

Don't ask questions or wait for replies; nobody is watching this run.
```

`web/public/data/reliability.json` in this repo comes from a 20-minute recording on 30 Dec 2026 (6:20 to 6:40 pm), so treat it as a demo of the method. The app labels it with the hours of data behind it.

![Reliability view](docs/reliability.jpg)

### How reliability is measured

For each direction of each route, the script picks three timing stops (about a quarter, half and three quarters of the way along). For every recorded bus it interpolates the moment the bus passed each stop, then looks at the gaps between consecutive buses:

- **Promised**: the average scheduled gap from the GTFS timetable for that hour.
- **Actual**: the average recorded gap.
- **Extra wait**: excess wait time, the standard measure for frequent bus services. A rider arriving at a random moment waits on average Σgap² / (2·Σgap). Extra wait is that minus the same formula applied to the timetable.
- **Bunched**: the share of gaps shorter than a quarter of the promised gap.

Gaps are only counted while the collector was recording and the timetable had service. Buses that stop sending GPS look like missing buses, which is also what a rider using a tracking app experiences. Short recordings make routes look better than they are, because a gap longer than the recording itself can't be seen; a few days of data fixes that.

## Project layout

```
.github/workflows/
  deploy.yml         build pull requests, publish main to GitHub Pages
pipeline/
  feeds.py           feed addresses and paths
  common.py          GTFS reading, geometry, polyline encoding, calendars
  build_static.py    GTFS static -> web/public/data/rail.json and bus.json
  collector.py       live feed -> SQLite
  scheduled_collect.py  live feed -> pieces on the data branch, for hourly schedulers
  load_chunks.py     pieces from the data branch -> SQLite
  reliability.py     SQLite -> web/public/data/reliability.json
  tests/
web/
  src/main.ts        app wiring: what each panel view shows on the map, camera, animation loop
  src/panel.ts       the panel: home, line diagrams, stations, vehicles, routes, bunching, reliability
  src/controls.ts    tour, lighting and layer controls, tour caption, tooltip, page theme
  src/search.ts      search over lines, stations and bus routes
  src/dom.ts         small DOM helpers and rolling counters
  src/rail.ts        train simulation and station departures from the timetable
  src/buses.ts       live feed polling, snapping to routes, interpolation, bunching
  src/gtfsrt.ts      small GTFS-Realtime decoder
  src/vehicles.ts    deck.gl layers: vehicles, light trails, station pings, selection beam
  src/tour.ts        tour mode's chase camera
  src/style.ts       base map style
  src/theme.ts       day, golden hour, dusk and night palettes from the sun position
  src/icons.ts       the Lucide icons the interface uses
```

## Known limitations

- Train positions are timetable estimates, not live.
- Public holidays use the normal weekday timetable.
- On slow devices, turn off **Light trails** or **3D buildings** under Layers.
- Bus stop names come straight from the feed, so some abbreviations are cased oddly ("Edc Hotel").
- `npm install` reports high-severity advisories in `image-size`, pulled in by deck.gl's mesh layers through a Node-only texture compression tool (`texture-compressor`). The browser app never loads that code. `npm audit` says moving to deck.gl 10 clears it; 10.0.0 came out on 25 Dec 2026 with breaking changes, so this project stays on the stable 9.4 line for now.

## Credits

- Transit data: [data.gov.my](https://data.gov.my) GTFS Static and GTFS Realtime (Prasarana), CC BY 4.0.
- Map tiles: [OpenFreeMap](https://openfreemap.org), [OpenMapTiles](https://openmaptiles.org), map data © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors.
- Fonts: [Geist](https://fonts.google.com/specimen/Geist), [Geist Mono](https://fonts.google.com/specimen/Geist+Mono) and [Unbounded](https://fonts.google.com/specimen/Unbounded), under the SIL Open Font License, bundled through Fontsource. Icons: [Lucide](https://lucide.dev) (ISC).
- Idea: [Mini Tokyo 3D](https://github.com/nagix/mini-tokyo-3d) by nagix.
