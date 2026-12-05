/**
 * Changes after the Version 2 user testing on 2 December 2026:
 *  - a Reject button for technicians, so drivers do not wait 2 minutes for each one who cannot come;
 *  - car insurance, applied only once SANAD has verified the policy.
 */
import { insuranceFromDoc, orderFromDoc, orderToDoc, userFromDoc, userToDoc } from '../src/models/firestore';
import {
  INSURANCE_DISCOUNT_RATE, Insurance, applyInsurance, insuranceActive, insuranceBenefit, insuranceStatusText, orderInsurance, paymentText,
  reviewInsurance, submitInsurance, today, validateInsurance,
} from '../src/models/insurance';
import { rebookDraft } from '../src/models/orders';
import { buildQuote } from '../src/models/pricing';
import { ProviderProfile, openJobsFor, rejectJob } from '../src/models/providerJobs';
import { Order, User } from '../src/models/types';
import { MatchProvider, allDeclined, needsNewOffer, nextOffer, rankProviders, stillAvailable } from '../src/services/matching';
import { ProviderRepo, decodeOrder } from '../src/services/providerRepo';
import { FakeFirestore } from './fakeFirestore';

const T0 = '2026-12-02T10:00:00.000Z';
const NOW = new Date('2026-12-05T09:00:00.000Z');
const driver = { latitude: 25.31, longitude: 51.44 };

function order(patch: Partial<Order> = {}): Order {
  return {
    id: 'SND-1050-K7QF', serviceId: 'battery', optionId: 'jump', title: 'Battery Jump Start', carId: 'c', carLabel: 'Car',
    address: { id: 'a', label: 'CMU-Q', line: 'Education City', coords: driver, isDefault: false },
    schedule: { kind: 'asap' }, quote: buildQuote({ serviceId: 'battery', optionId: 'jump' }), payment: 'cash',
    status: 'confirmed', statusHistory: [{ status: 'confirmed', at: T0 }], createdAt: T0,
    provider: { name: 'Waiting for a technician', rating: 0, vehicle: '', phone: '' },
    dispatch: 'provider', offeredTo: 'prov-near', offeredAt: T0, offeredBefore: [], ...patch,
  };
}

/** The order as the driver's phone reads it back after a technician rejected it. */
function afterReject(o: Order, technicianId: string): Order {
  const f = rejectJob(o, technicianId);
  return { ...o, offeredTo: undefined, offeredAt: undefined, offeredBefore: f.offeredBefore, declinedBy: f.declinedBy };
}

const tech = (id: string, lat: number): MatchProvider => ({ id, name: id, services: [], origin: { latitude: lat, longitude: 51.44 }, isOnline: true });
const near = tech('prov-near', 25.315);
const mid = tech('prov-mid', 25.34);
const far = tech('prov-far', 25.45);

