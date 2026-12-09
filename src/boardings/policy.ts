import { AppError } from "../shared/errors";
import type { LocationUpdateRequest, LiveBusLocation } from "../modules/locations/locations.types";

export function distance(a: {latitude:number;longitude:number}, b: {latitude:number;longitude:number}) {
  const rad=Math.PI/180, dlat=(b.latitude-a.latitude)*rad, dlng=(b.longitude-a.longitude)*rad;
  const v=Math.sin(dlat/2)**2+Math.cos(a.latitude*rad)*Math.cos(b.latitude*rad)*Math.sin(dlng/2)**2;
  return 6371000*2*Math.atan2(Math.sqrt(v),Math.sqrt(Math.max(0,1-v)));
}

// Hardware may transmit once a minute. Allow a bounded initial reference,
// but only a separately newer, fresher fix can promote a pending boarding.
export const trackerReferenceMaxAgeMs = 75000;
export const trackerVerificationMaxAgeMs = 30000;

export function validateBoardingEvidence(p:LocationUpdateRequest,b:LiveBusLocation|null,now=Date.now(),trackerVerified=false) {
  if(!Number.isFinite(p.timestamp)||now-p.timestamp>30000||p.timestamp>now+5000) throw new AppError("Obtén una ubicación GPS reciente para confirmar el abordaje.",422);
  if(!Number.isFinite(p.accuracy)||p.accuracy!<=0||p.accuracy!>50) throw new AppError("Necesitamos una ubicación precisa (50 metros o menos).",422);
  const busMaxAge = trackerVerified ? trackerReferenceMaxAgeMs : 45000;
  if(!b||b.sourceType!=="driver"||b.busId!==p.busId||!Number.isFinite(b.updatedAt)||now-b.updatedAt>busMaxAge||b.updatedAt>now+5000||!Number.isFinite(b.timestamp)||now-b.timestamp>busMaxAge||b.timestamp>now+5000)
    throw new AppError("El autobús no tiene una señal reciente.",409);
  if(b.routeId!==p.routeId||b.routeVariantId!==p.routeVariantId||b.routeVariantDirection!==p.routeVariantDirection) throw new AppError("El autobús no está recorriendo la ruta seleccionada.",409);
  if(!Number.isFinite(b.latitude)||!Number.isFinite(b.longitude)||(!trackerVerified&&(!Number.isFinite(b.accuracy)||b.accuracy!<=0||b.accuracy!>50))) throw new AppError("La ubicación del autobús no es suficientemente precisa.",409);
  if(distance(p,b)>100) throw new AppError("Debes estar cerca del autobús para confirmar que lo abordaste.",403);
}

export function sameTrackerMovement(
  fromPassenger: {latitude:number;longitude:number}, toPassenger: {latitude:number;longitude:number},
  fromBus: {latitude:number;longitude:number}, toBus: {latitude:number;longitude:number},
) {
  const scale = Math.cos(fromBus.latitude*Math.PI/180);
  const px = (toPassenger.longitude-fromPassenger.longitude)*scale;
  const py = toPassenger.latitude-fromPassenger.latitude;
  const bx = (toBus.longitude-fromBus.longitude)*scale;
  const by = toBus.latitude-fromBus.latitude;
  return px*bx+py*by >= 0.5*Math.hypot(px,py)*Math.hypot(bx,by);
}
