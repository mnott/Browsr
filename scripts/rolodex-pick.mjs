import { fileURLToPath } from "node:url";
const norm = (s) => String(s).normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ").trim();

/** Real profile photo URL: LinkedIn CDN profile-displayphoto (or framed variant); no ghost/placeholder, no data: URL, no background banner. */
const ok = (i) => i && i.src && !/^data:/i.test(i.src) && !/ghost|static\.licdn\.com|static-exp/i.test(i.src)
  && /media\.licdn\.com/.test(i.src) && /profile-(displayphoto|framedphoto)/.test(i.src) && !/displaybackgroundimage/.test(i.src);

/** Profile photo: named alt match first; else the largest roughly square profile-displayphoto >= 100px, whatever its alt (LinkedIn often serves alt "" or another text). */
export function pickPhoto(images, name) {
  const n = norm(name);
  const named = images.filter((i) => ok(i) && i.alt && n && (norm(i.alt).includes(n) || n.includes(norm(i.alt))));
  named.sort((a, b) => (b.w || 0) - (a.w || 0));
  if (named[0]) return named[0];
  const sq = images.filter((i) => ok(i) && i.w >= 100 && i.h > 0 && i.w / i.h >= 0.8 && i.w / i.h <= 1.25);
  sq.sort((a, b) => (b.w || 0) - (a.w || 0));
  return sq[0];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const assert = (c, m) => { if (!c) { console.error("FAIL " + m); process.exit(1); } };
  const base = "https://media.licdn.com/dms/image/v2/D4D03AQabc/profile-displayphoto-shrink_400_400/B4DZ/0/1700000000000?e=1&v=beta&t=x";
  const ghost = "https://static.licdn.com/aero-v1/sc/h/9c8pery4andzj6ohjkjp54ma2";
  // 1st-degree: alt empty / different text, photo is the largest profile-displayphoto
  const first = [
    { src: base, alt: "", w: 160, h: 160 },
    { src: base.replace("abc", "other"), alt: "Someone Else", w: 48, h: 48 },
    { src: "https://media.licdn.com/dms/image/v2/Q/profile-displaybackgroundimage-shrink_200_800/x", alt: "", w: 800, h: 200 },
  ];
  assert(pickPhoto(first, "Marta Krawczyk")?.w === 160, "1st-degree empty alt");
  assert(pickPhoto([{ src: base, alt: "Anna Muster, Dr.", w: 200, h: 200 }], "Anna Muster")?.w === 200, "named alt");
  assert(pickPhoto([{ src: base.replace("displayphoto-shrink", "framedphoto-shrink"), alt: "", w: 200, h: 200 }], "X Y") !== undefined, "framed photo");
  // placeholders
  assert(!pickPhoto([{ src: ghost, alt: "Marta Krawczyk", w: 160, h: 160 }], "Marta Krawczyk"), "ghost rejected");
  assert(!pickPhoto([{ src: "data:image/gif;base64,R0lGOD", alt: "Marta Krawczyk", w: 160, h: 160 }], "Marta Krawczyk"), "data url rejected");
  assert(!pickPhoto([{ src: base, alt: "", w: 48, h: 48 }], "X Y"), "tiny rejected");
  assert(!pickPhoto([], "X"), "empty");
  console.log("self-check ok");
}
