// Makes PLATFORM_ADMIN_EMAIL, with PLATFORM_ADMIN_PASSWORD, the one platform administrator: the way back
// in after a lost or stolen password. Run it where the API runs: npm run admin
import { passwordProblem } from './auth.ts';
import { createPool } from './db.ts';
import { resetPlatformAdmin } from './foundation.ts';
import { PLATFORM_PERMISSIONS } from './seed.ts';

const { DATABASE_URL, PLATFORM_ADMIN_EMAIL: email, PLATFORM_ADMIN_PASSWORD: password } = process.env;
if (!DATABASE_URL || !email || !password) { console.error('Set DATABASE_URL, PLATFORM_ADMIN_EMAIL and PLATFORM_ADMIN_PASSWORD.'); process.exit(1); }
if (passwordProblem(password, [email], 12)) { console.error('Use a password of at least 12 characters that is not easy to guess.'); process.exit(1); }
const pool = createPool(DATABASE_URL);
const others = await resetPlatformAdmin(pool, email, password, PLATFORM_PERMISSIONS);
console.log(`${email} can sign in as the platform administrator. Everyone is signed out of that account${others ? `, and ${others} other administrator account(s) were turned off` : ''}.`);
await pool.end();
