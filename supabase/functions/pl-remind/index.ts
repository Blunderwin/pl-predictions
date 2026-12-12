// @ts-nocheck
// pl-remind (HANDOFF §14). {key:true} returns the VAPID public key for the page.
// {run:true}, posted by pg_cron every 10 minutes, sends what pl_push__due says is due.
// VAPID (RFC 8292) and aes128gcm (RFC 8291) in WebCrypto, no library; same code as the whist app's cw-invite.
const SB_URL = Deno.env.get("SUPABASE_URL");
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || (JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}").default);
const VAPID = JSON.parse(Deno.env.get("PL_VAPID_JWK") || "null");
const SUBJECT = "https://blunderwin.github.io/pl-predictions/";
const CORS = { "Access-Control-Allow-Origin":"*", "Access-Control-Allow-Headers":"authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods":"POST, OPTIONS" };
const enc = new TextEncoder();

const b64u = buf=> btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function unb64u(s){
  s = String(s).replace(/-/g, "+").replace(/_/g, "/");
  s += "===".slice((s.length + 3) % 4);
  return Uint8Array.from(atob(s), c=> c.charCodeAt(0));
}
function cat(...parts){
  const out = new Uint8Array(parts.reduce((n, p)=> n + p.length, 0));
  let i = 0;
  for(const p of parts){ out.set(p, i); i += p.length; }
  return out;
}
async function hmac(key, data){
  const k = await crypto.subtle.importKey("raw", key, { name:"HMAC", hash:"SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data));
}

let signer = null, pubKey = "";
async function vapidKey(){
  if(!signer){
    signer = await crypto.subtle.importKey("jwk", { kty:"EC", crv:"P-256", x:VAPID.x, y:VAPID.y, d:VAPID.d, ext:true }, { name:"ECDSA", namedCurve:"P-256" }, false, ["sign"]);
    pubKey = b64u(cat(new Uint8Array([4]), unb64u(VAPID.x), unb64u(VAPID.y)));
  }
  return signer;
}
const JWTS = new Map();
async function vapidAuth(endpoint){
  const aud = new URL(endpoint).origin, now = Math.floor(Date.now() / 1000), hit = JWTS.get(aud);
  if(hit && hit.exp - now > 3600) return hit.h;
  const key = await vapidKey(), exp = now + 12 * 3600;
  const unsigned = b64u(enc.encode(JSON.stringify({ typ:"JWT", alg:"ES256" }))) + "." + b64u(enc.encode(JSON.stringify({ aud, exp, sub:SUBJECT })));
  const sig = await crypto.subtle.sign({ name:"ECDSA", hash:"SHA-256" }, key, enc.encode(unsigned));
  const h = `vapid t=${unsigned}.${b64u(sig)}, k=${pubKey}`;
  JWTS.set(aud, { h, exp });
  return h;
}
async function encrypt(sub, text){
  const ua = unb64u(sub.p256dh), auth = unb64u(sub.auth);
  const as = await crypto.subtle.generateKey({ name:"ECDH", namedCurve:"P-256" }, true, ["deriveBits"]);
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", as.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", ua, { name:"ECDH", namedCurve:"P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name:"ECDH", public:uaKey }, as.privateKey, 256));
  const ikm = await hmac(await hmac(auth, shared), cat(enc.encode("WebPush: info\0"), ua, asPub, new Uint8Array([1])));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, enc.encode("Content-Encoding: aes128gcm\0\x01"))).slice(0, 16);
  const nonce = (await hmac(prk, enc.encode("Content-Encoding: nonce\0\x01"))).slice(0, 12);
  const key = await crypto.subtle.importKey("raw", cek, { name:"AES-GCM" }, false, ["encrypt"]);
  const body = new Uint8Array(await crypto.subtle.encrypt({ name:"AES-GCM", iv:nonce }, key, cat(enc.encode(text), new Uint8Array([2]))));
  const head = new Uint8Array(21);
  head.set(salt, 0);
  new DataView(head.buffer).setUint32(16, 4096);
  head[20] = asPub.length;
  return cat(head, asPub, body);
}
async function push(sub, text, ttl, urgency){
  const r = await fetch(sub.endpoint, { method:"POST", headers:{ Authorization:await vapidAuth(sub.endpoint), "Content-Encoding":"aes128gcm", "Content-Type":"application/octet-stream", TTL:String(ttl), Urgency:urgency }, body:await encrypt(sub, text) });
  await r.body?.cancel();
  return r.status;
}
async function rpc(fn, args){
  const h = { "Content-Type":"application/json", apikey:SB_KEY };
  if(SB_KEY.startsWith("eyJ")) h.Authorization = "Bearer " + SB_KEY;
  const r = await fetch(`${SB_URL}/rest/v1/rpc/${fn}`, { method:"POST", headers:h, body:JSON.stringify(args) });
  const t = await r.text();
  if(!r.ok){ let m = t; try{ m = JSON.parse(t).message || t; }catch(_){} throw new Error(m || ("HTTP " + r.status)); }
  return t ? JSON.parse(t) : null;
}
async function table(path){
  const h = { apikey:SB_KEY };
  if(SB_KEY.startsWith("eyJ")) h.Authorization = "Bearer " + SB_KEY;
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, { headers:h });
  if(!r.ok) throw new Error((await r.text()) || ("HTTP " + r.status));
  return r.json();
}
const reply = (o, status = 200)=> new Response(JSON.stringify(o), { status, headers:{ ...CORS, "Content-Type":"application/json" } });

