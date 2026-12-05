/**
 * Verifies (or turns down) a driver's car insurance (added after the 2 December 2026 user testing).
 * Drivers send their policy from Profile > Car Insurance as 'pending'; the security rules stop the
 * app from marking it verified, so SANAD's check runs here as an admin with a service account key,
 * like add-provider.ts. This is the demo stand-in for checking the policy with the insurer.
 *
 *   npm run verify:insurance -- --phone 50123456 --key ~/sanad-key.json             # show the policy
 *   npm run verify:insurance -- --phone 50123456 --approve --key ~/sanad-key.json   # verified: benefits apply
 *   npm run verify:insurance -- --phone 50123456 --decline --note "Policy number not found" --key ~/sanad-key.json
 *
 * The driver's app updates live and shows a notification ("Insurance verified").
 */
import { readFileSync } from 'node:fs';
import { cert, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { COLLECTIONS, insuranceFromDoc, insuranceToDoc, toE164 } from '../src/models/firestore';
import { reviewInsurance } from '../src/models/insurance';

/** Reads a `--name value` argument. */
function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

async function main() {
  const local = (arg('phone') ?? fail('Missing --phone (8-digit Qatar number)')).replace(/\D/g, '').replace(/^974/, '');
  if (local.length !== 8) fail('The phone number must have 8 digits, e.g. 50123456');
  const phone = toE164(local);
  const approve = process.argv.includes('--approve');
  const decline = process.argv.includes('--decline');
  if (approve && decline) fail('Use either --approve or --decline, not both.');

  const keyPath = arg('key') ?? process.env.GOOGLE_APPLICATION_CREDENTIALS ?? fail('Missing service account key. Pass --key path/to/key.json or set GOOGLE_APPLICATION_CREDENTIALS.');
  const key = JSON.parse(readFileSync(keyPath.replace(/^~/, process.env.HOME ?? '~'), 'utf8'));
  initializeApp({ credential: cert(key), projectId: key.project_id });

  const user = await getAuth().getUserByPhoneNumber(phone).catch(() => fail(`No Firebase user with ${phone}.`));
  const ref = getFirestore().collection(COLLECTIONS.users).doc(user.uid);
  const snap = await ref.get();
  const insurance = insuranceFromDoc(snap.data()?.insurance);
  if (!insurance) fail(`${phone} has not added any insurance (Profile > Car Insurance).`);

  console.log(`${phone}: ${insurance.company}, policy ${insurance.policyNumber}, valid until ${insurance.expiry}, status ${insurance.status}`);
  if (!approve && !decline) {
    console.log('Nothing changed. Add --approve or --decline to record SANAD\'s check.');
    return;
  }
  const reviewed = reviewInsurance(insurance, approve, new Date(), arg('note'));
  await ref.update({ insurance: insuranceToDoc(reviewed) });
  console.log(approve ? 'Verified: the driver\'s benefits now apply on Review Order.' : `Not verified: ${reviewed.reviewNote}`);
}

main().catch((e) => fail(String(e?.stack ?? e)));
