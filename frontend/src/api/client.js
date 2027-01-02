// =============================================================================
// API client
// =============================================================================
// A thin wrapper around fetch() so every call automatically:
//   1. Points at the backend (configurable via VITE_API_URL for Docker vs
//      local dev).
//   2. Attaches the JWT from localStorage, if we have one.
//   3. Throws a real Error with the server's message on non-2xx responses,
//      so components can just try/catch instead of checking res.ok everywhere.

const BASE_URL = import.meta.env.VITE_API_URL || 'http://localhost:4000';

async function request(path, { method = 'GET', body, auth = true, token: explicitToken, headers: extraHeaders } = {}) {
  const headers = { 'Content-Type': 'application/json', ...extraHeaders };

  if (auth) {
    // An explicit token pins the request to one login session (PR-33): a tab
    // whose account was switched in another tab must not silently start
    // acting as the new account. Otherwise use whatever is stored.
    const token = explicitToken ?? localStorage.getItem('pickleRickToken');
    if (token) headers.Authorization = `Bearer ${token}`;
  }

  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });

  if (res.status === 204) return {};

  // A success whose body was cut off or unreadable is NOT a success: the caller
  // would act on data it never got (PR-21: clear the cart without an order). It
  // is reported without a status, like a lost reply, so the outcome is unknown.
  const data = await res.json().catch(() => {
    if (res.ok) throw new Error("The server's reply was incomplete");
    return {};
  });

  if (!res.ok) {
    const err = new Error(data.error || `Request failed with status ${res.status}`);
    // The HTTP status lets callers tell "the server answered and refused" from
    // "no answer at all" (a network error has no status; PR-138 ARG-01).
    err.status = res.status;
    throw err;
  }

  return data;
}

/**
 * Same as request(), but sends a FormData body (multipart/form-data) instead
 * of JSON - used only for the profile photo upload, which needs an actual
 * file. Deliberately skips the Content-Type header: the browser sets it
 * itself, including the multipart boundary, which we can't set by hand.
 */
async function requestFormData(path, formData, explicitToken) {
  const headers = {};
  // Same rule as request(): a caller-supplied token pins the upload to the
  // session that started it instead of whatever another tab stored since.
  const token = explicitToken ?? localStorage.getItem('pickleRickToken');
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(`${BASE_URL}${path}`, { method: 'POST', headers, body: formData });
  const data = await res.json().catch(() => ({}));

  if (!res.ok) {
    throw new Error(data.error || `Request failed with status ${res.status}`);
  }

  return data;
}

export const api = {
  register: (payload) => request('/api/auth/register', { method: 'POST', body: payload, auth: false }),
  login: (payload) => request('/api/auth/login', { method: 'POST', body: payload, auth: false }),
  me: (token) => request('/api/auth/me', { token }),
  updateProfile: (payload, token) => request('/api/auth/me', { method: 'PATCH', body: payload, token }),
  uploadPhoto: (file, token) => {
    const formData = new FormData();
    formData.append('photo', file);
    return requestFormData('/api/auth/me/photo', formData, token);
  },
  // BR-08 / FR-12 / UC-06. The password goes in the body because the backend
  // re-confirms it before deleting - holding a valid token isn't enough
  // authority for something irreversible.
  deleteAccount: (password, token) => request('/api/auth/me', { method: 'DELETE', body: { password }, token }),

  listCourts: (location) => request(`/api/courts?location=${encodeURIComponent(location)}`),
  // PR-136: cities that have courts, for the player's city picker.
  listCourtLocations: () => request('/api/courts/locations'),
  listMyCourts: () => request('/api/courts/mine'),
  createCourt: (payload) => request('/api/courts', { method: 'POST', body: payload }),
  getCourtAvailability: (courtId, date) =>
    request(`/api/courts/${courtId}/availability?date=${encodeURIComponent(date)}`),

  createBooking: (payload) => request('/api/bookings', { method: 'POST', body: payload }),
  listMyBookings: () => request('/api/bookings/mine'),
  listBookingsForCourt: (courtId, date) =>
    request(`/api/bookings/court/${courtId}?date=${encodeURIComponent(date)}`),
  approveBooking: (bookingId) => request(`/api/bookings/${bookingId}/approve`, { method: 'PATCH' }),
  cancelBooking: (bookingId) => request(`/api/bookings/${bookingId}/cancel`, { method: 'PATCH' }),

  requestToJoin: (bookingId) => request(`/api/bookings/${bookingId}/join`, { method: 'POST' }),
  // PR-138 ARG-02: `requestedAt` is the requested_at the owner was shown. The
  // server answers 409 if the row was withdrawn and re-requested since, so a
  // stale decision cannot hit the newer request.
  respondToJoinRequest: (joinRequestId, approve, requestedAt) =>
    request(`/api/bookings/join-requests/${joinRequestId}`, {
      method: 'PATCH',
      body: requestedAt ? { approve, requestedAt } : { approve },
    }),
  // PR-138: requester backs out of a pending request or leaves an approved game.
  // ARG-04: `requestedAt` binds the withdrawal to the request the player was
  // shown; the server answers 409 if the row was re-requested since.
  withdrawJoinRequest: (joinRequestId, requestedAt) =>
    request(`/api/bookings/join-requests/${joinRequestId}/withdraw`, {
      method: 'PATCH',
      body: requestedAt ? { requestedAt } : undefined,
    }),
  listIncomingJoinRequests: () => request('/api/bookings/join-requests/incoming'),
  listOutgoingJoinRequests: () => request('/api/bookings/join-requests/outgoing'),

  // PR-33 / FR-13: in-app notifications (own only; the server uses the JWT).
  // `before` = id of the oldest notification already loaded; fetches the next page.
  // `token` pins the call to the login session the panel was opened under.
  listNotifications: (before, token) =>
    request(`/api/notifications${before ? `?before=${encodeURIComponent(before)}` : ''}`, { token }),
  markNotificationRead: (id, token) =>
    request(`/api/notifications/${id}/read`, { method: 'PATCH', token }),
  markAllNotificationsRead: (token) =>
    request('/api/notifications/read-all', { method: 'PATCH', token }),

  listItems: (courtId, token) => request(`/api/courts/${courtId}/items`, { token }),
  createItem: (courtId, payload) =>
    request(`/api/courts/${courtId}/items`, { method: 'POST', body: payload }),
  updateItem: (courtId, itemId, payload) =>
    request(`/api/courts/${courtId}/items/${itemId}`, { method: 'PATCH', body: payload }),
  deleteItem: (courtId, itemId) =>
    request(`/api/courts/${courtId}/items/${itemId}`, { method: 'DELETE' }),

  // PR-21 / FR-17: `checkout` = { key, lines } from utils/shopCart.js. Sending
  // the same key again returns the first order instead of creating another.
  checkout: (courtId, { key, lines }, token) =>
    request('/api/orders', {
      method: 'POST',
      headers: { 'Idempotency-Key': key },
      body: { courtId, items: lines },
      token,
    }),
  // PR-22 / FR-16: the player's own orders (the server reads the token).
  listMyOrders: (token) => request('/api/orders/mine', { token }),
  // PR-23 / FR-20: the court admin's orders; status is 'picked_up' or 'cancelled'.
  listCourtOrders: (courtId, token) => request(`/api/courts/${courtId}/orders`, { token }),
  updateOrderStatus: (orderId, status, token) =>
    request(`/api/orders/${orderId}/status`, { method: 'PATCH', body: { status }, token }),
};
