// Asks App Store Connect and Google Play how this app is doing, and writes the answer to a JSON file:
//   node store-status.mjs status.json
// Reads the app's ID from APP_ID or the usual settings files. Apple needs ASC_KEY_ID, ASC_ISSUER_ID and ASC_KEY_P8;
// Google needs PLAY_SERVICE_ACCOUNT_JSON (a service account with access to the app). Either half can be missing.
import { createPrivateKey, sign } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const env = process.env;
const ASC = env.ASC_BASE || 'https://api.appstoreconnect.apple.com';
const PLAY = env.PLAY_BASE || 'https://androidpublisher.googleapis.com/androidpublisher/v3';
const b64u = (b) => Buffer.from(b).toString('base64url');
const jwt = (header, payload, key, alg) => {
  const data = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(payload))}`;
  const sig = sign('sha256', Buffer.from(data), alg === 'ES256' ? { key: createPrivateKey(key), dsaEncoding: 'ieee-p1363' } : createPrivateKey(key));
  return `${data}.${b64u(sig)}`;
};

// ---- which app ----
function app() {
  const tryJson = (p) => { try { return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null; } catch { return null; } };
  for (const p of ['app/app.json', 'app.json', 'app/capacitor.config.json', 'capacitor.config.json']) {
    const j = tryJson(p);
    if (j?.appId) return { id: env.APP_ID || j.appId, name: j.name || j.appName || '' };
  }
  for (const p of ['capacitor.config.ts', 'app/capacitor.config.ts']) {
    if (!existsSync(p)) continue;
    const t = readFileSync(p, 'utf8'), id = (t.match(/appId:\s*['"]([^'"]+)/) || [])[1];
    if (id) return { id: env.APP_ID || id, name: (t.match(/appName:\s*['"]([^'"]+)/) || [])[1] || '' };
  }
  return { id: env.APP_ID || '', name: '' };
}

// ---- Apple ----
async function apple(bundleId) {
  if (!env.ASC_KEY_ID || !env.ASC_ISSUER_ID || !env.ASC_KEY_P8) return { skipped: 'No App Store Connect key (ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_P8)' };
  const now = Math.floor(Date.now() / 1000);
  const token = jwt({ alg: 'ES256', kid: env.ASC_KEY_ID, typ: 'JWT' }, { iss: env.ASC_ISSUER_ID, iat: now, exp: now + 1100, aud: 'appstoreconnect-v1' }, env.ASC_KEY_P8, 'ES256');
  const get = async (path) => {
    const r = await fetch(ASC + path, { headers: { Authorization: `Bearer ${token}` } });
    if (!r.ok) throw new Error(`App Store Connect said ${r.status}: ${(await r.text()).slice(0, 300)}`);
    return r.json();
  };
  const apps = await get(`/v1/apps?filter[bundleId]=${encodeURIComponent(bundleId)}&fields[apps]=name,bundleId`);
  const a = apps.data?.[0];
  if (!a) return { missing: `No app with the bundle ID ${bundleId} in App Store Connect yet` };
  const out = { name: a.attributes?.name || '', appleId: a.id };
  // versions, newest first
  const v = await get(`/v1/apps/${a.id}/appStoreVersions?filter[platform]=IOS&limit=5&fields[appStoreVersions]=versionString,appStoreState,appVersionState,createdDate`);
  out.versions = (v.data || []).map((x) => ({ version: x.attributes.versionString, state: x.attributes.appVersionState || x.attributes.appStoreState, storeState: x.attributes.appStoreState, created: x.attributes.createdDate }))
    .sort((x, y) => String(y.created).localeCompare(String(x.created))).slice(0, 3);
  // the review submission (shows "unresolved issues" when Apple has asked something)
  try {
    const s = await get(`/v1/reviewSubmissions?filter[app]=${a.id}&filter[platform]=IOS&limit=5&fields[reviewSubmissions]=state,submittedDate`);
    const subs = (s.data || []).map((x) => ({ state: x.attributes.state, submitted: x.attributes.submittedDate })).sort((x, y) => String(y.submitted || '').localeCompare(String(x.submitted || '')));
    if (subs[0]) out.submission = subs[0];
  } catch (e) { out.submissionError = e.message; }
  // TestFlight builds
  try {
    const b = await get(`/v1/builds?filter[app]=${a.id}&sort=-uploadedDate&limit=3&fields[builds]=version,uploadedDate,processingState,expired&include=buildBetaDetail,preReleaseVersion&fields[buildBetaDetails]=externalBuildState,internalBuildState&fields[preReleaseVersions]=version`);
    const inc = new Map((b.included || []).map((x) => [`${x.type}/${x.id}`, x]));
    out.builds = (b.data || []).map((x) => {
      const beta = inc.get(`buildBetaDetails/${x.relationships?.buildBetaDetail?.data?.id}`)?.attributes || {};
      const pre = inc.get(`preReleaseVersions/${x.relationships?.preReleaseVersion?.data?.id}`)?.attributes || {};
      return { version: pre.version || '', build: x.attributes.version, uploaded: x.attributes.uploadedDate, processing: x.attributes.processingState, expired: !!x.attributes.expired, external: beta.externalBuildState || '', internal: beta.internalBuildState || '' };
    });
  } catch (e) { out.buildsError = e.message; }
  return out;
}

// ---- Google ----
async function google(pkg) {
  if (!env.PLAY_SERVICE_ACCOUNT_JSON) return { skipped: 'No Google Play key (PLAY_SERVICE_ACCOUNT_JSON)' };
  const sa = JSON.parse(env.PLAY_SERVICE_ACCOUNT_JSON);
  const now = Math.floor(Date.now() / 1000), aud = sa.token_uri || 'https://oauth2.googleapis.com/token';
  const assertion = jwt({ alg: 'RS256', typ: 'JWT' }, { iss: sa.client_email, scope: 'https://www.googleapis.com/auth/androidpublisher', aud, iat: now, exp: now + 3000 }, sa.private_key, 'RS256');
  const t = await fetch(env.PLAY_TOKEN_URL || aud, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${assertion}` });
  if (!t.ok) throw new Error(`Google sign-in said ${t.status}: ${(await t.text()).slice(0, 300)}`);
  const auth = { Authorization: `Bearer ${(await t.json()).access_token}` };
  const call = async (method, path) => {
    const r = await fetch(`${PLAY}/applications/${encodeURIComponent(pkg)}${path}`, { method, headers: auth });
    if (!r.ok) {
      const m = (await r.text()).slice(0, 300);
      if (r.status === 404) return { missing: `Google Play has no app ${pkg} that this key can see (create the app, or invite the service account to it)` };
      throw new Error(`Google Play said ${r.status}: ${m}`);
    }
    return r.status === 204 ? {} : r.json();
  };
  const edit = await call('POST', '/edits');
  if (edit.missing) return edit;
  try {
    const tracks = await call('GET', `/edits/${edit.id}/tracks`);
    return {
      tracks: (tracks.tracks || []).map((tr) => ({
        track: tr.track,
        releases: (tr.releases || []).map((r) => ({ name: r.name || '', status: r.status, versionCodes: r.versionCodes || [], fraction: r.userFraction ?? null }))
      })).filter((tr) => tr.releases.length)
    };
  } finally { try { await call('DELETE', `/edits/${edit.id}`); } catch {} }
}

const a = app();
const out = { checkedAt: new Date().toISOString(), appId: a.id, name: a.name };
if (!a.id) out.error = 'No app ID: set APP_ID, or keep it in app.json or capacitor.config.json';
else {
  for (const [k, f] of [['apple', apple], ['google', google]]) {
    try { out[k] = await f(a.id); } catch (e) { out[k] = { error: e.message }; }
  }
}
writeFileSync(process.argv[2] || 'status.json', JSON.stringify(out, null, 2) + '\n');
console.log(JSON.stringify(out, null, 2));
