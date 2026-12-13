// Where the backend lives. Set VITE_API_URL (and optionally VITE_WS_URL) in
// frontend/.env.local to point at a local backend, e.g. http://localhost:4000.
// Falls back to the deployed service so the hosted demo keeps working.
const DEFAULT_API_URL = 'https://ride-matching-backend.onrender.com';

export const API_URL = (import.meta.env.VITE_API_URL || DEFAULT_API_URL).replace(/\/+$/, '');

// http -> ws, https -> wss
export const WS_URL = import.meta.env.VITE_WS_URL || API_URL.replace(/^http/, 'ws');