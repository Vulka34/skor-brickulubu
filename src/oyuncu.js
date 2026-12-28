// Oyuncu portalı: oyuncu kendi QR kodu ile girer, yalnızca kendi turnuva paketini görür.
// Depolama (R2, VERI):
//   o/tok/<sha256(kod)>          -> boş gövde; customMetadata {mp, ad}   (kod hiç saklanmaz, yalnızca özeti)
//   o/p/<mp>/<tid>.json          -> o oyuncunun paketi (yalnızca oynadığı bordların elleri)
//   o/t/<tid>/genel.json         -> sıralama + genel durum (turnuva katılımcılarına açık)
//   o/t/<tid>/tum.json           -> tüm bordların elleri (yalnızca turnuva bitince, katılımcılara)
const J = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" };
const json = (o, s = 200, h = {}) => new Response(JSON.stringify(o), { status: s, headers: { ...J, ...h } });

const CEREZ = "oyk";
const YIL = 31536000;
const TID = /^[a-z0-9][a-z0-9-]{2,59}$/;
const MPNO = /^[0-9A-Za-z]{3,12}$/;

export function kodNorm(k) {
  return String(k || "").toUpperCase().replace(/O/g, "0").replace(/[IL]/g, "1").replace(/[^0-9A-Z]/g, "");
}
async function sha256(s) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
}
const kodGecerli = k => /^[0-9A-Z]{12}$/.test(k);

function cerezOku(req) {
  const h = req.headers.get("cookie") || "";
  const m = h.match(new RegExp("(?:^|;\\s*)" + CEREZ + "=([^;]+)"));
  return m ? decodeURIComponent(m[1]) : "";
}
function cerezYaz(kod, sil = false) {
  return `${CEREZ}=${sil ? "" : kod}; Max-Age=${sil ? 0 : YIL}; Path=/; HttpOnly; Secure; SameSite=Lax`;
}

// kısa süreli bellek önbelleği (iptal en geç 60 sn'de geçerli olur)
const BELLEK = new Map();
async function kodCoz(env, kod) {
  kod = kodNorm(kod);
  if (!kodGecerli(kod)) return null;
  const h = await sha256(kod);
  const e = BELLEK.get(h);
  const ttl = Number(env.KOD_ONBELLEK_MS ?? 60000);
  if (e && Date.now() - e.t < ttl) return e.k;
  const o = await env.VERI.head("o/tok/" + h);
  if (!o) { BELLEK.delete(h); return null; }
  const k = { mp: o.customMetadata?.mp || "", ad: decodeURIComponent(o.customMetadata?.ad || ""), kod };
  if (BELLEK.size > 800) BELLEK.clear();
  BELLEK.set(h, { k, t: Date.now() });
  return k;
}
const kimlik = (req, env) => kodCoz(env, cerezOku(req));

