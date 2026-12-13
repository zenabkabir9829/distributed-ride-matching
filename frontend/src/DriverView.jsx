import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { WS_URL, getToken, clearToken } from './api';

const MAX_BACKOFF_MS = 15000;

export default function DriverView() {
  const [searchParams] = useSearchParams();
  const driverId = searchParams.get('id') || 'driver1'; // e.g. /driver?id=driver2
  const [rides, setRides] = useState([]);
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    let ws;
    let retryTimer;
    let attempt = 0;
    let stopped = false;

    const scheduleRetry = () => {
      const delay = Math.min(1000 * 2 ** attempt, MAX_BACKOFF_MS);
      attempt += 1;
      retryTimer = setTimeout(connect, delay);
    };

    const connect = async () => {
      let token;
      try {
        token = await getToken(driverId, 'driver');
      } catch {
        // Backend asleep or unreachable: try again with backoff.
        if (!stopped) scheduleRetry();
        return;
      }
      if (stopped) return;

      ws = new WebSocket(WS_URL);

      ws.onopen = () => {
        attempt = 0;
        setConnected(true);
        // The server takes the driver's identity from the token, not from a claimed id.
        ws.send(JSON.stringify({ type: 'register', token }));
      };

      ws.onmessage = (event) => {
        let data;
        try {
          data = JSON.parse(event.data);
        } catch {
          return; // ignore anything that isn't JSON
        }
        if (data.type === 'new_ride_request') {
          setRides((prev) => (prev.some((r) => r.tripId === data.tripId) ? prev : [data, ...prev]));
        } else if (data.type === 'ride_cancelled') {
          setRides((prev) => prev.map((r) => (r.tripId === data.tripId ? { ...r, cancelled: true } : r)));
        }
      };

      // Idle sockets get dropped by proxies, and the hosted backend restarts on
      // deploys. Without this the page stayed "Disconnected" until a manual reload.
      ws.onclose = (event) => {
        setConnected(false);
        if (stopped) return;
        if (event.code === 4401) clearToken(driverId); // rejected token: get a fresh one next time
        scheduleRetry();
      };
    };

    connect();

    return () => {
      stopped = true;
      clearTimeout(retryTimer);
      ws?.close();
    };
  }, [driverId]);

  return (
    <div style={{ padding: '20px', fontFamily: 'sans-serif' }}>
      <h2>Driver Dashboard — {driverId}</h2>
      <p>Status: {connected ? '🟢 Connected' : '🔴 Disconnected, retrying…'}</p>
      <h3>Incoming Ride Requests</h3>
      {rides.length === 0 && <p>Waiting for ride requests...</p>}
      <ul>
        {rides.map((r) => (
          <li
            key={r.tripId}
            style={{ marginBottom: '8px', padding: '10px', background: '#f0f0f0', color: '#111', borderRadius: '4px', opacity: r.cancelled ? 0.6 : 1 }}
          >
            New ride from rider <b>{r.riderId}</b> — Trip ID: {r.tripId}
            {r.cancelled && <b> (cancelled)</b>}
          </li>
        ))}
      </ul>
    </div>
  );
}