// skor.brickulubu.com  —  sonuç alıcı + takvim Worker'ı
// Yük: yalnızca dosya saklama/okuma. Sayfaları tarayıcı kendisi çizer (CPU'ya yük yok → ücretsiz plan yeter).

import { KULUPLER } from "./kulupler.js";
import { oyuncuIstek } from "./oyuncu.js";

const UZANTI = /\.(html|dlm|txt|xml|css|js|png|jpg|jpeg|gif|svg|pdf)$/i;
const TUR = {
  html: "text/html; charset=utf-8", css: "text/css; charset=utf-8", js: "text/javascript; charset=utf-8",
  txt: "text/plain; charset=windows-1254", xml: "application/xml", dlm: "application/octet-stream",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", svg: "image/svg+xml", pdf: "application/pdf",
};

const JSON_H = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
const json = (o, s = 200, h = {}) => new Response(JSON.stringify(o), { status: s, headers: { ...JSON_H, ...h } });

function esit(a, b) {
  a = String(a || ""); b = String(b || "");
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}
// Şifre: o kulübün kendi şifresi (SIFRE_<KULUP>, örn. SIFRE_KUP) ya da genel yönetici şifresi (YUKLE_SIFRESI)
function yetkili(req, env, kulup) {
  const g = req.headers.get("x-sifre");
  const ozel = env["SIFRE_" + kulup.toUpperCase()];
  return (!!ozel && esit(g, ozel)) || (!!env.YUKLE_SIFRESI && esit(g, env.YUKLE_SIFRESI));
}

function slug(s) {
  const m = { "ç": "c", "ğ": "g", "ı": "i", "ö": "o", "ş": "s", "ü": "u", "İ": "i" };
  return String(s || "").replace(/[çğıöşüİ]/gi, c => m[c] || m[c.toLowerCase()] || c).toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "turnuva";
}

async function indeksOku(env, kulup) {
  const o = await env.VERI.get(`k/${kulup}/index.json`);
  if (!o) return [];
  try { return await o.json(); } catch { return []; }
}