export async function oyuncuIstek(req, env, u, p, y) {
  let m;

  // ---- QR bağlantısı: /g/<kod>  -> çerez yazar, uygulamaya yönlendirir
  if ((m = p.match(/^\/g\/([A-Za-z0-9-]{8,30})$/)) && req.method === "GET") {
    const k = await kodCoz(env, m[1]);
    if (!k) return new Response(HATALI, { status: 404, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    return new Response(null, { status: 302, headers: { location: "/oyuncu", "set-cookie": cerezYaz(k.kod), "cache-control": "no-store" } });
  }

  if (p.startsWith("/api/oyuncu/")) {
    if (p === "/api/oyuncu/giris" && req.method === "POST") {
      let g; try { g = await req.json(); } catch { g = {}; }
      const k = await kodCoz(env, g.kod);
      if (!k) return json({ hata: "Kod geçersiz. Kartınızdaki kodu kontrol edin." }, 401);
      return json({ ok: true, ad: k.ad }, 200, { "set-cookie": cerezYaz(k.kod) });
    }
    if (p === "/api/oyuncu/cikis" && req.method === "POST") return json({ ok: true }, 200, { "set-cookie": cerezYaz("", true) });

    const k = await kimlik(req, env);
    if (!k) return json({ hata: "Giriş yapılmamış." }, 401);

    if (p === "/api/oyuncu/ben" && req.method === "GET") {
      const l = await env.VERI.list({ prefix: `o/p/${k.mp}/`, include: ["customMetadata"], limit: 300 });
      const t = l.objects.map(o => {
        const c = o.customMetadata || {};
        return { tid: o.key.split("/").pop().replace(/\.json$/, ""), ad: decodeURIComponent(c.ad || ""), tarih: c.tarih || "", kulup: c.k || "", bitti: c.b === "1" };
      }).sort((a, b) => (b.tarih + b.tid).localeCompare(a.tarih + a.tid));
      return json({ mp: k.mp, ad: k.ad, turnuvalar: t });
    }

    if ((m = p.match(/^\/api\/oyuncu\/t\/([a-z0-9-]+)(\/tum)?$/)) && req.method === "GET") {
      const tid = m[1];
      if (!TID.test(tid)) return json({ hata: "Geçersiz turnuva." }, 400);
      const hp = await env.VERI.head(`o/p/${k.mp}/${tid}.json`);
      if (!hp) return json({ hata: "Bu turnuvada kaydınız bulunamadı." }, 403);   // başkasının turnuvası: erişim yok
      const hg = await env.VERI.head(`o/t/${tid}/genel.json`);
      const bitti = hg?.customMetadata?.b === "1";

      if (m[2]) {                                   // tüm bordlar: yalnızca turnuva bitince
        if (!bitti) return json({ hata: "Tüm bordlar turnuva bitince açılır." }, 403);
        const o = await env.VERI.get(`o/t/${tid}/tum.json`);
        if (!o) return json({ hata: "Henüz hazır değil." }, 404);
        return new Response(o.body, { headers: { ...J, "cache-control": "private, max-age=120" } });
      }

      const sp = u.searchParams.get("p") || "", sg = u.searchParams.get("g") || "";
      let gov = "", vp = hp.customMetadata?.s || "", vg = hg?.customMetadata?.s || "";
      if (vp !== sp) {
        const o = await env.VERI.get(`o/p/${k.mp}/${tid}.json`);
        if (o) { vp = o.customMetadata?.s || vp; gov += `,"paket":` + await o.text(); }
      }
      if (hg && vg !== sg) {
        const o = await env.VERI.get(`o/t/${tid}/genel.json`);
        if (o) { vg = o.customMetadata?.s || vg; gov += `,"genel":` + await o.text(); }
      }
      return new Response(`{"p":${JSON.stringify(vp)},"g":${JSON.stringify(vg)},"bitti":${bitti}${gov}}`, { headers: J });
    }
    return json({ hata: "Bulunamadı." }, 404);
  }

  // ---- Yönetim (program yükler): /api/<kulup>/oyuncu/(kod|yukle)  — kulüp şifresi gerekir
  if ((m = p.match(/^\/api\/([a-z0-9]+)\/oyuncu\/(kod|yukle|sil|liste)$/)) && (req.method === "POST" || req.method === "PUT")) {
    const kulup = m[1];
    if (!y.KULUPLER.some(x => x.slug === kulup)) return json({ hata: "Böyle bir kulüp yok." }, 404);
    if (!y.yetkili(req, env, kulup)) return json({ hata: "Şifre yanlış." }, 401);
    const ham = await req.text();
    if (ham.length > 8_000_000) return json({ hata: "İstek çok büyük." }, 413);
    let g; try { g = JSON.parse(ham); } catch { return json({ hata: "Geçersiz JSON." }, 400); }

    if (m[2] === "kod") {
      let eklenen = 0, iptal = 0;
      for (const x of g.kodlar || []) {
        if (!/^[0-9a-f]{64}$/.test(x.hash || "") || !MPNO.test(String(x.mp || ""))) continue;
        await env.VERI.put("o/tok/" + x.hash, "", { customMetadata: { mp: String(x.mp), ad: encodeURIComponent(String(x.ad || "").slice(0, 80)) } });
        eklenen++;
      }
      for (const h of g.iptal || []) {
        if (/^[0-9a-f]{64}$/.test(h)) { await env.VERI.delete("o/tok/" + h); BELLEK.delete(h); iptal++; }
      }
      return json({ ok: true, eklenen, iptal });
    }

    if (m[2] === "liste") {         // bu kulübün sunucudaki turnuvaları
      const l = await env.VERI.list({ prefix: "o/t/", include: ["customMetadata"], limit: 1000 });
      const sonuc = [];
      for (const o of l.objects) {
        const mm = o.key.match(/^o\/t\/([^/]+)\/genel\.json$/);
        if (!mm || !mm[1].startsWith(kulup + "-")) continue;
        let ad = "", tarih = "";
        try { const d = await env.VERI.get(o.key); const j = JSON.parse(await d.text()); ad = String(j.ad || ""); tarih = String(j.tarih_gosterim || j.tarih || ""); } catch {}
        sonuc.push({ tid: mm[1], ad, tarih, bitti: (o.customMetadata || {}).b === "1" });
      }
      return json({ ok: true, turnuvalar: sonuc });
    }
    const tid = String(g.tid || "");
    if (!TID.test(tid) || !tid.startsWith(kulup + "-")) return json({ hata: "Turnuva kimliği bu kulübe ait değil." }, 400);
    if (m[2] === "sil") {          // turnuvayı tamamen kaldır: oyuncu paketleri + genel + tüm bordlar
      let silinen = 0, cursor;
      do {
        const l = await env.VERI.list({ prefix: "o/p/", cursor, limit: 1000 });
        const anahtarlar = l.objects.map(o => o.key).filter(k => k.endsWith(`/${tid}.json`));
        if (anahtarlar.length) { await env.VERI.delete(anahtarlar); silinen += anahtarlar.length; }
        cursor = l.truncated ? l.cursor : undefined;
      } while (cursor);
      await env.VERI.delete([`o/t/${tid}/genel.json`, `o/t/${tid}/tum.json`]);
      return json({ ok: true, silinen });
    }
    const b = g.bitti ? "1" : "0";
    let yazilan = 0;
    if (g.genel) {
      await env.VERI.put(`o/t/${tid}/genel.json`, JSON.stringify(g.genel.veri), { customMetadata: { s: String(g.genel.s), b, k: kulup } });
      yazilan++;
    }
    for (const [mp, x] of Object.entries(g.paketler || {})) {
      if (!MPNO.test(mp)) continue;
      const oz = x.ozet || {};
      await env.VERI.put(`o/p/${mp}/${tid}.json`, JSON.stringify(x.veri), {
        customMetadata: { s: String(x.s), k: kulup, b, ad: encodeURIComponent(String(oz.ad || "").slice(0, 80)), tarih: String(oz.tarih || "").slice(0, 10) },
      });
      yazilan++;
    }
    if (g.tum) { await env.VERI.put(`o/t/${tid}/tum.json`, JSON.stringify(g.tum.veri), { customMetadata: { s: String(g.tum.s), k: kulup } }); yazilan++; }
    if (g.sil_tum) await env.VERI.delete(`o/t/${tid}/tum.json`);
    if (g.bitti_guncelle) {         // yalnızca bitti işaretini değiştir (eski paketlerin işaretini de güncelle)
      for (const mp of g.bitti_guncelle) {
        if (!MPNO.test(String(mp))) continue;
        const o = await env.VERI.get(`o/p/${mp}/${tid}.json`);
        if (o) await env.VERI.put(`o/p/${mp}/${tid}.json`, o.body, { customMetadata: { ...(o.customMetadata || {}), b } });
      }
    }
    return json({ ok: true, yazilan });
  }
  return null;
}

const HATALI = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Kod geçersiz</title>
<body style="font-family:system-ui;background:#17324F;color:#fff;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;padding:24px;text-align:center">
<div><h2>Bu kod geçerli değil</h2><p>Kartınız yenilenmiş ya da iptal edilmiş olabilir. Lütfen direktöre başvurun.</p></div></body>`;
