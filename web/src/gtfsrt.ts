// Minimal GTFS-Realtime decoder for vehicle positions.
// Field numbers follow https://gtfs.org/realtime/reference/ (gtfs-realtime.proto).
// Unknown fields are skipped by pbf automatically.

import Pbf from 'pbf';

export interface RtVehicle {
  entityId: string;
  tripId: string;
  routeId: string;
  startTime: string;
  startDate: string;
  lat: number;
  lng: number;
  bearing: number;
  /** As published; units differ between feeds (see bus.json feeds.speedUnit). */
  speed: number;
  timestamp: number;
  vehicleId: string;
  label: string;
  plate: string;
}

export interface RtFeed {
  timestamp: number;
  vehicles: RtVehicle[];
}

function newVehicle(): RtVehicle {
  return {
    entityId: '',
    tripId: '',
    routeId: '',
    startTime: '',
    startDate: '',
    lat: NaN,
    lng: NaN,
    bearing: NaN,
    speed: NaN,
    timestamp: 0,
    vehicleId: '',
    label: '',
    plate: '',
  };
}

function readHeader(tag: number, h: { timestamp: number }, pbf: Pbf) {
  if (tag === 3) h.timestamp = pbf.readVarint();
}

function readTrip(tag: number, v: RtVehicle, pbf: Pbf) {
  if (tag === 1) v.tripId = pbf.readString();
  else if (tag === 2) v.startTime = pbf.readString();
  else if (tag === 3) v.startDate = pbf.readString();
  else if (tag === 5) v.routeId = pbf.readString();
}

function readPosition(tag: number, v: RtVehicle, pbf: Pbf) {
  if (tag === 1) v.lat = pbf.readFloat();
  else if (tag === 2) v.lng = pbf.readFloat();
  else if (tag === 3) v.bearing = pbf.readFloat();
  else if (tag === 5) v.speed = pbf.readFloat();
}

function readDescriptor(tag: number, v: RtVehicle, pbf: Pbf) {
  if (tag === 1) v.vehicleId = pbf.readString();
  else if (tag === 2) v.label = pbf.readString();
  else if (tag === 3) v.plate = pbf.readString();
}

function readVehiclePosition(tag: number, v: RtVehicle, pbf: Pbf) {
  if (tag === 1) pbf.readMessage(readTrip, v);
  else if (tag === 2) pbf.readMessage(readPosition, v);
  else if (tag === 5) v.timestamp = pbf.readVarint();
  else if (tag === 8) pbf.readMessage(readDescriptor, v);
}

interface EntityResult {
  id: string;
  vehicle: RtVehicle | null;
}

function readEntity(tag: number, e: EntityResult, pbf: Pbf) {
  if (tag === 1) e.id = pbf.readString();
  else if (tag === 4) e.vehicle = pbf.readMessage(readVehiclePosition, newVehicle());
}

export function decodeFeed(buffer: ArrayBuffer | Uint8Array): RtFeed {
  // pbf reads floats through a DataView over the whole underlying ArrayBuffer and ignores
  // byteOffset, so views into a larger buffer (e.g. Node Buffers) must be copied first.
  const bytes =
    buffer instanceof Uint8Array
      ? buffer.byteOffset === 0 && buffer.byteLength === buffer.buffer.byteLength
        ? buffer
        : new Uint8Array(buffer)
      : new Uint8Array(buffer);
  const pbf = new Pbf(bytes);
  const header = { timestamp: 0 };
  const vehicles: RtVehicle[] = [];
  pbf.readFields(
    (tag, _r, p) => {
      if (tag === 1) p.readMessage(readHeader, header);
      else if (tag === 2) {
        const e = p.readMessage(readEntity, { id: '', vehicle: null } as EntityResult);
        if (e.vehicle && Number.isFinite(e.vehicle.lat) && Number.isFinite(e.vehicle.lng)) {
          e.vehicle.entityId = e.id;
          vehicles.push(e.vehicle);
        }
      }
    },
    null,
  );
  return { timestamp: header.timestamp, vehicles };
}
