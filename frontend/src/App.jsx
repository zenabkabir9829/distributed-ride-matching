import { useEffect, useState } from 'react';
import { MapContainer, TileLayer, Marker, Popup } from 'react-leaflet';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import markerIcon2x from 'leaflet/dist/images/marker-icon-2x.png';
import markerIcon from 'leaflet/dist/images/marker-icon.png';
import markerShadow from 'leaflet/dist/images/marker-shadow.png';
import { authedRequest } from './api';

const JAIPUR_CENTER = [26.9124, 75.7873];
const RIDER_ID = 'riderA'; // hardcoded for demo purposes
const MAX_DRIVERS_TO_TRY = 3;
// A driver can be taken between the 3 s poll and the click. These answers mean
// "try the next nearest one"; anything else (e.g. rider already has a trip) won't improve with another driver.
const TRY_NEXT_REASONS = ['Driver already assigned', 'Driver not available'];

// Leaflet's default marker images don't survive bundling, so point it at the
// copies shipped with the installed leaflet version (not a CDN copy of an older one).
delete L.Icon.Default.prototype._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl: markerIcon2x,
  iconUrl: markerIcon,
  shadowUrl: markerShadow,
});

function App() {
  const [drivers, setDrivers] = useState([]);
  const [rideStatus, setRideStatus] = useState(null);
  const [requesting, setRequesting] = useState(false);

  useEffect(() => {
    const fetchDrivers = async () => {
      try {
        const res = await authedRequest(RIDER_ID, 'rider', {
          method: 'get',
          url: '/riders/nearby-drivers',
          params: { lat: JAIPUR_CENTER[0], lng: JAIPUR_CENTER[1], radiusKm: 10 },
        });
        setDrivers(res.data.drivers || []);
      } catch (err) {
        console.error('Failed to fetch drivers', err);
      }
    };

    fetchDrivers();
    const interval = setInterval(fetchDrivers, 3000);
    return () => clearInterval(interval);
  }, []);

  const requestRide = async () => {
    if (drivers.length === 0) {
      setRideStatus('No drivers nearby');
      return;
    }
    setRequesting(true);
    setRideStatus(null);
    try {
      let lastReason = 'No driver accepted the request';
      // Drivers arrive sorted nearest-first from the backend.
      for (const driver of drivers.slice(0, MAX_DRIVERS_TO_TRY)) {
        // The rider is taken from the token on the server, so no riderId is sent.
        const res = await authedRequest(RIDER_ID, 'rider', {
          method: 'post',
          url: '/rides/request',
          data: { driverId: driver.id, riderLat: JAIPUR_CENTER[0], riderLng: JAIPUR_CENTER[1] },
        });
        if (res.data.success) {
          const { eta } = res.data;
          const etaText = eta ? ` ETA ${eta.etaMinutes} min (${eta.distanceKm} km).` : '';
          setRideStatus(`Matched with ${res.data.driverId}!${etaText} Trip ID: ${res.data.tripId}`);
          return;
        }
        lastReason = res.data.reason;
        if (!TRY_NEXT_REASONS.includes(lastReason)) break;
      }
      setRideStatus(`Failed: ${lastReason}`);
    } catch (err) {
      // The backend explains 400/503 responses; show that instead of a generic error.
      const reason = err.response?.data?.reason || err.response?.data?.error;
      setRideStatus(reason ? `Failed: ${reason}` : 'Error requesting ride');
      console.error(err);
    } finally {
      setRequesting(false);
    }
  };

  return (
    <div style={{ height: '100%', width: '100%' }}>
      <div style={{ position: 'absolute', zIndex: 1000, background: 'white', color: '#111', padding: '12px', margin: 0, borderRadius: '4px', boxShadow: '0 2px 6px rgba(0,0,0,0.3)' }}>
        <h3 style={{ margin: '0 0 8px 0' }}>Nearby Drivers: {drivers.length}</h3>
        <button onClick={requestRide} disabled={requesting} style={{ padding: '8px 16px', cursor: 'pointer' }}>
          {requesting ? 'Requesting...' : 'Request Ride'}
        </button>
        {rideStatus && <p style={{ marginTop: '8px', maxWidth: '250px' }}>{rideStatus}</p>}
      </div>
      <MapContainer center={JAIPUR_CENTER} zoom={13} style={{ height: '100%', width: '100%' }}>
        <TileLayer
          url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
          attribution='&copy; OpenStreetMap contributors'
        />
        <Marker position={JAIPUR_CENTER}>
          <Popup>You (Rider)</Popup>
        </Marker>
        {drivers.map((d) => (
          <Marker key={d.id} position={[d.lat, d.lng]}>
            <Popup>{d.id}</Popup>
          </Marker>
        ))}
      </MapContainer>
    </div>
  );
}

export default App;