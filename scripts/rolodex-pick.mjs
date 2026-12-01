const norm = (s) => String(s).normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();

/** Profile photo: named alt match first; else largest square profile-displayphoto >= 120px (LinkedIn often serves alt ""). */
export function pickPhoto(images, name) {
  const n = norm(name);
  const ok = (i) => i.src && !/^data:/.test(i.src) && !/ghost/i.test(i.src) && /media\.licdn\.com/.test(i.src) && /profile-displayphoto/.test(i.src) && !/displaybackgroundimage/.test(i.src);
  const named = images.filter((i) => ok(i) && i.alt && n && (norm(i.alt).includes(n) || n.includes(norm(i.alt))));
  named.sort((a, b) => (b.w || 0) - (a.w || 0));
  if (named[0]) return named[0];
  const sq = images.filter((i) => ok(i) && i.w >= 120 && i.h > 0 && i.w / i.h >= 0.8 && i.w / i.h <= 1.25);
  sq.sort((a, b) => (b.w || 0) - (a.w || 0));
  return sq[0];
}
