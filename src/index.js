// skor.brickulubu.com  —  sonuç alıcı + takvim Worker'ı
// Yük: yalnızca dosya saklama/okuma. Sayfaları tarayıcı kendisi çizer (CPU'ya yük yok → ücretsiz plan yeter).

const JSON_H = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
const json = (o, s = 200, h = {}) => new Response(JSON.stringify(o), { status: s, headers: { ...JSON_H, ...h } });

function esit(a, b) {
  a = String(a || ""); b = String(b || "");
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}
const yetkili = (req, env) => !!env.YUKLE_SIFRESI && esit(req.headers.get("x-sifre"), env.YUKLE_SIFRESI);

function slug(s) {
  const m = { "ç": "c", "ğ": "g", "ı": "i", "ö": "o", "ş": "s", "ü": "u", "İ": "i" };
  return String(s || "").replace(/[çğıöşüİ]/gi, c => m[c] || m[c.toLowerCase()] || c).toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "turnuva";
}

async function indeksOku(env) {
  const o = await env.VERI.get("index.json");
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

    if (p === "/api/takvim" && req.method === "GET") {
      const o = await env.VERI.get("index.json");
      return new Response(o ? o.body : "[]", { headers: { ...JSON_H, "cache-control": "public, max-age=20" } });
    }

    if (p.startsWith("/veri/") && req.method === "GET") {
      const m = p.match(/^\/veri\/([a-z0-9-]+)\/(sonuc\.txt|el\.dlm)$/);
      if (!m) return new Response("yok", { status: 404 });
      const o = await env.VERI.get(`t/${m[1]}/${m[2]}`);
      if (!o) return new Response("yok", { status: 404 });
      return new Response(o.body, { headers: { "content-type": "application/octet-stream", "cache-control": "public, max-age=60" } });
    }

    if (p === "/api/giris" && req.method === "POST") {
      return yetkili(req, env) ? json({ ok: true }) : json({ hata: "Şifre yanlış." }, 401);
    }

    if (p === "/api/yukle" && req.method === "POST") {
      if (!yetkili(req, env)) return json({ hata: "Şifre yanlış." }, 401);
      let f;
      try { f = await req.formData(); } catch { return json({ hata: "Form okunamadı." }, 400); }
      const ad = String(f.get("ad") || "").trim().slice(0, 60);
      const tarih = String(f.get("tarih") || "").trim();
      const sonuc = f.get("sonuc");
      const el = f.get("el");
      if (!ad) return json({ hata: "Turnuva adı boş." }, 400);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(tarih)) return json({ hata: "Tarih YYYY-AA-GG olmalı." }, 400);
      if (!sonuc || typeof sonuc === "string") return json({ hata: "Sonuç TXT dosyası yok." }, 400);
      const sb = new Uint8Array(await sonuc.arrayBuffer());
      if (sb.length > 3_000_000) return json({ hata: "Sonuç dosyası çok büyük." }, 400);
      const oz = ozet(sb);
      if (!oz) return json({ hata: "Bu dosya Magic Contest sonuç biçiminde değil (PairId başlığı yok)." }, 400);
      const id = `${tarih}-${slug(ad)}`;
      await env.VERI.put(`t/${id}/sonuc.txt`, sb);
      let elVar = false;
      if (el && typeof el !== "string" && el.size > 0) {
        if (el.size > 500_000) return json({ hata: "DLM dosyası çok büyük." }, 400);
        await env.VERI.put(`t/${id}/el.dlm`, new Uint8Array(await el.arrayBuffer()));
        elVar = true;
      } else {
        const eski = await env.VERI.head(`t/${id}/el.dlm`);
        elVar = !!eski;
      }
      const liste = (await indeksOku(env)).filter(x => x.id !== id);
      liste.push({ id, ad, tarih, el: elVar, ...oz, yukleme: new Date().toISOString() });
      liste.sort((a, b) => (a.tarih < b.tarih ? 1 : a.tarih > b.tarih ? -1 : a.ad.localeCompare(b.ad)));
      await env.VERI.put("index.json", JSON.stringify(liste));
      return json({ ok: true, id, cift: oz.cift, bord: oz.bord, el: elVar, adres: `/#/t/${id}` });
    }

    if (p === "/api/sil" && req.method === "POST") {
      if (!yetkili(req, env)) return json({ hata: "Şifre yanlış." }, 401);
      let id = "";
      try { id = String((await req.json()).id || ""); } catch {}
      if (!/^[a-z0-9-]+$/.test(id)) return json({ hata: "Geçersiz kayıt." }, 400);
      await env.VERI.delete([`t/${id}/sonuc.txt`, `t/${id}/el.dlm`]);
      const liste = (await indeksOku(env)).filter(x => x.id !== id);
      await env.VERI.put("index.json", JSON.stringify(liste));
      return json({ ok: true });
    }

    if (p.startsWith("/api/")) return json({ hata: "Bulunamadı." }, 404);
    return env.ASSETS.fetch(req);
  },
};
