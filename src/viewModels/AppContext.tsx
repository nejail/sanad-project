import React, { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { orderTitle } from '../models/catalog';
import { mergeOrders, nextOrderId, rebookDraft, sameOrders } from '../models/orders';
import { buildQuote, isFirstWashFree } from '../models/pricing';
import { DEMO_ADDRESSES, DEMO_CARS, DEMO_ORDERS, DEMO_PHONE, DEMO_USER } from '../models/seed';
import { withStatus } from '../models/tracking';
import { Address, BookingDraft, Car, Order, OrderStatus, Provider, ServiceId } from '../models/types';
import { getPhoneAuth, isVerifiedNumber } from '../services/auth';
import { CatalogSource, loadCatalog } from '../services/catalogRepo';
import { FirestoreRepo, RemoteAccount, firestoreMessage, getFirestoreApi, sameRemote } from '../services/firestoreRepo';
import { MatchProvider, dispatchFor, eligibleProviders, listenOnlineProviders, needsNewOffer, nextOffer, rankByRoad, stillAvailable } from '../services/matching';
import { Insurance, InsuranceInput, applyInsurance, orderInsurance, reviewInsurance, submitInsurance } from '../models/insurance';
import { DriverOrderUpdate, OrdersRepo } from '../services/ordersRepo';
import { PHOTO_UPLOAD_FAILED, uploadOrderPhoto } from '../services/photoUpload';
import { watchPushToken } from '../services/push';
import { clearSession, createSession, readSession } from '../services/session';
import { AccountData, loadAccount, saveAccount } from '../services/storage';

type AuthStatus = 'loading' | 'signedOut' | 'signedIn';

interface State {
  status: AuthStatus;
  account: AccountData | null;
  draft: BookingDraft;
}

const emptyDraft: BookingDraft = { addOnIds: [], payment: 'cash' };

type Action =
  | { type: 'signedOut' }
  | { type: 'signedIn'; account: AccountData }
  | { type: 'account'; update: (a: AccountData) => AccountData }
  | { type: 'remote'; remote: RemoteAccount }
  | { type: 'remoteOrders'; orders: Order[] }
  | { type: 'draft'; patch: Partial<BookingDraft> }
  | { type: 'resetDraft'; serviceId?: ServiceId }
  | { type: 'setDraft'; draft: BookingDraft };

function reducer(state: State, action: Action): State {
  switch (action.type) {
    case 'signedOut':
      return { status: 'signedOut', account: null, draft: emptyDraft };
    case 'signedIn':
      return { status: 'signedIn', account: action.account, draft: emptyDraft };
    case 'account':
      return state.account ? { ...state, account: action.update(state.account) } : state;
    case 'remote': {
      // Firestore sent a newer profile, cars or addresses (for example edited on another phone).
      const a = state.account;
      if (!a || sameRemote(a, action.remote)) return state;
      // Keep screen-only details Firestore does not store, such as "last service 5 days ago".
      const cars = action.remote.cars.map((c) => ({ ...c, lastService: a.cars.find((x) => x.id === c.id)?.lastService }));
      return { ...state, account: { ...a, user: action.remote.user, cars, addresses: action.remote.addresses } };
    }
    case 'remoteOrders': {
      // Firestore sent the driver's orders: a technician accepted or moved one along, or it was placed on another phone.
      const a = state.account;
      if (!a) return state;
      const orders = mergeOrders(a.orders, action.orders);
      return sameOrders(a.orders, orders) ? state : { ...state, account: { ...a, orders } };
    }
    case 'draft':
      return { ...state, draft: { ...state.draft, ...action.patch } };
    case 'resetDraft':
      return { ...state, draft: { ...emptyDraft, serviceId: action.serviceId } };
    case 'setDraft':
      return { ...state, draft: { ...emptyDraft, ...action.draft } };
  }
}

const uid = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e4)}`;

/** Firebase user ids look like "Xy12..."; prototype sessions use "local:<phone>" and never touch Firestore. */
const isFirebaseUid = (id: string | null | undefined): id is string => !!id && !id.startsWith('local:');

/** Returns the stored account for a phone number, creating the demo account on first use. */
async function findAccount(phone: string): Promise<AccountData | null> {
  const stored = await loadAccount(phone);
  if (stored) return stored;
  if (phone === DEMO_PHONE) {
    const seeded = { user: DEMO_USER, cars: DEMO_CARS, addresses: DEMO_ADDRESSES, orders: DEMO_ORDERS };
    await saveAccount(seeded);
    return seeded;
  }
  return null;
}

function useAppModel() {
  const [state, dispatch] = useReducer(reducer, { status: 'loading', account: null, draft: emptyDraft });
  const hydrated = useRef(false);
  // Signed-in user id: the Firebase uid in the development build, "local:<phone>" in Expo Go.
  // Firestore documents are keyed by this id (users/{uid}).
  const [authUid, setAuthUid] = useState<string | null>(null);
  const uidRef = useRef<string | null>(null);
  // Firestore repository in the development build; null in Expo Go, web and tests (AsyncStorage only).
  const repo = useMemo(() => (getPhoneAuth().mode === 'firebase' ? new FirestoreRepo(getFirestoreApi()) : null), []);
  // What Firestore holds right now, so only real changes are written.
  const remoteRef = useRef<RemoteAccount | null>(null);
  // Account loaded by accountExists, reused by signIn right after so Firestore is read once.
  const loadedRef = useRef<{ uid: string; account: AccountData; remote: RemoteAccount } | null>(null);
  const [catalogSource, setCatalogSource] = useState<CatalogSource>('builtin');
  const catalogLoaded = useRef(false);
  // Short message shown when saving to Firestore fails (see SyncToast).
  const [syncError, setSyncError] = useState<string | null>(null);
  // True right after a new account is created, so Add Your First Car can confirm the sign-up.
  const [justRegistered, setJustRegistered] = useState(false);
  // True when the driver chose "Skip for now" on Add Your First Car (until sign out or the app restarts).
  const [skippedFirstCar, setSkippedFirstCar] = useState(false);
  // Provider Mode test on one phone: new orders wait for a technician to accept them in Provider Mode
  // instead of the prototype simulation (V2 feature 4).
  const [providerTestMode, setProviderTestMode] = useState(false);
  // This phone's Expo push token (null when push is not available on this build), put on each order
  // so the technician's phone can notify the driver with the app closed (V2 feature 12).
  const pushToken = useRef<string | null>(null);
  // Stops the live Firestore listeners; called before signing out so they are not rejected.
  const stopListening = useRef<(() => void) | null>(null);
  const stopOrders = useRef<(() => void) | null>(null);
  // Orders in Firestore (V2 feature 5): the driver's phone creates each order once, then only updates it.
  const ordersRepo = useMemo(() => (repo ? new OrdersRepo(getFirestoreApi()) : null), [repo]);
  // Orders this phone knows are in Firestore, with the write that created them (updates wait for it).
  const remoteOrders = useRef(new Map<string, Promise<void>>());
  // Latest account, for callbacks that need the current orders without re-creating themselves.
  const accountRef = useRef<AccountData | null>(null);
  accountRef.current = state.account;
  // Online technicians (V2 feature 8): new orders go to the nearest one who offers the service.
  const [onlineProviders, setOnlineProviders] = useState<MatchProvider[]>([]);
  const onlineRef = useRef<MatchProvider[]>([]);
  onlineRef.current = onlineProviders;
  const stopProviders = useRef<(() => void) | null>(null);
  // Orders being offered to another technician right now (so each is only handled once at a time).
  const offering = useRef(new Set<string>());

  /** Firebase mode: the number typed on screen must be the one Firebase verified for this user. */
  const checkVerified = useCallback((phone: string) => {
    if (repo && !isVerifiedNumber(getPhoneAuth().currentUser(), phone)) {
      throw new Error('This is not the number you verified. Go back and verify this number first.');
    }
  }, [repo]);

  /**
   * Loads the account for a signed-in user.
   * Firebase mode: profile, cars and addresses from users/{uid}; orders from the phone (Firestore in Sprint 5).
   * If there is no profile yet but the phone already has this number's data (an earlier prototype build,
   * or the demo account), it is uploaded once so nothing is lost.
   * Local mode: the Sprint 3 AsyncStorage account, unchanged.
   */
  const loadAccountFor = useCallback(async (phone: string, userId: string | null): Promise<AccountData | null> => {
    if (!repo || !isFirebaseUid(userId)) return findAccount(phone);
    if (loadedRef.current?.uid === userId) return loadedRef.current.account;
    const local = await loadAccount(phone);
    let remote: RemoteAccount | null;
    try {
      remote = await repo.loadAccount(userId);
    } catch (e) {
      // Offline with nothing in the Firestore cache: use the copy kept on the phone, if any.
      if (local) return local;
      throw new Error(firestoreMessage(e));
    }
    let orders = local?.orders ?? [];
    if (!remote) {
      const existing = await findAccount(phone);
      if (!existing) return null; // new user: Register > Add Your First Car
      try {
        await repo.createUser(userId, existing.user, existing.cars, existing.addresses, existing.orders);
      } catch (e) {
        throw new Error(firestoreMessage(e));
      }
      remote = { user: existing.user, cars: existing.cars, addresses: existing.addresses };
      orders = existing.orders;
    }
    const account: AccountData = { ...remote, orders };
    loadedRef.current = { uid: userId, account, remote };
    return account;
  }, [repo]);

  /** Reads the service catalogue from Firestore once per launch (built-in prices otherwise). */
  const ensureCatalog = useCallback(async () => {
    if (catalogLoaded.current) return;
    const result = await loadCatalog(repo ? getFirestoreApi() : null);
    if (result.source === 'firestore') catalogLoaded.current = true; // otherwise try again at the next sign-in
    setCatalogSource(result.source);
  }, [repo]);

  /** Opens the app for a loaded account: remembers the user id and what Firestore holds, then shows Home. */
  const enter = useCallback((account: AccountData, userId: string) => {
    const cached = loadedRef.current?.uid === userId ? loadedRef.current.remote : null;
    remoteRef.current = isFirebaseUid(userId) ? cached ?? { user: account.user, cars: account.cars, addresses: account.addresses } : null;
    loadedRef.current = null;
    uidRef.current = userId;
    setAuthUid(userId);
    hydrated.current = false;
    // Keep a copy on the phone so the app still opens offline.
    if (isFirebaseUid(userId)) saveAccount(account).catch(() => undefined);
    dispatch({ type: 'signedIn', account });
  }, []);

  /**
   * Restore an existing session (used by the splash screen to decide where to go).
   * In Firebase mode the Firebase user is the source of truth; otherwise the secure-store session.
   */
  const restoreSession = useCallback(async (): Promise<'signedIn' | 'signedOut'> => {
    const auth = getPhoneAuth();
    let phone: string | null = null;
    let userId: string | null = null;
    if (auth.mode === 'firebase') {
      const user = auth.currentUser();
      if (user?.phone) {
        phone = user.phone;
        userId = user.uid;
      }
    } else {
      const session = await readSession();
      if (session) {
        phone = session.phone;
        userId = `local:${session.phone}`;
      }
    }
    let account: AccountData | null = null;
    try {
      account = phone ? await loadAccountFor(phone, userId) : null;
    } catch {
      // Firestore could not be reached and nothing is saved on the phone: sign in again later.
      dispatch({ type: 'signedOut' });
      return 'signedOut';
    }
    if (account && userId) {
      await ensureCatalog();
      enter(account, userId);
      return 'signedIn';
    }
    await clearSession();
    if (auth.mode === 'firebase' && auth.currentUser()) await auth.signOut();
    dispatch({ type: 'signedOut' });
    return 'signedOut';
  }, [loadAccountFor, ensureCatalog, enter]);

  // Persist account changes after the first load: on the phone always, and to Firestore in the development build.
  useEffect(() => {
    if (!state.account) return;
    if (!hydrated.current) {
      hydrated.current = true;
      return;
    }
    const next = state.account;
    saveAccount(next).catch(() => undefined);
    const userId = uidRef.current;
    if (!repo || !isFirebaseUid(userId)) return;
    const prev = remoteRef.current;
    if (prev && sameRemote(prev, next)) return; // nothing Firestore stores has changed (e.g. a new order)
    remoteRef.current = { user: next.user, cars: next.cars, addresses: next.addresses };
    // Offline, Firestore keeps the write and sends it later; this only fails for real errors.
    repo.syncChanges(userId, prev, next).catch((e) => {
      remoteRef.current = prev; // the next change retries everything that was not saved
      setSyncError(firestoreMessage(e));
    });
  }, [state.account, repo]);

  // Live updates: cars and addresses added or removed on another device appear here too.
  useEffect(() => {
    if (!repo || !isFirebaseUid(authUid) || state.status !== 'signedIn') return;
    const stop = repo.listenAccount(
      authUid,
      (remote) => {
        if (!remote || uidRef.current !== authUid) return; // profile removed in the console, or signed out: keep the screen as is
        remoteRef.current = remote;
        dispatch({ type: 'remote', remote });
      },
      (e) => {
        if (uidRef.current === authUid) setSyncError(firestoreMessage(e)); // errors after sign out are expected
      },
    );
    stopListening.current = stop;
    return () => {
      stop();
      if (stopListening.current === stop) stopListening.current = null;
    };
  }, [repo, authUid, state.status]);

  // Live orders (V2 feature 5): a technician accepting or moving an order along on their phone shows here.
  useEffect(() => {
    if (!ordersRepo || !isFirebaseUid(authUid) || state.status !== 'signedIn') return;
    const stop = ordersRepo.listenMine(
      authUid,
      (orders) => {
        if (uidRef.current !== authUid) return;
        orders.forEach((o) => { if (!remoteOrders.current.has(o.id)) remoteOrders.current.set(o.id, Promise.resolve()); });
        dispatch({ type: 'remoteOrders', orders });
      },
      (e) => {
        if (uidRef.current === authUid) setSyncError(firestoreMessage(e));
      },
    );
    stopOrders.current = stop;
    return () => {
      stop();
      if (stopOrders.current === stop) stopOrders.current = null;
    };
  }, [ordersRepo, authUid, state.status]);

  // Online technicians, live, so placing an order can pick the nearest one straight away.
  useEffect(() => {
    if (!repo || !isFirebaseUid(authUid) || state.status !== 'signedIn') return;
    const stop = listenOnlineProviders(getFirestoreApi(), setOnlineProviders, (e) => console.warn('[matching] providers', e));
    stopProviders.current = stop;
    return () => {
      stop();
      if (stopProviders.current === stop) stopProviders.current = null;
      setOnlineProviders([]);
    };
  }, [repo, authUid, state.status]);

  /** Changes some fields of one order on the phone. */
  const patchOrder = useCallback((id: string, fields: Partial<Order>) => {
    dispatch({ type: 'account', update: (a) => ({ ...a, orders: a.orders.map((o) => (o.id === id ? { ...o, ...fields } : o)) }) });
  }, []);

  /**
   * Sends a change the driver may make to an order that is in Firestore (never the technician's
   * fields). Waits for the order to be created first. Orders only on the phone are skipped.
   */
  const updateRemoteOrder = useCallback((id: string, fields: DriverOrderUpdate) => {
    const created = remoteOrders.current.get(id);
    if (!ordersRepo || !created) return;
    created
      .then(() => ordersRepo.update(id, fields))
      .catch((e) => setSyncError(firestoreMessage(e)));
  }, [ordersRepo]);

  // A waiting order moves to the next nearest technician when the one it was offered to does not accept
  // within 2 minutes, goes offline, or taps Reject (V2 feature 8, Reject added after the 2 December
  // testing). Checked every 15 seconds while the app is open, and straight away after a Reject.
  const checkOffers = useRef<() => void>(() => undefined);
  useEffect(() => {
    if (!ordersRepo || !isFirebaseUid(authUid) || state.status !== 'signedIn') {
      checkOffers.current = () => undefined;
      return;
    }
    const check = () => {
      const online = new Set(onlineRef.current.map((p) => p.id));
      for (const o of accountRef.current?.orders ?? []) {
        if (!remoteOrders.current.has(o.id) || offering.current.has(o.id) || !needsNewOffer(o, online)) continue;
        // Never offered again to a technician who rejected it.
        const eligible = stillAvailable(eligibleProviders(onlineRef.current, o.serviceId, authUid), o);
        if (!eligible.some((p) => p.id !== o.offeredTo)) continue; // nobody else to offer it to
        offering.current.add(o.id);
        rankByRoad(eligible, o.address.coords)
          .then((ranked) => {
            const offer = nextOffer(o, ranked);
            if (!offer || uidRef.current !== authUid) return;
            patchOrder(o.id, { offeredTo: offer.offeredTo ?? undefined, offeredAt: offer.offeredAt ?? undefined, offeredBefore: offer.offeredBefore });
            // Refused when the technician accepted in the meantime; the live listener then brings the accepted order.
            remoteOrders.current.get(o.id)?.then(() => ordersRepo.update(o.id, offer)).catch(() => undefined);
          })
          .catch(() => undefined)
          .finally(() => offering.current.delete(o.id));
      }
    };
    checkOffers.current = check;
    check();
    const t = setInterval(check, 15000);
    return () => clearInterval(t);
  }, [ordersRepo, authUid, state.status, onlineProviders, patchOrder, updateRemoteOrder]);

  // A technician rejected a job: the order comes back from Firestore with no offeredTo, so offer it
  // to the next nearest technician now instead of at the next 15-second check.
  const unoffered = (state.account?.orders ?? [])
    .filter((o) => o.dispatch === 'provider' && o.status === 'confirmed' && !o.provider.id && !o.offeredTo && o.declinedBy?.length)
    .map((o) => `${o.id}:${o.declinedBy!.length}`)
    .join(',');
  useEffect(() => {
    if (unoffered) checkOffers.current();
  }, [unoffered]);

  // Ask for a push token once signed in (after Home has asked for notification permission).
  useEffect(() => {
    if (state.status !== 'signedIn' || !repo) return;
    return watchPushToken((token) => { pushToken.current = token; });
  }, [state.status, repo]);

  /**
   * True when this number already has an account.
   * Firebase mode: "does users/{uid} exist" for the signed-in user. Before the code is confirmed
   * nobody is signed in and the rules block the read, so it answers false and register() checks
   * again after verification instead of overwriting an existing profile.
   */
  const accountExists = useCallback(async (phone: string) => {
    if (!repo) return (await findAccount(phone)) !== null;
    const user = getPhoneAuth().currentUser();
    // Before the code is confirmed (or if a different number was verified) we cannot look it up.
    if (!user || !isVerifiedNumber(user, phone)) return false;
    return (await loadAccountFor(phone, user.uid)) !== null;
  }, [repo, loadAccountFor]);

  /** Called after a successful OTP check for an existing user. `userId` comes from the auth provider. */
  const signIn = useCallback(async (phone: string, userId: string = `local:${phone}`) => {
    checkVerified(phone);
    const account = await loadAccountFor(phone, userId);
    if (!account) throw new Error('No account for this number');
    await createSession(phone);
    await ensureCatalog();
    enter(account, userId);
    return account;
  }, [checkVerified, loadAccountFor, ensureCatalog, enter]);

  /** Called after a successful OTP check for a new user. New users start with no cars. */
  const register = useCallback(async (phone: string, name: string, userId: string = `local:${phone}`) => {
    checkVerified(phone);
    // Firebase mode: if this number already has a profile, sign in to it instead of overwriting it.
    const existing = repo && isFirebaseUid(userId) ? await loadAccountFor(phone, userId) : null;
    const account: AccountData = existing ?? {
      user: { phone, name: name.trim(), createdAt: new Date().toISOString() },
      cars: [],
      addresses: [],
      orders: [],
    };
    if (!existing) {
      if (repo && isFirebaseUid(userId)) {
        try {
          await repo.createUser(userId, account.user);
        } catch (e) {
          throw new Error(firestoreMessage(e));
        }
      }
      await saveAccount(account);
    }
    await createSession(phone);
    await ensureCatalog();
    setJustRegistered(!existing);
    enter(account, userId);
    return account;
  }, [repo, checkVerified, loadAccountFor, ensureCatalog, enter]);

  const signOut = useCallback(async () => {
    // Stop the live listeners first: once Firebase signs out, the rules reject them.
    uidRef.current = null;
    stopListening.current?.();
    stopListening.current = null;
    stopOrders.current?.();
    stopOrders.current = null;
    stopProviders.current?.();
    stopProviders.current = null;
    remoteOrders.current.clear();
    await getPhoneAuth().signOut().catch(() => undefined);
    await clearSession();
    remoteRef.current = null;
    loadedRef.current = null;
    setAuthUid(null);
    setSyncError(null);
    setJustRegistered(false);
    setSkippedFirstCar(false);
    dispatch({ type: 'signedOut' });
  }, []);

  const addCar = useCallback((car: Omit<Car, 'id' | 'isDefault'> & { isDefault?: boolean }) => {
    const id = uid('car');
    dispatch({
      type: 'account',
      update: (a) => {
        const makeDefault = car.isDefault || a.cars.length === 0;
        const cars = a.cars.map((c) => (makeDefault ? { ...c, isDefault: false } : c));
        return { ...a, cars: [...cars, { ...car, id, isDefault: makeDefault }] };
      },
    });
    return id;
  }, []);

  const removeCar = useCallback((id: string) => {
    dispatch({
      type: 'account',
      update: (a) => {
        const cars = a.cars.filter((c) => c.id !== id);
        if (cars.length && !cars.some((c) => c.isDefault)) cars[0] = { ...cars[0], isDefault: true };
        return { ...a, cars };
      },
    });
  }, []);

  const addAddress = useCallback((addr: Omit<Address, 'id'>) => {
    const id = uid('addr');
    dispatch({
      type: 'account',
      update: (a) => {
        const makeDefault = addr.isDefault || a.addresses.length === 0;
        const addresses = a.addresses.map((x) => (makeDefault ? { ...x, isDefault: false } : x));
        return { ...a, addresses: [...addresses, { ...addr, id, isDefault: makeDefault }] };
      },
    });
    return id;
  }, []);

  const clearSyncError = useCallback(() => setSyncError(null), []);
  const clearJustRegistered = useCallback(() => setJustRegistered(false), []);
  /** Lets a new driver look around the app before adding a car (V2 feature 11). */
  const skipFirstCar = useCallback(() => {
    setJustRegistered(false);
    setSkippedFirstCar(true);
  }, []);

  const updateDraft = useCallback((patch: Partial<BookingDraft>) => dispatch({ type: 'draft', patch }), []);
  const startBooking = useCallback((serviceId: ServiceId) => dispatch({ type: 'resetDraft', serviceId }), []);
  /** Starts a booking like an earlier order: same service, option, car and address (V2 feature 15). */
  const bookAgain = useCallback((order: Order) => {
    dispatch({ type: 'setDraft', draft: rebookDraft(order, accountRef.current?.cars ?? []) });
  }, []);

  const placeOrder = useCallback((): Order => {
    const a = state.account;
    const d = state.draft;
    if (!a || !d.serviceId || !d.optionId || !d.carId || !d.address) throw new Error('Booking is incomplete');
    const car = a.cars.find((c) => c.id === d.carId);
    const promoApplied = d.serviceId === 'carwash' && isFirstWashFree(a.orders);
    const createdAt = new Date().toISOString();
    const userId = uidRef.current;
    const toFirestore = !!ordersRepo && isFirebaseUid(userId);
    // Sent to technicians when one who offers this service is online (V2 feature 8); otherwise the
    // prototype technician takes it, so a demo never waits forever. The test switch always sends it.
    const eligible = toFirestore ? eligibleProviders(onlineRef.current, d.serviceId, userId) : [];
    const dispatchMode: Order['dispatch'] = dispatchFor(eligible.length, providerTestMode);
    const base = d.providerBase ? { id: d.providerBase.id, name: d.providerBase.name, coords: d.providerBase.coords, phone: d.providerBase.phone } : undefined;
    // The prototype technician (simulated); with Provider Mode the real technician's details are added when they accept.
    const provider: Provider = dispatchMode === 'simulated'
      ? demoTechnician(d.serviceId, base, d.providerBase?.etaMin, d.providerBase?.phone)
      : { name: 'Waiting for a technician', rating: 0, vehicle: '', phone: '', base, etaMin: d.providerBase?.etaMin };
    // A verified insurance policy covers roadside help and discounts the rest (after the 2 December testing).
    // A policy that is still waiting for verification changes nothing.
    const baseQuote = buildQuote({ serviceId: d.serviceId, optionId: d.optionId, addOnIds: d.addOnIds, litres: d.litres, distanceKm: d.distanceKm, firstWashFree: promoApplied });
    const insurance = orderInsurance(d.serviceId, d.optionId, a.user.insurance, d.useInsurance !== false);
    const quote = insurance ? applyInsurance(baseQuote, d.serviceId, d.optionId, a.user.insurance) : baseQuote;
    const order: Order = {
      id: nextOrderId(a.orders, toFirestore ? userId : null),
      serviceId: d.serviceId,
      optionId: d.optionId,
      title: orderTitle(d.serviceId, d.optionId),
      carId: d.carId,
      carLabel: car ? `${car.model} · ${car.plate}` : 'Car',
      address: d.address,
      schedule: d.schedule ?? { kind: 'asap' },
      quote,
      promoApplied,
      payment: insurance?.benefit === 'covered' ? 'insurance' : d.payment,
      insurance,
      notes: d.notes,
      photoUri: d.photoUri,
      status: 'confirmed',
      statusHistory: [{ status: 'confirmed', at: createdAt }],
      createdAt,
      towTo: d.serviceId === 'emergency' && d.optionId === 'towing' ? d.towTo : undefined,
      provider,
      dispatch: dispatchMode,
      customerName: a.user.name,
      customerPhone: a.user.phone,
      customerPushToken: pushToken.current ?? undefined,
    };
    dispatch({ type: 'account', update: (acc) => ({ ...acc, orders: [order, ...acc.orders] }) });
    // Development build: save the order in Firestore (V2 feature 5). The copy on the phone stays as the
    // offline fallback; Firestore keeps the write and sends it when the phone is back online.
    // An order for technicians is first offered to the nearest one by road (V2 feature 8).
    if (toFirestore) {
      const created = (async () => {
        let placed = order;
        if (dispatchMode === 'provider' && eligible.length) {
          const offer = nextOffer({}, await rankByRoad(eligible, order.address.coords));
          if (offer) {
            const fields = { offeredTo: offer.offeredTo ?? undefined, offeredAt: offer.offeredAt ?? undefined, offeredBefore: offer.offeredBefore };
            placed = { ...order, ...fields };
            patchOrder(order.id, fields);
          }
        }
        await ordersRepo!.create(placed, userId);
      })();
      remoteOrders.current.set(order.id, created);
      created.catch((e) => {
        remoteOrders.current.delete(order.id);
        setSyncError(firestoreMessage(e));
      });
    }
    // Development build: upload the car photo so the technician can open it (V2 feature 13).
    if (repo && isFirebaseUid(userId) && order.photoUri) {
      uploadOrderPhoto(userId, order.id, order.photoUri)
        .then(({ path, url }) => {
          dispatch({ type: 'account', update: (acc) => ({ ...acc, orders: acc.orders.map((o) => (o.id === order.id ? { ...o, photoPath: path, photoUrl: url } : o)) }) });
          updateRemoteOrder(order.id, { photoPath: path, photoUrl: url });
        })
        .catch((e) => {
          console.warn('[photo] upload failed', e);
          setSyncError(PHOTO_UPLOAD_FAILED);
        });
    }
    return order;
  }, [state.account, state.draft, providerTestMode, repo, ordersRepo, updateRemoteOrder, patchOrder]);

  /** Moves an order to a new status and records when (statusHistory). */
  const setOrderStatus = useCallback((id: string, status: OrderStatus) => {
    const at = new Date().toISOString();
    // Simulated orders are moved along by this phone, so their status is saved to Firestore from here.
    // Orders sent to technicians are moved by the technician; the phone never writes those steps.
    const current = accountRef.current?.orders.find((o) => o.id === id);
    // An order rejected in Provider Mode on this phone is finished by the demo technician on the phone only.
    if (current && current.status !== status && (current.dispatch ?? 'simulated') !== 'provider' && !current.declinedBy?.length) {
      updateRemoteOrder(id, { status, statusHistory: withStatus(current, status, at).statusHistory });
    }
    dispatch({
      type: 'account',
      update: (a) => ({
        ...a,
        orders: a.orders.map((o) =>
          o.id === id && o.status !== status ? { ...withStatus(o, status, at), ...(status === 'accepted' ? { acceptedAt: at } : {}) } : o,
        ),
      }),
    });
  }, [updateRemoteOrder]);

  /**
   * Provider Mode on this phone (no Firestore): the technician accepts one of the phone's own orders,
   * which puts their details on the order exactly as a real acceptance would.
   */
  const acceptOrderOnDevice = useCallback((id: string, provider: Provider) => {
    const at = new Date().toISOString();
    dispatch({
      type: 'account',
      update: (a) => ({
        ...a,
        orders: a.orders.map((o) =>
          o.id === id && o.status === 'confirmed' ? { ...withStatus(o, 'accepted', at), acceptedAt: at, provider: { ...provider, base: o.provider.base, etaMin: o.provider.etaMin } } : o,
        ),
      }),
    });
  }, []);

  /**
   * Provider Mode on this phone: the test technician rejects one of the phone's own orders. Nobody
   * else is on this phone, so the demo technician takes it instead (with real technicians the order
   * moves to the next nearest one, see the offer check above).
   */
  const rejectOrderOnDevice = useCallback((id: string, technicianId: string) => {
    dispatch({
      type: 'account',
      update: (a) => ({
        ...a,
        orders: a.orders.map((o) =>
          o.id === id && o.status === 'confirmed' && !o.provider.id
            ? {
              ...o,
              dispatch: 'simulated' as const,
              declinedBy: [...(o.declinedBy ?? []), technicianId],
              provider: demoTechnician(o.serviceId, o.provider.base, o.provider.etaMin, o.provider.base?.phone),
            }
            : o,
        ),
      }),
    });
  }, []);

  /** Sends new insurance details for verification. Benefits wait until SANAD has verified them. */
  const saveInsurance = useCallback((input: InsuranceInput) => {
    const insurance = submitInsurance(input);
    dispatch({ type: 'account', update: (a) => ({ ...a, user: { ...a.user, insurance } }) });
    return insurance;
  }, []);

  /** Removes the driver's insurance from their profile. */
  const removeInsurance = useCallback(() => {
    dispatch({ type: 'account', update: (a) => { const { insurance: _gone, ...user } = a.user; return { ...a, user }; } });
  }, []);

  /**
   * Demo only, on a phone without Firebase: plays SANAD's check (verified or not). In the development
   * build only an admin can verify a policy (scripts/verify-insurance.ts); the rules refuse it from the app.
   */
  const reviewInsuranceOnDevice = useCallback((verified: boolean) => {
    dispatch({
      type: 'account',
      update: (a) => (a.user.insurance ? { ...a, user: { ...a.user, insurance: reviewInsurance(a.user.insurance, verified) as Insurance } } : a),
    });
  }, []);

  return useMemo(
    () => ({
      ...state,
      uid: authUid,
      authMode: getPhoneAuth().mode,
      /** Where the account is saved: Firestore in the development build, the phone otherwise. */
      dataSource: (repo && isFirebaseUid(authUid) ? 'firestore' : 'device') as 'firestore' | 'device',
      catalogSource,
      syncError,
      clearSyncError,
      /** True right after sign-up, until the first car is added. */
      justRegistered,
      /** Clears the sign-up confirmation (called once the first car is saved). */
      clearJustRegistered,
      /** True after "Skip for now" on Add Your First Car, so Home opens without a car. */
      skippedFirstCar,
      skipFirstCar,
      restoreSession,
      accountExists,
      signIn,
      register,
      signOut,
      addCar,
      removeCar,
      addAddress,
      updateDraft,
      startBooking,
      bookAgain,
      placeOrder,
      setOrderStatus,
      acceptOrderOnDevice,
      rejectOrderOnDevice,
      saveInsurance,
      removeInsurance,
      reviewInsuranceOnDevice,
      /** When on, new orders wait for Provider Mode on this phone instead of the simulation. */
      providerTestMode,
      setProviderTestMode,
      /** Technicians online right now (development build), for matching new orders. */
      onlineProviders,
    }),
    [state, authUid, repo, catalogSource, syncError, clearSyncError, justRegistered, clearJustRegistered, skippedFirstCar, skipFirstCar, restoreSession, accountExists, signIn, register, signOut, addCar, removeCar, addAddress, updateDraft, startBooking, bookAgain, placeOrder, setOrderStatus, acceptOrderOnDevice, rejectOrderOnDevice, saveInsurance, removeInsurance, reviewInsuranceOnDevice, providerTestMode, onlineProviders],
  );
}

/** SANAD's demo technician, who takes a job when no real technician can (prototype simulation). */
function demoTechnician(serviceId: ServiceId, base: Provider['base'], etaMin?: number, phone?: string): Provider {
  return {
    name: 'Ahmed Al-Mansouri',
    rating: 4.9,
    vehicle: serviceId === 'emergency' ? 'Flatbed tow truck' : 'Toyota Hilux service van',
    vehiclePlate: serviceId === 'emergency' ? '48213' : '61570',
    verified: false, // not a real technician, so no Verified badge
    phone: phone ?? '+97455550123',
    base,
    etaMin,
  };
}

export type AppModel = ReturnType<typeof useAppModel>;
const AppContext = createContext<AppModel | null>(null);

export function AppProvider({ children }: { children: React.ReactNode }) {
  const model = useAppModel();
  return <AppContext.Provider value={model}>{children}</AppContext.Provider>;
}

export function useApp(): AppModel {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useApp must be used inside AppProvider');
  return ctx;
}

const SIGNED_OUT: AccountData = { user: { phone: '', name: '', createdAt: '' }, cars: [], addresses: [], orders: [] };

/** Convenience hook for screens that only render when signed in (empty data while signing out). */
export function useAccount(): AccountData {
  const { account } = useApp();
  return account ?? SIGNED_OUT;
}