// Sonuç TXT'sinden takvimde görünecek küçük özet (windows-1254 → latin1 okuması yeterli, sadece sayıyoruz)
function ozet(bytes) {
  let t;
  try { t = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { t = new TextDecoder("windows-1254").decode(bytes); }
  const satirlar = t.split(/\r?\n/);
  const baslik = (satirlar[0] || "").replace(/"/g, "").split("\t");
  if (!baslik.includes("PairId")) return null;
  const ix = a => baslik.indexOf(a);
  let cift = 0, birinci = "", yuzde = "";
  const bordlar = new Set();
  for (let i = 1; i < satirlar.length; i++) {
    const p = satirlar[i].split("\t");
    if (p.length < 6) continue;
    const ham = satirlar[i].replace(/"/g, "");
    if (/N-S|E-W/.test(ham) && !ham.includes("PrimaryGrouping")) {
      cift++;
      if (!birinci) {
        birinci = (p[ix("Names")] || "").replace(/"/g, "").trim();
        yuzde = (p[ix("TotalPercentage")] || "").replace(/"/g, "").trim();
      }
    } else if (/^\d+$/.test(p[0])) bordlar.add(p[0]);
  }
  return { cift, bord: bordlar.size, birinci, yuzde };
}

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    const p = u.pathname;

    // ---- Oyuncu portalı (QR ile giriş, kişiye özel paket) ----
    const oy = await oyuncuIstek(req, env, u, p, { yetkili, KULUPLER });
    if (oy) return oy;

    if (p === "/api/kulupler" && req.method === "GET") {
      return json(KULUPLER, 200, { "cache-control": "public, max-age=300" });
    }

    // ---- Yönetim / yükleme API'si (şifre gerekir) ----
    let m = p.match(/^\/api\/([a-z0-9]+)\/(giris|dosya|durum)$/);
    if (m) {
      const kulup = m[1], islem = m[2];
      if (!KULUPLER.some(k => k.slug === kulup)) return json({ hata: "Böyle bir kulüp yok." }, 404);
      if (!yetkili(req, env, kulup)) return json({ hata: "Şifre yanlış." }, 401);
      if (islem === "giris") return json({ ok: true });

      if (islem === "durum") {            // takvim kayıtlarının tutulduğu küçük JSON
        const anahtar = `durum/${kulup}.json`;
        if (req.method === "GET") {
          const o = await env.VERI.get(anahtar);
          return new Response(o ? o.body : "{}", { headers: JSON_H });
        }
        if (req.method === "PUT") {
          const t = await req.text();
          try { JSON.parse(t); } catch { return json({ hata: "Geçersiz JSON." }, 400); }
          if (t.length > 2_000_000) return json({ hata: "Çok büyük." }, 400);
          await env.VERI.put(anahtar, t);
          return json({ ok: true });
        }
      }

      if (islem === "dosya") {            // site dosyası yükle / sil
        const yol = u.searchParams.get("yol") || "";
        if (!/^[A-Za-z0-9_\-./]+$/.test(yol) || yol.includes("..") || yol.startsWith("/") || yol.length > 200)
          return json({ hata: "Geçersiz dosya yolu." }, 400);
        const anahtar = `site/${kulup}/${yol}`;
        if (req.method === "PUT") {
          if (!UZANTI.test(yol)) return json({ hata: "Bu dosya türü kabul edilmiyor." }, 400);
          const b = await req.arrayBuffer();
          if (b.byteLength > 4_000_000) return json({ hata: "Dosya çok büyük." }, 400);
          await env.VERI.put(anahtar, b);
          return json({ ok: true, adres: `/${kulup}/${yol}` });
        }
        if (req.method === "DELETE") {
          if (yol.endsWith("/")) {           // klasör sil (turnuva klasörü)
            if (!yol.startsWith("turnuva/") || yol.length < 12) return json({ hata: "Yalnızca turnuva klasörü silinebilir." }, 400);
            let silinen = 0, imlec;
            do {
              const l = await env.VERI.list({ prefix: anahtar, cursor: imlec, limit: 500 });
              if (l.objects.length) { await env.VERI.delete(l.objects.map(o => o.key)); silinen += l.objects.length; }
              imlec = l.truncated ? l.cursor : undefined;
            } while (imlec);
            return json({ ok: true, silinen });
          }
          await env.VERI.delete(anahtar);
          return json({ ok: true });
        }
      }
      return json({ hata: "Yöntem desteklenmiyor." }, 405);
    }

    // ---- Herkese açık site: /<kulup>/... R2'deki dosyalardan okunur ----
    m = p.match(/^\/([a-z0-9]+)(\/.*)?$/);
    if (m && KULUPLER.some(k => k.slug === m[1]) && (req.method === "GET" || req.method === "HEAD")) {
      if (m[2] === undefined) return Response.redirect(`${u.origin}/${m[1]}/${u.search}`, 301);
      let yol = m[2].slice(1);
      if (yol === "") yol = "takvim.html";
      if (yol.includes("..")) return new Response("yok", { status: 404 });
      let o = await env.VERI.get(`site/${m[1]}/${yol}`);
      if (!o && yol === "index.html") return Response.redirect(`${u.origin}/${m[1]}/takvim.html`, 302);
      if (!o) return new Response("Sayfa bulunamadı.", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
      const uz = (yol.match(/\.([a-z0-9]+)$/i) || [])[1];
      return new Response(req.method === "HEAD" ? null : o.body, {
        headers: { "content-type": TUR[(uz || "").toLowerCase()] || "application/octet-stream", "cache-control": "public, max-age=30" },
      });
    }

    if (p.startsWith("/api/")) return json({ hata: "Bulunamadı." }, 404);
    return env.ASSETS.fetch(req);   // ana sayfa (kulüp listesi)
  },
};