function message(r){
  const mins = Math.max(1, Math.round((new Date(r.kickoff).getTime() - Date.now()) / 60000));
  const hrs = Math.round(mins / 60);
  const left = hrs >= 1 ? `${hrs} hour${hrs > 1 ? "s" : ""}` : `${mins} min`;
  return { title:`KO in ${left}`, body:"You haven't done your predictions.", tag:`pl-md-${r.season}-${r.matchday}` };
}

Deno.serve(async req=>{
  if(req.method==="OPTIONS") return new Response("ok", { headers:{ ...CORS, "Access-Control-Allow-Headers":req.headers.get("Access-Control-Request-Headers") || CORS["Access-Control-Allow-Headers"] } });
  let b = {};
  try{ b = (await req.json()) || {}; }catch(_){}
  if(!VAPID || !VAPID.d) return reply({ error:"Reminders aren't set up on the server yet." }, 500);
  if(b.key){ await vapidKey(); return reply({ key:pubKey }); }
  if(b.test){
    try{
      if(!(await rpc("pl_pin_ok", { p_player:b.player, p_pin:String(b.pin || "") }))) return reply({ error:"Wrong code." }, 403);
      const subs = await table(`pl_push_subs?player_id=eq.${encodeURIComponent(b.player)}&select=endpoint,p256dh,auth`);
      const text = JSON.stringify({ title:"Test reminder", body:"Reminders are working on this device.", tag:"pl-test" });
      const results = await Promise.all(subs.map(s=> push(s, text, 300, "high").then(st=> ({ host:new URL(s.endpoint).host, status:st }), e=> ({ host:new URL(s.endpoint).host, error:String(e) }))));
      return reply({ subs:subs.length, results });
    }catch(e){
      return reply({ error:String(e && e.message || e) }, 500);
    }
  }
  if(!b.run) return reply({ error:"Nothing to do." }, 400);
  try{
    const due = (await rpc("pl_push__due", {})) || [];
    let sent = 0, failed = 0;
    const gone = [];
    await Promise.all(due.map(async r=>{
      const text = JSON.stringify(message(r));
      const ttl = Math.max(60, Math.floor((new Date(r.kickoff).getTime() - Date.now()) / 1000));
      const urgency = r.kind === "late" ? "high" : "normal";
      for(const s of r.subs || []){
        try{
          const st = await push(s, text, ttl, urgency);
          if(st===404 || st===410) gone.push(s.endpoint);
          else if(st >= 200 && st < 300) sent++;
          else{ failed++; console.warn("Push refused:", st, new URL(s.endpoint).host); }
        }catch(e){ failed++; console.warn("Push failed:", e); }
      }
    }));
    if(gone.length) await rpc("pl_push__gone", { p_endpoints:gone }).catch(e=> console.warn("Prune failed:", e));
    return reply({ due:due.length, sent, failed, gone:gone.length });
  }catch(e){
    return reply({ error:String(e && e.message || e) }, 500);
  }
});
