const EARTH_RADIUS_KM = 6371;

function toRadians(deg) {
  return (deg * Math.PI) / 180;
}

/**
 * Haversine straight-line distance in kilometers between two coordinates.
 */
function haversineDistanceKm(lat1, lng1, lat2, lng2) {
  if (
    !Number.isFinite(lat1) ||
    !Number.isFinite(lng1) ||
    !Number.isFinite(lat2) ||
    !Number.isFinite(lng2)
  ) {
    return null;
  }

  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRadians(lat1)) *
      Math.cos(toRadians(lat2)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

/**
 * Estimate ETA in minutes using straight-line Haversine distance.
 * Returns null if coordinates are missing or rider is stale.
 */
function estimateEtaMinutes({
  fromLat,
  fromLng,
  toLat,
  toLng,
  speedKmh = 15,
  bufferMinutes = 0,
  isStale = false,
}) {
  if (isStale) {
    return null;
  }

  const distanceKm = haversineDistanceKm(fromLat, fromLng, toLat, toLng);
  if (distanceKm === null) {
    return null;
  }

  const effectiveSpeed =
    Number.isFinite(speedKmh) && speedKmh >= 5 ? speedKmh : 15;
  const rawMinutes = (distanceKm / effectiveSpeed) * 60 + Math.max(0, bufferMinutes);
  return Math.max(1, Math.ceil(rawMinutes));
}

module.exports = {
  haversineDistanceKm,
  estimateEtaMinutes,
};
