import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

// Filtrage anti-spam du formulaire de contact, sans captcha ni cookie.
// Trois niveaux : jeton signé (le formulaire a bien été affiché, ni trop vite ni trop tard),
// limitation par adresse IP, puis analyse du contenu.

// Secret de signature : CONTACT_SECRET s'il existe, sinon dérivé du mot de passe SMTP
// (stable entre redémarrages), sinon aléatoire (valable jusqu'au prochain redémarrage).
const secret =
  process.env.CONTACT_SECRET ??
  (process.env.SMTP_PASS
    ? createHash("sha256").update(`contact-form:${process.env.SMTP_PASS}`).digest("hex")
    : randomBytes(32).toString("hex"));

const minFillMs = 4_000; // un humain met plus de 4 s à remplir le formulaire
const maxAgeMs = 24 * 60 * 60 * 1000; // page ouverte depuis moins de 24 h

function sign(value: string) {
  return createHmac("sha256", secret).update(value).digest("base64url");
}

// Jeton glissé dans le formulaire au moment où la page est servie.
export function issueFormToken(now = Date.now()) {
  const issuedAt = String(now);
  return `${issuedAt}.${sign(issuedAt)}`;
}

export function checkFormToken(token: unknown, now = Date.now()): "ok" | "invalid" | "too-fast" | "expired" {
  if (typeof token !== "string") return "invalid";
  const [issuedAt, signature] = token.split(".");
  if (!issuedAt || !signature) return "invalid";
  const expected = Buffer.from(sign(issuedAt));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return "invalid";
  const elapsed = now - Number(issuedAt);
  if (elapsed < minFillMs) return "too-fast";
  if (elapsed > maxAgeMs) return "expired";
  return "ok";
}

// Limitation en mémoire : le site tourne dans un seul conteneur, pas besoin de plus.
const windows = [
  { ms: 10 * 60 * 1000, max: 3 },
  { ms: 24 * 60 * 60 * 1000, max: 8 },
];
const hits = new Map<string, number[]>();

export function isRateLimited(ip: string, now = Date.now()) {
  const longest = windows[windows.length - 1].ms;
  const recent = (hits.get(ip) ?? []).filter((time) => now - time < longest);
  const limited = windows.some(({ ms, max }) => recent.filter((time) => now - time < ms).length >= max);
  if (!limited) recent.push(now);
  hits.set(ip, recent);
  // Ménage pour que la table ne grossisse pas indéfiniment.
  if (hits.size > 5_000) {
    for (const [key, times] of hits) {
      if (times.every((time) => now - time >= longest)) hits.delete(key);
    }
  }
  return limited;
}

// Le même message renvoyé plusieurs fois (formulaire soumis en boucle) n'est transmis qu'une fois.
const seenMessages = new Map<string, number>();
export function isDuplicate(text: string, now = Date.now()) {
  const key = createHash("sha256").update(text.toLowerCase().replace(/\s+/g, " ")).digest("hex");
  for (const [hash, time] of seenMessages) {
    if (now - time > 24 * 60 * 60 * 1000) seenMessages.delete(hash);
  }
  const duplicate = seenMessages.has(key);
  seenMessages.set(key, now);
  return duplicate;
}

// Sollicitations commerciales typiques (référencement, agences, crypto…), en français et en anglais.
const spamPatterns = [
  /\bseo\b/i,
  /backlinks?/i,
  /guest ?post/i,
  /link ?building/i,
  /(first|1st) page (of|on) google/i,
  /rank(ing)? (your|higher|on google)/i,
  /premi[eè]re page (de|sur) google/i,
  /r[ée]f[ée]rencement/i,
  /(more|increase|boost) (traffic|sales|leads)/i,
  /lead generation|g[ée]n[ée]ration de leads/i,
  /web ?design (services|agency)/i,
  /(app|website|software) development (services|company|agency)/i,
  /outsourc/i,
  /offshore/i,
  /white ?label/i,
  /crypto|bitcoin|forex|casino|viagra|cialis|loan offer/i,
  /\bunsubscribe\b|se d[ée]sinscrire|d[ée]sabonner/i,
  /whatsapp/i,
  /telegram/i,
  /(dear|hello) (sir|madam|website owner)/i,
  /cher propri[ée]taire/i,
];

export type Verdict = { spam: boolean; reasons: string[] };

// Note les signaux de spam. Un seul signal faible fait juste marquer le mail « [spam ?] »,
// deux signaux ou plus le font écarter.
export function scoreMessage(input: { name: string; email: string; company: string; message: string }): Verdict {
  const reasons: string[] = [];
  const all = `${input.name}\n${input.company}\n${input.message}`;

  const links = input.message.match(/(https?:\/\/|www\.)\S+|\b[a-z0-9-]+\.(com|net|org|io|xyz|ru|cn|info|biz|top|site|online)\b/gi) ?? [];
  if (links.length > 2) reasons.push(`${links.length} liens`);
  if (/https?:\/\/|www\./i.test(`${input.name}${input.company}`)) reasons.push("lien dans le nom");
  if (/[Ѐ-ӿ一-鿿぀-ヿ가-힯؀-ۿ]/.test(all)) reasons.push("alphabet non latin");
  if (input.message.replace(/\s/g, "").length < 15) reasons.push("message très court");
  if (/<a\s|\[url=|\[link=/i.test(input.message)) reasons.push("balises de lien");

  const matched = spamPatterns.filter((pattern) => pattern.test(all));
  if (matched.length) reasons.push(`mots-clés : ${matched.map((p) => all.match(p)?.[0]).join(", ")}`);

  const weight = reasons.length + (matched.length >= 2 ? 1 : 0);
  return { spam: weight >= 2, reasons };
}
