import { useEffect, useRef } from 'react';
import { InsuranceStatus } from '../models/insurance';
import { notify } from '../services/notifications';
import { useApp } from '../viewModels/AppContext';

/**
 * Tells the driver when SANAD has checked their insurance (after the 2 December testing): in the
 * development build an admin verifies it and the change arrives from Firestore while the app is open.
 * The status already there when the account loads is not announced again.
 */
export function InsuranceWatcher() {
  const { account, status } = useApp();
  const seen = useRef<InsuranceStatus | 'none' | null>(null);
  const insurance = account?.user.insurance;
  const now = insurance?.status ?? 'none';

  useEffect(() => {
    if (status !== 'signedIn') {
      seen.current = null;
      return;
    }
    const before = seen.current;
    seen.current = now;
    if (before !== 'pending' || !insurance) return;
    if (now === 'verified') notify('Insurance verified', `Your ${insurance.company} policy is verified. Your benefits now apply when you book.`);
    if (now === 'rejected') notify('Insurance not verified', 'We could not verify your policy. Check the details in Profile, then Car Insurance.');
  }, [now, status]);

  return null;
}