describe('Reject button for technicians (2 December testing)', () => {
  it('rejecting clears the offer and records the technician in declinedBy and offeredBefore', () => {
    expect(rejectJob(order(), 'prov-near')).toEqual({ offeredTo: null, offeredAt: null, offeredBefore: ['prov-near'], declinedBy: ['prov-near'] });
    expect(rejectJob(order({ offeredBefore: ['prov-far'], declinedBy: ['prov-x'] }), 'prov-near'))
      .toEqual({ offeredTo: null, offeredAt: null, offeredBefore: ['prov-far', 'prov-near'], declinedBy: ['prov-x', 'prov-near'] });
  });

  it('only the technician it is offered to can reject an open job', () => {
    expect(() => rejectJob(order(), 'prov-mid')).toThrow('no longer offered to you');
    expect(() => rejectJob(order({ status: 'accepted', provider: { name: 'A', rating: 5, vehicle: '', phone: '', id: 'prov-near' } }), 'prov-near')).toThrow('already been taken');
  });

  it('after a rejection the order needs a new offer at once, not after 2 minutes', () => {
    const rejected = afterReject(order(), 'prov-near');
    const online = new Set(['prov-near', 'prov-mid', 'prov-far']);
    expect(needsNewOffer(order(), online, Date.parse(T0) + 1000)).toBe(false);
    expect(needsNewOffer(rejected, online, Date.parse(T0) + 1000)).toBe(true);
  });

  it('goes to the next nearest technician and never back to the one who rejected it', () => {
    const ranked = rankProviders([near, mid, far], driver);
    const rejected = afterReject(order(), 'prov-near');
    const offer = nextOffer(rejected, ranked, T0);
    expect(offer?.offeredTo).toBe('prov-mid');
    // Even after everyone else had it (the loop starts again), the one who rejected it is skipped.
    const later = nextOffer({ offeredTo: 'prov-far', offeredBefore: ['prov-near', 'prov-mid'], declinedBy: ['prov-near'] }, ranked, T0);
    expect(later?.offeredTo).toBe('prov-mid');
  });

  it('when every technician nearby rejected it, it waits for someone new and Track Order says so', () => {
    const all = { ...order(), offeredTo: undefined, declinedBy: ['prov-near', 'prov-mid'] } as Order;
    const ranked = rankProviders([near, mid], driver);
    expect(nextOffer(all, ranked, T0)).toBeNull();
    expect(stillAvailable([near, mid], all)).toEqual([]);
    expect(allDeclined(all, [near, mid])).toBe(true);
    expect(allDeclined(all, [near, mid, far])).toBe(false); // a new technician came online
    expect(nextOffer(all, rankProviders([near, mid, far], driver), T0)?.offeredTo).toBe('prov-far');
  });

  it('ProviderRepo.reject writes only the offer fields, and the driver gets the order back with no offer', async () => {
    const db = new FakeFirestore();
    db.externalSet('orders/SND-1050-K7QF', { ...(orderToDoc(order({ offeredBefore: ['prov-far'] }), 'uid-driver') as unknown as Record<string, unknown>) });
    const repo = new ProviderRepo(db);
    const open: string[][] = [];
    repo.listenOpenJobs('prov-near', (orders) => open.push(orders.map((o) => o.id)), () => undefined);
    expect(open[open.length - 1]).toEqual(['SND-1050-K7QF']);
    await repo.reject(decodeOrder('SND-1050-K7QF', db.docs.get('orders/SND-1050-K7QF')!), 'prov-near', '2026-12-02T10:00:30.000Z');
    const doc = db.docs.get('orders/SND-1050-K7QF')!;
    expect(doc.offeredTo).toBeNull();
    expect(doc.declinedBy).toEqual(['prov-near']);
    expect(doc.offeredBefore).toEqual(['prov-far', 'prov-near']);
    expect(doc.status).toBe('confirmed');
    expect(doc.providerId).toBeNull();
    expect(open[open.length - 1]).toEqual([]); // gone from this technician's New requests
    const back = decodeOrder('SND-1050-K7QF', doc);
    expect(back.declinedBy).toEqual(['prov-near']);
    expect(back.offeredTo).toBeUndefined();
  });

  it('declinedBy is stored on new orders and read back', () => {
    const doc = orderToDoc(order({ declinedBy: ['prov-a'] }), 'uid-driver');
    expect(doc.declinedBy).toEqual(['prov-a']);
    expect(orderToDoc(order(), 'uid-driver').declinedBy).toEqual([]);
    expect(orderFromDoc('X', doc).declinedBy).toEqual(['prov-a']);
  });

  it('a rejected job no longer shows in the test technician\'s list once the demo technician takes it', () => {
    const profile: ProviderProfile = { id: 'device:50123456', name: 'Test', businessName: '', phone: '50123456', vehicle: '', rating: 5, services: [], isOnline: true, verified: false };
    const rejected = order({ dispatch: 'simulated', declinedBy: [profile.id] });
    expect(openJobsFor([rejected].filter((o) => o.dispatch === 'provider'), profile.services)).toEqual([]);
  });
});

