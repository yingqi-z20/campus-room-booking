/**
 * Web client paths that the server links to (e-mails, QR codes), relative to the public
 * base URL. The web client's router uses the same constants.
 */
export const WEB_PATHS = {
  home: '/',
  notifications: '/notifications',
  settings: '/settings',
  checkin: (roomId: string, token: string) => `/checkin/${roomId}?t=${encodeURIComponent(token)}`,
} as const;
