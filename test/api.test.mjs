// node test/api.test.mjs  -> starts a throwaway server and walks the whole money flow
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = mkdtempSync(path.join(tmpdir(), 'asopay-'));
const PORT = 5399;
const B = `http://127.0.0.1:${PORT}/api`;
const env = { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PAYSTACK_SECRET_KEY: '' };
const srv = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise((r) => srv.stdout.once('data', r));

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log('ok   ', msg); } else { fail++; console.log('FAIL ', msg); } };
async function call(p, { method = 'GET', body, key, origin } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (key) headers['X-Admin-Key'] = key;
  if (origin) headers.Origin = origin;
  const r = await fetch(B + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}

try {
  let r = await call('/config');
  ok(r.status === 200 && r.json.paystack === false, 'config says demo payments');

  r = await call('/events/tola-and-dami');
  ok(r.status === 200 && r.json.stats.orders === 38 && r.json.pay.test === true, 'demo event seeded with 38 orders');
  ok(!('adminHash' in r.json) && !JSON.stringify(r.json).includes('token'), 'public event leaks no secrets');

  // create
  r = await call('/events', { method: 'POST', body: { title: 'x', packages: [] } });
  ok(r.status === 400, 'rejects bad event');
  r = await call('/events', { method: 'POST', body: { title: 'Ada @ 60', packages: [{ name: 'Fabric', price: 20000, yards: 6 }, { name: 'Gele', price: 9000 }], payModes: { online: true, transfer: true }, bank: { bank: 'GTBank', number: '0123456789', name: 'Ada Obi' }, deadline: '2099-01-01', organiser: { name: 'Ngozi', phone: '0803 111 2222' } } });
  ok(r.status === 201 && /^ada-60-/.test(r.json.slug) && r.json.key.length === 10, 'creates event ' + r.json.slug);
  const lg = await call('/events', { method: 'POST', body: { title: "Mrs Adebayo-Williams's 60th Birthday Thanksgiving", packages: [{ name: 'Fabric', price: 20000 }] } });
  ok(lg.status === 201 && lg.json.slug.length <= 25 && /^mrs-adebayo-williams-[a-z0-9]{4}$/.test(lg.json.slug), 'long names give short links: ' + lg.json.slug);
  const { slug, key } = r.json;
  r = await call('/events', { method: 'POST', origin: 'https://evil.example', body: { title: 'Nope nope', packages: [{ name: 'a', price: 1 }] } });
  ok(r.status === 403, 'blocks cross-site create');

  // order: price comes from the server, not the client
  r = await call(`/events/${slug}`);
  const [fab, gele] = r.json.packages;
  r = await call(`/events/${slug}/orders`, { method: 'POST', body: { name: 'Chidinma Eze', phone: '08031234567', items: [{ packageId: fab.id, qty: 2 }, { packageId: gele.id, qty: 1 }], amount: 1 } });
  ok(r.status === 201 && r.json.amount === 49000, 'order total computed on server (49,000)');
  const o1 = r.json;
  r = await call(`/events/${slug}/orders`, { method: 'POST', body: { name: 'A', phone: '1', items: [] } });
  ok(r.status === 400, 'rejects bad order');

  // guest view + wrong token
  r = await call(`/orders/${slug}/${o1.id}?k=wrong`);
  ok(r.status === 404, 'wrong ticket token is refused');
  r = await call(`/orders/${slug}/${o1.id}?k=${o1.token}`);
  ok(r.json.order.status === 'unpaid' && r.json.order.code.length === 6, 'ticket shows unpaid + pickup code');

  // demo payment
  r = await call(`/orders/${slug}/${o1.id}/pay?k=${o1.token}`, { method: 'POST' });
  ok(r.json.paid && r.json.test && r.json.order.status === 'paid', 'demo payment marks order paid');

  // transfer claim -> organiser confirms part, then cash for the rest
  r = await call(`/events/${slug}/orders`, { method: 'POST', body: { name: 'Bola Ade', phone: '08039990000', items: [{ packageId: fab.id, qty: 1 }] } });
  const o2 = r.json;
  r = await call(`/orders/${slug}/${o2.id}/claim?k=${o2.token}`, { method: 'POST', body: { amount: 15000, note: 'Narration: Bola' } });
  ok(r.json.order.status === 'awaiting', 'transfer claim -> awaiting');

  r = await call(`/admin/${slug}`, { key: 'nope' });
  ok(r.status === 401, 'wrong organiser key refused');
  r = await call(`/admin/${slug}`, { key });
  ok(r.status === 200 && r.json.orders.length === 2, 'organiser sees both orders');
  ok(r.json.orders.every((o) => o.plan === null), 'orders without a plan have plan: null');
  const claim = r.json.orders.find((o) => o.id === o2.id).claims[0];
  r = await call(`/admin/${slug}/orders/${o2.id}`, { method: 'POST', key, body: { action: 'confirm', claim: claim.id } });
  ok(r.json.order.status === 'part' && r.json.order.paid === 15000, 'confirmed claim -> part paid 15,000');
  r = await call(`/admin/${slug}/orders/${o2.id}`, { method: 'POST', key, body: { action: 'collect' } });
  ok(r.status === 409, 'cannot hand over fabric before full payment');
  r = await call(`/admin/${slug}/orders/${o2.id}`, { method: 'POST', key, body: { action: 'cash', amount: 5000 } });
  ok(r.json.order.status === 'paid', 'cash top-up -> paid');

  // pickup by code (QR payload form) and no double collection
  r = await call(`/orders/${slug}/${o1.id}?k=${o1.token}`);
  const code = r.json.order.code;
  r = await call(`/admin/${slug}/pickup`, { method: 'POST', key, body: { code: `ASOPAY:${slug}:${code}` } });
  ok(r.json.order?.id === o1.id, 'QR payload finds the order');
  r = await call(`/admin/${slug}/orders/${o1.id}`, { method: 'POST', key, body: { action: 'collect' } });
  ok(!!r.json.order.collectedAt, 'collected');
  r = await call(`/admin/${slug}/orders/${o1.id}`, { method: 'POST', key, body: { action: 'collect' } });
  ok(r.status === 409, 'second collection blocked');

  // doorstep delivery: off by default, then on with a fee
  r = await call(`/events/${slug}/orders`, { method: 'POST', body: { name: 'Door Guest', phone: '08035550000', items: [{ packageId: gele.id, qty: 1 }], fulfil: 'door', address: '12 Admiralty Way, Lekki' } });
  ok(r.status === 400, 'no delivery until the organiser turns it on');
  r = await call(`/admin/${slug}`, { method: 'PATCH', key, body: { delivery: { pickup: true, door: true, fee: 2500, note: 'Lagos only' } } });
  r = await call(`/events/${slug}`);
  ok(r.json.delivery.door === true && r.json.delivery.fee === 2500, 'event shows delivery + fee');
  r = await call(`/events/${slug}/orders`, { method: 'POST', body: { name: 'Door Guest', phone: '08035550000', items: [{ packageId: gele.id, qty: 1 }], fulfil: 'door', address: 'x' } });
  ok(r.status === 400, 'delivery needs an address');
  r = await call(`/events/${slug}/orders`, { method: 'POST', body: { name: 'Door Guest', phone: '08035550000', items: [{ packageId: gele.id, qty: 1 }], fulfil: 'door', address: '12 Admiralty Way, Lekki' } });
  ok(r.status === 201 && r.json.amount === 11500, 'delivery fee added to the total (9,000 + 2,500)');
  const od = r.json;
  r = await call(`/orders/${slug}/${od.id}?k=${od.token}`);
  ok(r.json.order.fulfil === 'door' && r.json.order.address === '12 Admiralty Way, Lekki' && r.json.order.deliveryFee === 2500, 'ticket shows the delivery address');
  r = await call(`/admin/${slug}`, { method: 'PATCH', key, body: { delivery: { pickup: false, door: false } } });
  ok(r.status === 400, 'cannot turn off both pickup and delivery');

  // instalments: 3 parts, pay part by part, code only unlocks at the end
  r = await call(`/events/${slug}/orders`, { method: 'POST', body: { name: 'Kemi Part', phone: '08031112222', items: [{ packageId: fab.id, qty: 1 }, { packageId: gele.id, qty: 1 }], parts: 3 } });
  const o3 = r.json;
  const pl = o3.plan?.parts || [];
  ok(r.status === 201 && pl.length === 3 && pl.reduce((s, p) => s + p.amount, 0) === 29000 && pl[1].amount === 9600 && pl[0].amount === 9800, 'order split into 3 parts that add up (9,800 + 9,600 + 9,600)');
  ok(pl[2].by === '2099-01-01' && pl[0].by < pl[1].by, 'last part due on the closing date');
  r = await call(`/events/${slug}/orders`, { method: 'POST', body: { name: 'Too Many', phone: '08031112223', items: [{ packageId: fab.id, qty: 1 }], parts: 9 } });
  ok(r.status === 201 && r.json.plan.parts.length === 3, 'parts capped at the event maximum');
  r = await call(`/orders/${slug}/${o3.id}/pay?k=${o3.token}`, { method: 'POST' });
  ok(r.json.order.status === 'part' && r.json.order.paid === 9800 && r.json.order.plan.done === 1 && r.json.order.plan.next.amount === 9600, 'pay -> part 1 paid, part 2 next');
  r = await call(`/orders/${slug}/${o3.id}/pay?k=${o3.token}`, { method: 'POST', body: { amount: 50 } });
  ok(r.status === 400, 'tiny custom amount refused');
  r = await call(`/orders/${slug}/${o3.id}/pay?k=${o3.token}`, { method: 'POST', body: { full: true } });
  ok(r.json.order.status === 'paid' && r.json.order.plan.done === 3, 'pay all the rest at once');
  r = await call(`/admin/${slug}`, { method: 'PATCH', key, body: { instal: { on: false } } });
  r = await call(`/events/${slug}/orders`, { method: 'POST', body: { name: 'No Split', phone: '08031112224', items: [{ packageId: fab.id, qty: 1 }], parts: 2 } });
  ok(r.status === 400, 'no instalments once the organiser turns them off');
  r = await call(`/events/tola-and-dami`);
  ok(r.json.instal.on === true, 'events allow instalments by default');

  // close orders
  r = await call(`/admin/${slug}`, { method: 'PATCH', key, body: { closed: true } });
  r = await call(`/events/${slug}/orders`, { method: 'POST', body: { name: 'Late Guest', phone: '08030000001', items: [{ packageId: fab.id, qty: 1 }] } });
  ok(r.status === 409, 'closed event takes no new orders');

  // guests pay any amount they choose
  const fx = await call('/events', { method: 'POST', body: { title: 'Flex pay party', packages: [{ name: 'Fabric', price: 30000 }], deadline: '2099-01-01' } });
  const fxEv = (await call('/events/' + fx.json.slug)).json;
  r = await call(`/events/${fx.json.slug}/orders`, { method: 'POST', body: { name: 'Bit By Bit', phone: '08030001111', items: [{ packageId: fxEv.packages[0].id, qty: 1 }] } });
  const fo = r.json;
  r = await call(`/orders/${fx.json.slug}/${fo.id}/pay?k=${fo.token}`, { method: 'POST', body: { amount: 400 } });
  ok(r.status === 400 && r.json.error === 'amount', 'custom amount under ₦500 is refused');
  r = await call(`/orders/${fx.json.slug}/${fo.id}/pay?k=${fo.token}`, { method: 'POST', body: { amount: 12500 } });
  ok(r.status === 200 && r.json.order.paid === 12500 && r.json.order.status === 'part' && !r.json.order.plan, 'guest pays ₦12,500 of ₦30,000');
  r = await call(`/orders/${fx.json.slug}/${fo.id}/pay?k=${fo.token}`, { method: 'POST', body: { amount: 20000 } });
  ok(r.status === 400 && r.json.error === 'amount', 'cannot pay more than is left');
  r = await call(`/orders/${fx.json.slug}/${fo.id}/pay?k=${fo.token}`, { method: 'POST', body: { amount: 17500 } });
  ok(r.status === 200 && r.json.paid === true, 'second amount clears the balance');
  r = await call(`/admin/${fx.json.slug}`, { method: 'PATCH', key: fx.json.key, body: { instal: { on: false } } });
  r = await call(`/events/${fx.json.slug}/orders`, { method: 'POST', body: { name: 'No Parts', phone: '08030002222', items: [{ packageId: fxEv.packages[0].id, qty: 1 }] } });
  const fo2 = r.json;
  r = await call(`/orders/${fx.json.slug}/${fo2.id}/pay?k=${fo2.token}`, { method: 'POST', body: { amount: 5000 } });
  ok(r.status === 400 && r.json.error === 'no_instalments', 'part payments off: custom amount refused');

  // organiser accounts: number + password
  const evb = (title) => ({ title, packages: [{ name: 'Fabric', price: 20000 }], organiser: { name: 'Funmi Ade', phone: '0805 555 1234' } });
  r = await call('/events', { method: 'POST', body: { ...evb('Short pw'), password: '123' } });
  ok(r.status === 400 && r.json.error === 'password', 'password needs 6+ characters');
  r = await call('/events', { method: 'POST', body: { ...evb('Demo number'), organiser: { phone: '0803 000 0000' }, password: 'secret12' } });
  ok(r.status === 400 && r.json.error === 'demo_phone', 'demo number cannot own events');
  const a1 = await call('/events', { method: 'POST', body: { ...evb('Funmi first party'), password: 'secret12' } });
  ok(a1.status === 201 && a1.json.account === true, 'event linked to a new account');
  r = await call('/events', { method: 'POST', body: { ...evb('Wrong pw party'), password: 'other999' } });
  ok(r.status === 409 && r.json.error === 'account_password', 'same number, wrong password is refused');
  const a2 = await call('/events', { method: 'POST', body: { ...evb('Funmi second party'), organiser: { name: 'Funmi', phone: '+234 805 555 1234' }, password: 'secret12' } });
  ok(a2.status === 201 && a2.json.events === 2, 'second event joins the same account (+234 form)');
  r = await call('/login', { method: 'POST', body: { phone: '08055551234', password: 'nope-nope' } });
  ok(r.status === 401 && r.json.error === 'bad_login', 'wrong password cannot log in');
  r = await call('/login', { method: 'POST', body: { phone: '08099999999', password: 'secret12' } });
  ok(r.status === 401 && r.json.error === 'bad_login', 'unknown number gives the same answer');
  r = await call('/login', { method: 'POST', body: { phone: '0805 555 1234', password: 'secret12' } });
  ok(r.status === 200 && r.json.events.length === 2 && r.json.events[0].slug === a2.json.slug && r.json.events.every((x) => x.key) && r.json.name === 'Funmi', 'log in returns both events with keys');
  r = await call('/admin/' + r.json.events[1].slug, { key: r.json.events[1].key });
  ok(r.status === 200 && r.json.event.title === 'Funmi first party', 'returned key opens the dashboard');
  r = await call('/login', { method: 'POST', body: { phone: '0803 000 0000', password: 'demo2026' } });
  ok(r.status === 200 && r.json.demo && r.json.events[0].key === 'demo-2026', 'demo account logs in');
  for (let i = 0; i < 11; i++) r = await call('/login', { method: 'POST', body: { phone: '0803 000 0000', password: 'demo2026' } });
  ok(r.status === 200, 'demo account never gets locked');
  for (let i = 0; i < 11; i++) r = await call('/login', { method: 'POST', body: { phone: '0805 555 1234', password: 'guess' + i } });
  ok(r.status === 429, 'real number locks after 10 wrong tries');
  r = await call('/login', { method: 'POST', origin: 'https://evil.example', body: { phone: '0803 000 0000', password: 'demo2026' } });
  ok(r.status === 403, 'blocks cross-site log in');

  // demo reset
  r = await call('/demo/reset', { method: 'POST' });
  r = await call('/events/tola-and-dami');
  ok(r.json.stats.orders === 38, 'demo reset');

  // pages
  for (const p of ['/', `/e/${slug}`, `/o/${slug}/${o1.id}`, `/a/${slug}`, '/common.js', '/app.css', '/icon.svg']) {
    const x = await fetch(`http://127.0.0.1:${PORT}${p}`);
    ok(x.status === 200, `page ${p}`);
  }
  const prev = await (await fetch(`http://127.0.0.1:${PORT}/e/tola-and-dami`)).text();
  ok(prev.includes('og:title" content="Aso-ebi for Tola &amp; Dami&#39;s Wedding"') && prev.includes(`http://127.0.0.1:${PORT}/og.png`), 'guest page link preview');
  const home = await (await fetch(`http://127.0.0.1:${PORT}/`)).text();
  ok(home.includes(`content="http://127.0.0.1:${PORT}/og.png"`), 'landing og image is absolute');
  const t = await fetch(`http://127.0.0.1:${PORT}/../server.js`);
  ok(t.status === 404, 'no path traversal');
} finally {
  srv.kill();
  setTimeout(() => rmSync(DATA, { recursive: true, force: true }), 300);
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exitCode = fail ? 1 : 0;
}