describe('Car insurance, verified before it applies (2 December testing)', () => {
  const input = { company: 'Doha Motor Insurance', policyNumber: 'dmi-2026/4471', expiry: '2027-06-30' };

  it('checks the form', () => {
    expect(validateInsurance(input, NOW)).toEqual({});
    const bad = validateInsurance({ company: 'X', policyNumber: '12', expiry: '30/06/2027' }, NOW);
    expect(Object.keys(bad).sort()).toEqual(['company', 'expiry', 'policyNumber']);
    expect(validateInsurance({ ...input, expiry: '2026-12-01' }, NOW).expiry).toContain('expired');
    expect(validateInsurance({ ...input, expiry: '2027-02-30' }, NOW).expiry).toContain('YYYY-MM-DD');
  });

  it('a new policy waits for verification and gives no benefit yet', () => {
    const pending = submitInsurance(input, NOW);
    expect(pending).toMatchObject({ company: 'Doha Motor Insurance', policyNumber: 'DMI-2026/4471', status: 'pending' });
    expect(insuranceActive(pending, NOW)).toBe(false);
    const quote = buildQuote({ serviceId: 'battery', optionId: 'jump' });
    expect(applyInsurance(quote, 'battery', 'jump', pending, NOW)).toEqual(quote);
    expect(orderInsurance('battery', 'jump', pending, true, NOW)).toBeUndefined();
    expect(insuranceStatusText(pending, NOW)).toContain('waiting for verification');
  });

  it('a policy that was not verified, or has expired, gives no benefit either', () => {
    const rejected = reviewInsurance(submitInsurance(input, NOW), false, NOW);
    expect(rejected.status).toBe('rejected');
    expect(rejected.reviewNote).toBeTruthy();
    expect(insuranceActive(rejected, NOW)).toBe(false);
    const expired: Insurance = { ...reviewInsurance(submitInsurance(input, NOW), true, NOW), expiry: '2026-12-04' };
    expect(insuranceActive(expired, NOW)).toBe(false);
    expect(insuranceStatusText(expired, NOW)).toContain('expired');
  });

  it('once verified, roadside help is covered in full', () => {
    const verified = reviewInsurance(submitInsurance(input, NOW), true, NOW);
    expect(insuranceActive(verified, NOW)).toBe(true);
    const tow = buildQuote({ serviceId: 'emergency', optionId: 'towing', distanceKm: 8 });
    const covered = applyInsurance(tow, 'emergency', 'towing', verified, NOW);
    expect(covered.total).toBe(0);
    expect(covered.vat).toBe(0);
    expect(covered.lines[covered.lines.length - 1]).toEqual({ label: 'Covered by Doha Motor Insurance', amount: -240 });
    expect(insuranceBenefit('battery', 'jump')).toBe('covered');
    expect(insuranceBenefit('tire', 'flat')).toBe('covered');
    expect(insuranceBenefit('emergency', 'lockout')).toBe('covered');
  });

  it('once verified, everything else gets the discount before VAT', () => {
    const verified = reviewInsurance(submitInsurance(input, NOW), true, NOW);
    const oil = buildQuote({ serviceId: 'oil', optionId: 'conventional' }); // 120 + 5% VAT = 126
    const discounted = applyInsurance(oil, 'oil', 'conventional', verified, NOW);
    expect(INSURANCE_DISCOUNT_RATE).toBe(0.15);
    expect(discounted.subtotal).toBe(102);
    expect(discounted.vat).toBe(5.1);
    expect(discounted.total).toBe(107.1);
    expect(insuranceBenefit('battery', 'replace')).toBe('discount');
  });

  it('the order records the policy, and covered jobs are paid by the insurer', () => {
    const verified = reviewInsurance(submitInsurance(input, NOW), true, NOW);
    const ins = orderInsurance('emergency', 'towing', verified, true, NOW)!;
    expect(ins).toEqual({ company: 'Doha Motor Insurance', policyNumber: 'DMI-2026/4471', benefit: 'covered' });
    expect(orderInsurance('emergency', 'towing', verified, false, NOW)).toBeUndefined(); // switched off on Review Order
    const covered = order({ payment: 'insurance', insurance: ins });
    expect(paymentText(covered)).toBe('Covered by Doha Motor Insurance');
    expect(paymentText(order({ insurance: { ...ins, benefit: 'discount' } }))).toBe('Cash (Doha Motor Insurance discount)');
    expect(paymentText(order())).toBe('Cash');
    const doc = orderToDoc(covered, 'uid-driver');
    expect(doc.payment.method).toBe('insurance');
    expect(doc.insurance).toEqual(ins);
    expect(orderFromDoc('X', doc)).toMatchObject({ payment: 'insurance', insurance: ins });
    expect(orderToDoc(order(), 'uid-driver').insurance).toBeNull();
    // Book again starts a fresh booking paid in cash; insurance is applied again on Review Order if still valid.
    expect(rebookDraft(covered, []).payment).toBe('cash');
  });

  it('insurance is stored on the profile only when there is one, and read back safely', () => {
    const user: User = { phone: '50123456', name: 'Nasser', createdAt: T0 };
    expect('insurance' in userToDoc(user, [], [], false)).toBe(false);
    const pending = submitInsurance(input, NOW);
    const doc = userToDoc({ ...user, insurance: pending }, [], [], false);
    expect(doc.insurance).toEqual(pending);
    expect(userFromDoc(doc).insurance).toEqual(pending);
    expect(insuranceFromDoc({ company: 'X' })).toBeUndefined();
    expect(insuranceFromDoc({ ...pending, status: 'hacked' })?.status).toBe('pending');
  });

  it('today() is the local date', () => {
    expect(today(new Date(2026, 11, 5, 23, 30))).toBe('2026-12-05');
  });
});
