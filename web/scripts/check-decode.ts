// Checks src/gtfsrt.ts against the official GTFS-Realtime Python bindings.
// Usage: node scripts/check-decode.ts feed.pb reference.json
// where reference.json lists each vehicle as decoded by gtfs_realtime_pb2 (trip_id, route_id,
// start_time, vehicle_id, plate, timestamp, lat, lng, bearing, speed) plus the header timestamp.
import { readFileSync } from 'node:fs';
import { decodeFeed } from '../src/gtfsrt.ts';

const [pbPath, jsonPath] = process.argv.slice(2);
const feed = decodeFeed(readFileSync(pbPath));
const ref = JSON.parse(readFileSync(jsonPath, 'utf8'));
let mismatches = 0;
if (feed.timestamp !== ref.timestamp) { console.log('header timestamp differs', feed.timestamp, ref.timestamp); mismatches++; }
if (feed.vehicles.length !== ref.vehicles.length) { console.log('count differs', feed.vehicles.length, ref.vehicles.length); mismatches++; }
feed.vehicles.forEach((v, i) => {
  const r = ref.vehicles[i];
  const same = v.tripId === r.trip_id && v.routeId === r.route_id && v.vehicleId === r.vehicle_id && v.plate === r.plate &&
    v.timestamp === r.timestamp && Math.abs(v.lat - r.lat) < 1e-5 && Math.abs(v.lng - r.lng) < 1e-5 &&
    Math.abs(v.bearing - r.bearing) < 1e-3 && Math.abs(v.speed - r.speed) < 1e-3 && v.startTime === r.start_time;
  if (!same) { mismatches++; if (mismatches < 4) console.log('mismatch', v, r); }
});
console.log(`${pbPath}: ${feed.vehicles.length} vehicles, ${mismatches} mismatches`);
process.exit(mismatches ? 1 : 0);
