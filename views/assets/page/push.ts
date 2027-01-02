/**
 * Web Push, page side (the worker's side is the push and notificationclick
 * handlers in views/assets/src-sw.ts). Script because the Push API is
 * imperative: permission, PushManager, the VAPID key as bytes. Imported by
 * pwa.ts on signed-in pages (the layout marks them `data-signed-in` on
 * <html>: the session cookie is httpOnly, so the server's word is the only
 * way to know).
 *
 *  - syncSubscription(): once per document, sends this browser's existing
 *    subscription to the server, which upserts it by endpoint. That keeps
 *    the row's keys current and moves it to whoever is signed in here now.
 *    It also renews one the browser lost, replaced or made with a VAPID key
 *    the server no longer uses, for the account that had turned it on (the
 *    marker below), so this device keeps its reminders; where the browser
 *    wants a tap for that, a toast says once that notifications stopped.
 *  - <push-settings> (the profile page, src/web/push/settings.tsx): shows
 *    this browser's state and turns notifications on or off. The permission
 *    prompt only comes from a tap on its enable button: browsers penalize
 *    prompts without a gesture, and iOS refuses them. Once on, it asks for
 *    this device's reminders (#15): only the browser knows which device it
 *    is (its subscription's endpoint), so it posts that and htmx swaps the
 *    server's form into the slot.
 *  - <push-endpoint> (the change-password form) names this device, so the
 *    new password keeps its subscription; <push-signed-out> (the login page
 *    shown signed out) drops the browser's subscription. pwa.ts also imports
 *    this module on a signed-out page that carries <push-signed-out>.
 */
import { showToast } from 'toast';
import {
  APP_STATUS_ID,
  PUSH_ACTION,
  PUSH_REMINDERS_ID,
  PUSH_SHOW,
  type PushAction,
  type PushState,
  statusTextAttribute,
} from '../../../src/web/page-contract';

const SUBSCRIBE_URL = '/push/subscribe';
const REMINDERS_FORM_URL = '/push/reminders/form';
const UNSUBSCRIBE_URL = '/push/unsubscribe';
const PUBLIC_KEY_URL = '/push/vapid-public-key';
/** Said once, so it stays long enough to be read. */
const STOPPED_TOAST_MS = 15_000;

function pushSupported() {
  return (
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  );
}

function sendJson(url: string, body: unknown) {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function postJson(url: string, body: unknown) {
  const response = await sendJson(url, body);
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
}

async function fetchPublicKey() {
  const response = await fetch(PUBLIC_KEY_URL);
  if (!response.ok) {
    throw new Error(`${PUBLIC_KEY_URL} answered ${response.status}`);
  }
  return base64UrlToBytes((await response.text()).trim());
}

function base64UrlToBytes(value: string) {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

function bytesToBase64Url(bytes: ArrayBuffer) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/**
 * The last subscription the server accepted from this browser, and for
 * whom: what tells a subscription the browser lost from one that was never
 * there, and names the one a new subscription replaces. Gone once the
 * person turns notifications off here or is signed out. The endpoint is a
 * capability URL: never logged.
 */
interface Marker {
  endpoint: string;
  account: string;
  /** The person was told that this one stopped: one toast per loss. */
  told?: true;
}
const MARKER_KEY = 'closet:push';
const SYNC_LOCK = 'closet:push-sync';

const appStatus = () => document.getElementById(APP_STATUS_ID);

function readMarker(): Marker | null {
  try {
    return JSON.parse(
      localStorage.getItem(MARKER_KEY) ?? 'null',
    ) as Marker | null;
  } catch {
    return null; // storage refused, or not ours to read
  }
}

/** This page's account's marker; another account's is not this page's to act on. */
function ownMarker(): Marker | null {
  const marker = readMarker();
  return marker?.account === appStatus()?.dataset.account ? marker : null;
}

function writeMarker(marker: Marker) {
  try {
    localStorage.setItem(MARKER_KEY, JSON.stringify(marker));
  } catch (error) {
    console.warn('[push] could not remember this subscription', error);
  }
}

function forgetMarker() {
  try {
    localStorage.removeItem(MARKER_KEY);
  } catch (error) {
    console.warn('[push] could not forget this subscription', error);
  }
}

/**
 * The endpoint of a stale-key subscription this document dropped with no
 * marker to remember it (one from before markers): the enable tap names it,
 * and the server moves it only if it is this account's.
 */
let droppedEndpoint: string | undefined;

/** Says that notifications stopped here; callers see to it that it is once. */
function sayStopped() {
  showToast({
    text: appStatus()?.getAttribute(statusTextAttribute('push-stopped')) ?? '',
    kind: 'warning',
    ttlMs: STOPPED_TOAST_MS,
  });
}

/**
 * Sends the subscription to the server, naming the one it replaces, and
 * remembers it once accepted. False when it was made with a VAPID key that
 * is not the server's (409): it can never receive anything.
 */
async function sendSubscription(subscription: PushSubscription) {
  const replaced = ownMarker()?.endpoint ?? droppedEndpoint;
  const key = subscription.options?.applicationServerKey;
  const response = await sendJson(SUBSCRIBE_URL, {
    ...subscription.toJSON(),
    replaces: replaced === subscription.endpoint ? undefined : replaced,
    applicationServerKey: key ? bytesToBase64Url(key) : undefined,
  });
  if (response.status === 409) return false;
  if (!response.ok) {
    throw new Error(`${SUBSCRIBE_URL} answered ${response.status}`);
  }
  const account = appStatus()?.dataset.account;
  if (account) writeMarker({ endpoint: subscription.endpoint, account });
  return true;
}

const subscribeWith = (
  registration: ServiceWorkerRegistration,
  publicKey: Uint8Array<ArrayBuffer>,
) =>
  registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: publicKey,
  });

