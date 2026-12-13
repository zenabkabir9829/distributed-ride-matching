import axios from 'axios';
import { API_URL, WS_URL } from './config';

export { API_URL, WS_URL };

// Demo login: ask the backend for a token for this user and keep it for 50 minutes
// (tokens last 1 hour on the server). The in-flight request is cached too, so the
// 3-second polling loop and a button click can't trigger two logins at once.
const TOKEN_MAX_AGE_MS = 50 * 60 * 1000;
const cache = {}; // userId -> { promise, at }

export function clearToken(userId) {
  delete cache[userId];
}

export function getToken(userId, role) {
  const hit = cache[userId];
  if (hit && Date.now() - hit.at < TOKEN_MAX_AGE_MS) return hit.promise;

  const promise = axios
    .post(`${API_URL}/auth/demo-login`, { userId, role })
    .then((res) => res.data.token)
    .catch((err) => {
      clearToken(userId); // don't cache a failure (e.g. the free-tier backend was asleep)
      throw err;
    });
  cache[userId] = { promise, at: Date.now() };
  return promise;
}

export async function authHeaders(userId, role) {
  return { Authorization: `Bearer ${await getToken(userId, role)}` };
}

// axios call with the user's token. If the server says 401 (expired token, or the
// server's signing secret changed), log in again once and retry.
export async function authedRequest(userId, role, config) {
  const send = async () =>
    axios({ ...config, url: `${API_URL}${config.url}`, headers: await authHeaders(userId, role) });
  try {
    return await send();
  } catch (err) {
    if (err.response?.status !== 401) throw err;
    clearToken(userId);
    return send();
  }
}