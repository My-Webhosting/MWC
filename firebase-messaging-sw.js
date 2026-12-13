/**
 * firebase-messaging-sw.js
 * Handles background push (FCM). Must live at the site ROOT.
 * The server sends DATA-ONLY messages, and this file displays them.
 */
importScripts('https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/10.12.2/firebase-messaging-compat.js');

firebase.initializeApp({
  apiKey:            'AIzaSyBzewj5fDbxcUfFVny3WpRnN64jmNCDWWo',
  authDomain:        'simple3mwc.firebaseapp.com',
  projectId:         'simple3mwc',
  storageBucket:     'simple3mwc.firebasestorage.app',
  messagingSenderId: '297353599931',
  appId:             '1:297353599931:web:98d4da815a29331e62829e',
});

const messaging = firebase.messaging();

// Take over immediately so updates apply without waiting for tabs to close
self.addEventListener('install',  () => self.skipWaiting());
self.addEventListener('activate', e  => e.waitUntil(self.clients.claim()));

// Everything is relative to the folder this file lives in, so it works at the domain root OR in a subfolder
const SCOPE       = self.registration.scope;                       // always ends with "/"
const ICON        = SCOPE + 'icon-192.png';
const META_KEY    = SCOPE + '__app_path';
const IS_MOBILE   = /Android|iPhone|iPad|iPod|Mobile/i.test(self.navigator.userAgent || '');
const DEFAULT_APP = SCOPE + (IS_MOBILE ? 'index2.html' : 'index.html');

// A fetch handler (even a no-op) keeps older Chrome versions happy about installability
self.addEventListener('fetch', () => {});

// Background messages (app closed or hidden). Foreground is handled by the page.
messaging.onBackgroundMessage(payload => {
  const d = payload.data || {};
  const title = d.title || 'MyWeb Chat';
  const body  = d.body  || 'You have a new message';

  return self.registration.showNotification(title, {
    body,
    icon:     ICON,
    badge:    ICON,
    tag:      d.ref || d.notifId || 'mwc',   // same convo = replaces, not stacks
    renotify: true,
    data:     { type: d.type || '', ref: d.ref || '' },
  });
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const { type, ref } = event.notification.data || {};

  event.waitUntil((async () => {
    const wins = await clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of wins) {
      if (new URL(c.url).origin === self.location.origin && 'focus' in c) {
        await c.focus();
        if (type === 'message' && ref) c.postMessage({ action: 'open_convo', convoId: ref });
        return;
      }
    }
    // No open window: reopen whichever page the user actually uses (saved by the page itself)
    let path = DEFAULT_APP;
    try {
      const cache = await caches.open('mwc-meta');
      const hit = await cache.match(META_KEY);
      if (hit) path = await hit.text();
    } catch (_) {}
    if (clients.openWindow) return clients.openWindow(path);
  })());
});