/**
 * A new subscription in place of the marker's, without a tap: the person
 * had turned notifications on here and never off. Null when the browser
 * wants the tap, said once.
 */
async function renewSubscription(
  registration: ServiceWorkerRegistration,
  marker: Marker,
): Promise<PushSubscription | null> {
  const publicKey = await fetchPublicKey();
  let subscription: PushSubscription;
  try {
    subscription = await subscribeWith(registration, publicKey);
  } catch (error) {
    // Anything else (the push service out of reach) is tried again on the
    // next document.
    const refused =
      error instanceof DOMException && error.name === 'NotAllowedError';
    if (!refused) throw error;
    console.info('[push] the browser wants a tap to subscribe again');
    if (!marker.told) {
      writeMarker({ ...marker, told: true });
      sayStopped();
    }
    return null;
  }
  if (!(await sendSubscription(subscription))) {
    throw new Error('the server refused a subscription made with its own key');
  }
  console.info('[push] subscription renewed');
  return subscription;
}

async function confirmOrRenew(
  registration: ServiceWorkerRegistration,
): Promise<PushSubscription | null> {
  const subscription = await registration.pushManager.getSubscription();
  if (subscription) {
    if (await sendSubscription(subscription)) {
      console.info('[push] subscription confirmed with the server');
      return subscription;
    }
    // While it exists, subscribe() with the server's key throws, the enable
    // tap's too.
    await subscription.unsubscribe();
    console.info('[push] dropped a subscription made with an older key');
    if (!readMarker()) {
      droppedEndpoint = subscription.endpoint;
      sayStopped();
    }
  }
  // Only the account that turned notifications on here, and has not turned
  // them off, is subscribed without a tap.
  const marker = ownMarker();
  return marker && renewSubscription(registration, marker);
}

let synced: Promise<PushSubscription | null> | undefined;

/**
 * This browser's subscription once the server has it, renewed if this
 * account's was lost or is of no more use, or null when there is none (or
 * permission is not granted). Runs once per document; a failure is
 * not remembered, so the next caller tries again.
 */
export function syncSubscription(): Promise<PushSubscription | null> {
  synced ??= (async () => {
    if (!pushSupported() || Notification.permission !== 'granted') return null;
    const registration = await navigator.serviceWorker.ready;
    const sync = () => confirmOrRenew(registration);
    // One tab at a time: two renewing at once would each drop the other's
    // new subscription. No locks (an insecure origin) means no push either.
    return navigator.locks
      ? await navigator.locks.request(SYNC_LOCK, sync)
      : await sync();
  })().catch((error: unknown) => {
    synced = undefined;
    throw error;
  });
  return synced;
}

class PushSettingsElement extends HTMLElement {
  /** Prepared before any tap, so enabling awaits nothing before subscribe(). */
  #registration: ServiceWorkerRegistration | null = null;
  #publicKey: Uint8Array<ArrayBuffer> | null = null;

  connectedCallback() {
    this.addEventListener('click', this);
    void this.#refresh();
  }

  disconnectedCallback() {
    this.removeEventListener('click', this);
  }

  handleEvent(event: Event) {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest<HTMLButtonElement>(`[${PUSH_ACTION}]`);
    if (!button || button.disabled) return;
    const action = button.getAttribute(PUSH_ACTION) as PushAction;
    if (action === 'enable') void this.#run(() => this.#enable());
    if (action === 'disable') void this.#run(() => this.#disable());
  }

  #show(state: PushState) {
    this.dataset.state = state;
    for (const element of this.querySelectorAll<HTMLElement>(
      `[${PUSH_SHOW}]`,
    )) {
      element.hidden = !(element.getAttribute(PUSH_SHOW) ?? '')
        .split(' ')
        .includes(state);
    }
  }

  async #refresh() {
    try {
      this.#showState(await this.#currentState());
    } catch (error) {
      console.warn('[push] could not read this device state', error);
      this.#show('error');
    }
  }

  #showState(state: PushState) {
    this.#show(state);
    if (state === 'on') void this.#loadReminders();
  }

  // This device's reminders, from the server, into their slot (the form it
  // answers keeps the slot's id, so a later load replaces it again).
  async #loadReminders() {
    const slot = this.querySelector(`#${PUSH_REMINDERS_ID}`);
    try {
      const subscription = await syncSubscription();
      if (!slot || !subscription) return;
      await window.htmx.ajax('POST', REMINDERS_FORM_URL, {
        target: slot,
        swap: 'outerHTML',
        values: { endpoint: subscription.endpoint },
      });
    } catch (error) {
      console.warn('[push] could not load this device reminders', error);
    }
  }

  async #currentState(): Promise<PushState> {
    if (!pushSupported()) {
      // iOS and iPadOS have push only in the Home Screen app;
      // navigator.standalone exists only there, false in a Safari tab.
      return navigator.standalone === false ? 'install' : 'unsupported';
    }
    if (Notification.permission === 'denied') return 'blocked';
    if (await syncSubscription()) return 'on';
    await this.#prepare();
    return 'off';
  }

  async #prepare() {
    this.#registration ??= await navigator.serviceWorker.ready;
    this.#publicKey ??= await fetchPublicKey();
    return { registration: this.#registration, publicKey: this.#publicKey };
  }

  // Buttons stay disabled while a change is in flight; the outcome decides
  // the state shown.
  async #run(change: () => Promise<PushState>) {
    const buttons = this.querySelectorAll('button');
    for (const button of buttons) button.disabled = true;
    try {
      this.#showState(await change());
    } catch (error) {
      console.warn('[push] change failed', error);
      this.#show(this.#stateAfterFailure());
    } finally {
      for (const button of buttons) button.disabled = false;
    }
  }

  #stateAfterFailure(): PushState {
    // A refused or dismissed prompt is the user's answer, not an error.
    if (Notification.permission === 'denied') return 'blocked';
    if (Notification.permission === 'default') return 'off';
    return 'error';
  }

  async #enable(): Promise<PushState> {
    // subscribe() asks for permission itself. It must be the first thing
    // awaited after the tap (iOS drops the gesture across other awaits), so
    // the registration and key come from #prepare() when they can.
    const { registration, publicKey } =
      this.#registration && this.#publicKey
        ? { registration: this.#registration, publicKey: this.#publicKey }
        : await this.#prepare();
    const subscription = await subscribeWith(registration, publicKey);
    if (!(await sendSubscription(subscription))) {
      // The key changed since this page read it: the next tap uses the new one.
      this.#publicKey = null;
      await subscription.unsubscribe();
      throw new Error('the server uses another key now');
    }
    synced = Promise.resolve(subscription);
    console.info('[push] enabled on this device');
    return 'on';
  }

  async #disable(): Promise<PushState> {
    const registration = await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.getSubscription();
    if (subscription) {
      // Server first: if that fails nothing has changed, and the browser's
      // subscription is still there to try again with.
      await postJson(UNSUBSCRIBE_URL, { endpoint: subscription.endpoint });
    }
    forgetMarker();
    await subscription?.unsubscribe();
    synced = Promise.resolve(null);
    console.info('[push] disabled on this device');
    return 'off';
  }
}

/**
 * The change-password form's hidden field (PushEndpointField,
 * src/web/push/settings.tsx), filled with this browser's subscription so
 * the new password keeps this device's notifications while revoking every
 * other device's.
 */
class PushEndpointElement extends HTMLElement {
  connectedCallback() {
    const input = this.querySelector('input');
    syncSubscription()
      .then((subscription) => {
        if (input && subscription) input.value = subscription.endpoint;
      })
      .catch((error: unknown) =>
        console.warn('[push] could not name this device for the form', error),
      );
  }
}

/**
 * Drops this browser's subscription where the server says nobody is signed
 * in (<push-signed-out> on the login page, PushSignedOut in
 * src/web/push/settings.tsx): the session ended away from this device (a
 * password changed elsewhere, a rotated secret, expiry), so it must stop
 * receiving the account's notifications. Browser side only: the server
 * already removed the row with the password change, and otherwise removes it
 * when the push service answers 410 for the dropped subscription. No
 * permission check: a subscription is dropped whatever the permission says.
 * The sign-out button's own drop is the service worker's.
 */
async function dropSubscription() {
  forgetMarker();
  if (!pushSupported()) return;
  // getRegistration, not ready: without a worker (PWA off, a first visit)
  // there is no subscription, and ready would never resolve.
  const registration = await navigator.serviceWorker.getRegistration();
  const subscription = await registration?.pushManager.getSubscription();
  synced = Promise.resolve(null);
  if (!subscription) return;
  await subscription.unsubscribe();
  console.info('[push] signed out: this device push subscription dropped');
}

class PushSignedOutElement extends HTMLElement {
  connectedCallback() {
    dropSubscription().catch((error: unknown) =>
      console.warn('[push] could not drop the push subscription', error),
    );
  }
}

// Modules run once per document; the elements upgrade wherever a boosted
// navigation later swaps them in.
customElements.define('push-settings', PushSettingsElement);
customElements.define('push-endpoint', PushEndpointElement);
customElements.define('push-signed-out', PushSignedOutElement);
