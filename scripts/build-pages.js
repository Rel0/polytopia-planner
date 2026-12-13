#!/usr/bin/env node
// Builds the static landing pages (SEO) from the app's own data (js/data.js, js/icons.js):
//   damage-calculator/  tech-tree/  market-planner/  units/   (+ sitemap.xml)
// Usage: node scripts/build-pages.js   (release.sh runs it before copying to dist/)
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const SITE = 'https://polytopiaplanner.com';
const TODAY = new Date().toISOString().slice(0, 10);
// v49: real dates instead of "today" on every deploy – the last commit that changed what a page shows
// (search engines stop trusting a lastmod that changes every day)
function changed(files) {
  try {
    const d = require('child_process').execFileSync('git', ['log', '-1', '--format=%cs', '--'].concat(files), { cwd: ROOT, encoding: 'utf8' }).trim();
    return /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : TODAY;
  } catch (e) { return TODAY; }
}

// ---- load the app data (browser scripts) in a sandbox
const sandbox = { window: {} };
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
for (const f of ['js/data.js', 'js/icons.js', 'js/engine.js', 'js/art.js']) vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), sandbox, { filename: f });
const PP = sandbox.window.PP;
const U = PP.UNITS;

const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const icon = (k, px = 22) => '<span class="ic">' + PP.icons.svg(k, px, { stroke: 'rgba(0,0,0,.35)' }) + '</span>';
const techName = k => { const u = U[k]; if (!u.tech) return '–'; const std = PP.TECH[u.tech] ? PP.TECH[u.tech].name : u.tech; return u.techName ? u.techName + ' (' + std + ')' : std; };
const skills = k => Object.keys(PP.SKILL_NAMES).filter(s => U[k][s] && s !== 'carry').map(s => PP.SKILL_NAMES[s]).concat(U[k].noVet || U[k].carry ? ['Static'] : []);
const costTxt = k => { const u = U[k]; if (u.cost != null) return u.cost + ' ★'; if (u.up != null) return u.up ? '+' + u.up + ' ★ upgrade' : 'free (port)'; if (u.super) return 'super unit'; return u.note || 'spawned'; };

const PAGES = [
  { slug: 'damage-calculator', nav: 'Damage Calculator', tool: 'units' },
  { slug: 'tech-tree', nav: 'Tech Tree & Costs', tool: 'cost' },
  { slug: 'market-planner', nav: 'Market Calculator', tool: 'market' },
  { slug: 'units', nav: 'All Units', tool: 'units' },
  { slug: 'score-guide', nav: 'Score Guide', tool: 'cost' },
  { slug: 'tribes', nav: 'Tribes', tool: 'cost' },
];
// when the unit / combat data was last changed (shown on the pages and in the footer)
const CHECKED = changed(['js/data.js']);
const CHECKED_HUMAN = new Date(CHECKED + 'T12:00:00Z').toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });

function layout(p, o) {
  const url = SITE + '/' + (p.path || p.slug) + '/';
  const ld = [{
    '@context': 'https://schema.org', '@type': 'WebApplication', name: o.appName, url: url, applicationCategory: 'GameApplication',
    operatingSystem: 'Any (web browser)', isAccessibleForFree: true, offers: { '@type': 'Offer', price: '0', priceCurrency: 'EUR' },
    description: o.desc, image: SITE + '/og-image.png', inLanguage: 'en'
  }, {
    '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Polytopia Planner', item: SITE + '/' }].concat((o.crumbs || [[o.crumb, url]]).map((c, i) => ({ '@type': 'ListItem', position: i + 2, name: c[0], item: c[1] })))
  }];
  if (o.faq && o.faq.length) ld.push({
    '@context': 'https://schema.org', '@type': 'FAQPage',
    mainEntity: o.faq.map(f => ({ '@type': 'Question', name: f[0], acceptedAnswer: { '@type': 'Answer', text: f[1].replace(/<[^>]+>/g, '') } }))
  });
  const nav = PAGES.map(x => `<a href="/${x.slug}/"${x.slug === p.slug ? ' class="on" aria-current="page"' : ''}>${esc(x.nav)}</a>`).join('');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#1c2340">
<title>${esc(o.title)}</title>
<meta name="description" content="${esc(o.desc)}">
<link rel="canonical" href="${url}">
<meta name="robots" content="index, follow">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Polytopia Planner">
<meta property="og:title" content="${esc(o.title)}">
<meta property="og:description" content="${esc(o.desc)}">
<meta property="og:url" content="${url}">
<meta property="og:image" content="${SITE}/og-image.png">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(o.title)}">
<meta name="twitter:description" content="${esc(o.desc)}">
<meta name="twitter:image" content="${SITE}/og-image.png">
<link rel="icon" type="image/png" href="/icons/icon-192.png">
<link rel="apple-touch-icon" href="/icons/icon-180.png">
<link rel="stylesheet" href="/css/pages.css?v=4">
<link rel="preload" href="/fonts/jost-latin.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/css/sun.css?v=2">${o.css ? `\n<link rel="stylesheet" href="${o.css}">` : ''}
<script type="application/ld+json">${JSON.stringify(ld.length === 1 ? ld[0] : ld)}</script>
</head>
<body class="sun${o.bodyClass ? ' ' + o.bodyClass : ''}">
<div class="top"><div class="in">
  <a class="brand" href="/"><img src="/icons/icon-192.png" alt="" width="28" height="28"><span>Polytopia Planner</span></a>
  <nav class="nav" aria-label="Pages">${nav}<a class="app" href="/?tool=${p.tool}">Open app</a></nav>
</div></div>
<main>
${o.crumbs ? `<nav class="crumbs" aria-label="Breadcrumb"><a href="/">Polytopia Planner</a>${o.crumbs.map((c, i) => i < o.crumbs.length - 1 ? ` › <a href="${c[1].replace(SITE, '')}">${esc(c[0])}</a>` : ` › <span>${esc(c[0])}</span>`).join('')}</nav>` : ''}
${o.body}
${o.faq && o.faq.length ? `<section id="faq"><h2>FAQ</h2>${o.faq.map(f => `<details><summary>${esc(f[0])}</summary><p>${f[1]}</p></details>`).join('')}</section>` : ''}
<section><h2>More Polytopia tools</h2>${p.slug !== 'damage-calculator' ? '<p>Planning a fight? The <a href="/damage-calculator/">Polytopia damage calculator</a> shows damage, retaliation and the best attack order for any number of units.</p>' : ''}<ul class="chips">${PAGES.filter(x => x.slug !== p.slug).map(x => `<li><a href="/${x.slug}/">${esc(x.nav)}</a></li>`).join('')}<li><a href="/">Polytopia Planner app</a></li></ul></section>
</main>
<footer><div class="in">
  <nav aria-label="Footer">${PAGES.map(x => `<a href="/${x.slug}/">${esc(x.nav)}</a>`).join('')}<a href="/">App</a><a href="/privacy.html">Privacy</a><a href="https://github.com/Rel0/polytopia-planner">GitHub</a></nav>
  Free, unofficial fan tool – not affiliated with or endorsed by Midjiwan AB. “The Battle of Polytopia” is a trademark of Midjiwan AB.
  Unit data from the community wiki, last checked ${CHECKED}.
</div></footer>
${o.scripts || ''}
</body>
</html>
`;
}

function hero(h1, lead, tool, ctaText, extra) {
  const t = h1.replace(/^Polytopia /, '<span>Polytopia</span>');
  return `<div class="sky"><h1>${t}</h1><p>${lead}</p>
<div class="ctas"><a class="cta" href="/?tool=${tool}">${ctaText} →</a>${(extra || '').replace(/class="cta sec"/g, 'class="cta sec"')}</div>
<p class="note">Free · no sign-up · works on phone, tablet and desktop · your screenshots stay on your device</p>${horizon()}</div>`;
}

// low-poly horizon for the damage calculator's sky: grey / white mountains and green hills (drawn here, no game art)
function horizon() {
  let seed = 3; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647, r1 = v => Math.round(v * 10) / 10;
  let s = '';
  for (let i = -1; i < 9; i++) {
    const x = i * 75 + rnd() * 30, w = 90 + rnd() * 60, h = 45 + rnd() * 40, b = 110;
    s += `<path d="M${r1(x)} ${b}L${r1(x + w / 2)} ${r1(b - h)}L${r1(x + w / 2)} ${b}Z" fill="#c9ced6"/><path d="M${r1(x + w / 2)} ${r1(b - h)}L${r1(x + w)} ${b}L${r1(x + w / 2)} ${b}Z" fill="#aab1bb"/>`;
    s += `<path d="M${r1(x + w / 2)} ${r1(b - h)}L${r1(x + w / 2 - w * .12)} ${r1(b - h * .72)}L${r1(x + w / 2)} ${r1(b - h * .78)}L${r1(x + w / 2 + w * .12)} ${r1(b - h * .72)}Z" fill="#f4f6f8"/>`;
  }
  const g = ['#7bd54a', '#68c43f', '#8fe05a', '#5fb53a'];
  for (let i = -1; i < 8; i++) { const x = i * 90 + rnd() * 40, w = 140 + rnd() * 60, h = 18 + rnd() * 20; s += `<path d="M${r1(x)} 110L${r1(x + w * .45)} ${r1(110 - h)}L${r1(x + w)} 110Z" fill="${g[i & 3]}"/>`; }
  return `<svg viewBox="0 0 600 110" preserveAspectRatio="none" aria-hidden="true">${s}</svg>`;
}

// ======================================================================== battle calculator
function battlePage(p) {
  const KIND = [['Open field', '×1'], ['Forest', '×1.5 with Archery'], ['Mountain', '×1.5 with Climbing'], ['Water / ocean', '×1.5 with Aquatism'], ['City', '×1.5 with Fortify'], ['City Wall', '×4 with Fortify']];
  const skillRows = [
    ['Splash', 'Bomber, Fire Dragon', 'Half damage to every enemy next to the target.'],
    ['Splash + Poison', 'Exida', 'Hits and poisons the target, poisons its neighbours.'],
    ['Explode', 'Boomchi, Doomux, Segment, Insect Egg', 'Dies – half damage and poison to all neighbours.'],
    ['Poison', 'Phychi, Exida, Moth, Living Island; Kiton poisons its attackers', 'Halves the defense bonus, stops healing.'],
    ['Freeze', 'Ice Archer', 'No damage – the target is frozen.'],
    ['Convert', 'Mind Bender, Siren, Shaman', 'The target joins your side.'],
    ['Double attack', 'Phychi', 'Two attacks per turn.'],
    ['Stiff', 'Catapult, Mind Bender, Bomber, Jelly, Puffer …', 'Never strikes back.'],
    ['Surprise', 'Dagger, Pirate, Shark, Phychi, Larva', 'No strike back on its attacks.'],
    ['Tentacles', 'Jelly', 'Hits melee units moving next to it.'],
    ['Stomp', 'Juggernaut, Living Island', 'Hits neighbours when it moves.'],
    ['Persist', 'Knight, Tridention', 'Attacks again after a kill.'],
  ];
  const faq = [
    ['How is damage calculated in Polytopia?', 'attackForce = attack × HP / max HP; defenseForce = defense × HP / max HP × defense bonus. Damage = round(attackForce / (attackForce + defenseForce) × attack × 4.5). If the defender survives and the attacker is within its range, it strikes back with round(defenseForce / total × defense × 4.5).'],
    ['How does splash damage work in Polytopia?', 'Units with Splash (Bomber, Fire Dragon) also hit every enemy next to the target. Each of them takes half the damage a normal hit would deal to it, without rounding – an odd damage leaves the unit at x.5 HP. The Exida’s splash only poisons the neighbours.'],
    ['How much damage does an explosion do?', 'Exploding units (Boomchi, Doomux, Segment, Insect Egg) deal half of their normal damage to every adjacent enemy and poison them. The exploding unit dies.'],
    ['What does poison do in Polytopia?', 'Poison halves the defense bonus of the unit (×1 becomes 0.5, ×1.5 becomes 0.7, a city wall ×4 becomes 2), so it takes more damage. It also prevents healing until the unit recovers.'],
    ['Does a unit in a forest always get a defense bonus?', 'No. The ×1.5 bonus on Forest needs Archery, on Mountain Climbing and on Water / ocean Aquatism – for the tribe of the defending unit. Without that tech the unit fights with ×1. In the calculator above, tap the defender and tick or untick “Has Archery” (or Climbing / Aquatism) to compare both results.'],
    ['Which units get the city defense bonus?', 'Only units with the Fortify skill (e.g. Warrior, Archer, Defender, Rider, Knight). A Giant, Swordsman or Catapult gets no bonus in a city, but still gets terrain bonuses.'],
    ['Does the calculator work for all tribes?', 'Yes – all 55 current units, including ships and the special tribes Aquarion, ∑∫ỹriȱŋ, Polaris and Cymanti. Pick the tribe in the menu above the unit list.'],
    ['Does a veteran deal more damage in Polytopia?', 'Not directly – a veteran has +5 max HP. Damage depends on HP / max HP, so a full-HP veteran hits as hard as a normal unit, but it keeps more HP after a fight and so stays stronger in the next one.'],
    ['How strong is a city wall?', 'A city wall multiplies the defense of a unit with Fortify in that city by 4 (instead of 1.5 without the wall). A poisoned unit only gets ×2.'],
    ['When does a unit strike back?', 'Only if it survives the attack and the attacker is within its range. Units with Stiff (e.g. Catapult, Mind Bender) never strike back, and attackers with Surprise (Dagger, Pirate …) never get retaliation.'],
    ['How does the calculator find the best attack order?', 'Every attacker attacks once. The calculator tries how to split your units over the enemies and in which order they attack – splash first if it weakens the neighbours, the next unit on another enemy if a target is already dead. “Sort by” sets what counts most: most kills, most damage, no own losses or fewest attacks. “Custom” uses only the attacks you choose, in your order.'],
  ];
  // v49 damage chart: the standard units against each other at full HP, worked out by the calculator's own engine
  // (PP.engine.attack) – collapsed, so the page stays short
  const CH = ['warrior', 'archer', 'defender', 'rider', 'swordsman', 'catapult', 'knight', 'giant'].filter(k => U[k]);
  const E = PP.engine;
  const chart = bonus => {
    const cell = (a, d) => {
      const at = { type: a, hp: E.maxHp({ type: a }), side: 'me' }, df = { type: d, hp: E.maxHp({ type: d }), side: 'enemy', bonus };
      const r = E.attack(at, df, null);
      const kill = r.defHp <= 0, dm = Math.round(r.dmg * 10) / 10;
      return `<td class="n${kill ? ' kill' : ''}">${dm}${kill ? ' ☠' : r.ret ? `<small> / ${r.ret}</small>` : ''}</td>`;
    };
    return `<div class="tw"><table class="chart"><thead><tr><th title="attacker ↓ · defender →">↓ hits →</th>${CH.map(d => `<th class="n">${esc(U[d].name)}</th>`).join('')}</tr></thead><tbody>
${CH.map(a => `<tr><th>${esc(U[a].name)}</th>${CH.map(d => cell(a, d)).join('')}</tr>`).join('\n')}
</tbody></table></div>`;
  };
  const chartSec = `<section id="damage-chart"><h2>Polytopia damage chart</h2>
<p>Damage at full HP: <b>damage</b> / <small>damage back</small> · ☠ = the defender dies.</p>
<details class="fold"><summary>Open field</summary>${chart(1)}</details>
<details class="fold"><summary>Defense bonus ×1.5</summary><p class="muted" style="margin:0 14px 8px">Forest with Archery, mountain with Climbing, city with Fortify.</p>${chart(1.5)}</details>
<p class="muted">Each unit attacks from its own range (an Archer or Catapult gets nothing back from melee units). Other HP, veterans, walls or several attackers: use the calculator above.</p></section>`;
  const body = `<div class="sky"><h1><span>Polytopia</span>Damage Calculator</h1>
<p>Battle calculator for any number of attackers and defenders – splash, terrain, tech and the best attack order.</p>
<p class="fresh">Rules checked ${CHECKED_HUMAN} · all ${Object.keys(PP.UNITS).length} units</p>${horizon()}</div>
<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs><symbol id="i-check" viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></symbol></defs></svg>
<section id="calculator" aria-label="Damage calculator"><div id="calc" class="calc"><noscript>Please turn on JavaScript to use the calculator.</noscript></div></section>
` + `
<section><h2>On your own screenshot</h2><ol class="steps">
<li><b>Add a screenshot</b><span>Tiles and units are detected.</span></li>
<li><b>Place units</b><span>Tribe, HP, veteran, poison.</span></li>
<li><b>Battle</b><span>Tap attackers, then the target.</span></li>
</ol></section>
<section><h2>What this battle calculator does</h2><ul class="feat">
<li><b>Many against many</b><span>Several attackers and defenders at once.</span></li>
<li><b>Best attack order</b><span>Most kills, most damage or no losses.</span></li>
<li><b>Splash, poison, freeze</b><span>Counted for every next attack.</span></li>
<li><b>Defense bonus</b><span>Only with the right tech.</span></li>
<li><b>From your screenshot</b><span>Units detected, you only check.</span></li>
</ul></section>
${chartSec}
<section id="skills"><h2>What splash, poison, freeze and other skills do</h2>
<ul class="skl">${skillRows.map(r => `<li><b>${esc(r[0])}</b><span>${esc(r[2])}</span><small>${esc(r[1])}</small></li>`).join('')}</ul></section>
<section id="formula"><h2>Polytopia damage formula</h2>
<ol class="steps">
<li><b>Attack force</b><span>ATK × HP ÷ max HP</span></li>
<li><b>Defense force</b><span>DEF × HP ÷ max HP × bonus</span></li>
<li><b>Damage</b><span>ATK × 4.5 × ① ÷ (① + ②), rounded</span></li>
<li><b>Strike back</b><span>DEF × 4.5 × ② ÷ (① + ②), if it survives and is in range</span></li>
</ol>
<h3>Defense bonus</h3>
<ul class="feat">${KIND.map(k => `<li><b>${esc(k[0])}</b><span>${k[1]}</span></li>`).join('')}</ul>
<h3>Example: Swordsman attacks a Defender in a forest</h3>
<ul class="feat"><li><b>Defender has Archery</b><span>5 damage, 8 back</span></li><li><b>No Archery</b><span>7 damage, 7 back</span></li></ul>
<p class="muted">Veteran: +5 max HP. Ships use the HP of the unit they carry.</p></section>`;
  return layout(p, {
    title: 'Polytopia Damage Calculator – Battle & Attack Calculator, Best Attack Order',
    desc: 'Free Polytopia damage, battle and attack calculator for all units: any number of attackers and defenders, the best attack order, retaliation, splash, poison, terrain and the tech for the defense bonus – also from your screenshot.',
    appName: 'Polytopia Damage Calculator', crumb: 'Damage Calculator', body, faq, bodyClass: 'narrow', css: '/css/dmg.css?v=91',
    scripts: '<script src="/js/data.js?v=1"></script>\n<script src="/js/engine.js?v=1"></script>\n<script src="/js/dmgpage.js?v=1"></script>'
  });
}

// ======================================================================== tech tree + costs
// v51 interactive tech tree: what every tech unlocks (official wiki "Technology", checked 1 Dec 2026), the tribes that
// start with it, what special tribes get instead. Units / buildings and their numbers come from js/data.js.
const TECH_ABIL = {
  climbing: ['Move onto mountains', 'Defence bonus on mountains', 'See metal'], fishing: ['Move into shallow water', 'See starfish'],
  hunting: [], organization: ['See crop'], riding: [], archery: ['Defence bonus in forests'], ramming: [], farming: [], forestry: [],
  freespirit: ['Disband units (half their cost back)'], meditation: ['Pacifist task'], mining: [], roads: ['Network task'],
  sailing: ['Move into the ocean'], strategy: ['Peace treaties'], aquatism: ['Defence bonus on water and ocean'], chivalry: ['Destroy buildings'],
  construction: [], diplomacy: ['Embassies', 'Capital vision'], mathematics: [], navigation: ['Harvest starfish'], smithery: [], spiritualism: [],
  trade: ['Wealth task'], philosophy: ['Literacy: all techs ~33 % cheaper', 'Genius task'],
};
const TECH_ART = { climbing: 'ore', fishing: 'raft', hunting: 'polytaur', organization: 'fruit', riding: 'rider', mining: 'mine', meditation: 'mountain',
  sailing: 'scout', ramming: 'rammer', archery: 'archer', forestry: 'lumber', farming: 'farm', strategy: 'defender', roads: 'road', freespirit: 'temple',
  smithery: 'swordsman', philosophy: 'mindbender', navigation: 'bomber', aquatism: 'water', spiritualism: 'forest', mathematics: 'catapult',
  construction: 'windmill', diplomacy: 'cloak', trade: 'market', chivalry: 'knight' };
// all 16 tribes: starting tech, unit and stars (official wiki "Tribes")
const TRIBES16 = [
  ['xinxi', 'Xin-xi', 'climbing', 'Warrior', 7], ['imperius', 'Imperius', 'organization', 'Warrior', 5], ['bardur', 'Bardur', 'hunting', 'Warrior', 5],
  ['oumaji', 'Oumaji', 'riding', 'Rider', 6], ['kickoo', 'Kickoo', 'fishing', 'Warrior', 5], ['hoodrick', 'Hoodrick', 'archery', 'Archer', 7],
  ['luxidoor', 'Luxidoor', null, 'Warrior', 2], ['vengir', 'Vengir', 'smithery', 'Swordsman', 5], ['zebasi', 'Zebasi', 'farming', 'Warrior', 5],
  ['aimo', 'Ai-Mo', 'philosophy', 'Mind Bender', 5], ['quetzali', 'Quetzali', 'strategy', 'Defender', 7], ['yadakk', 'Yădakk', 'roads', 'Warrior', 7],
  ['aquarion', 'Aquarion', null, 'Mermaid', 5, 1], ['elyrion', '∑∫ỹriȱŋ', 'hunting', 'Warrior', 5, 1], ['polaris', 'Polaris', 'fishing', 'Mooni', 5, 1],
  ['cymanti', 'Cymanti', 'farming', 'Shaman', 5, 1]].map(([id, name, start, unit, stars, special]) => ({ id, name, start, unit, stars, special: !!special }));
// special tribes: [tribe, own name of the tech (or null), what they get instead]
const TECH_SPECIAL = {
  fishing: [['polaris', 'Frostwork', 'Outpost and the Mooni']], hunting: [['elyrion', 'Forest Magic', 'the Polytaur (Enchant Animal)']],
  organization: [['cymanti', null, 'does not show crop']], riding: [['aquarion', null, 'the Amphibian and movement in water']],
  archery: [['polaris', null, 'the Ice Archer and forest defence']], ramming: [['polaris', 'Ice Fishing', 'Fishing']],
  forestry: [['elyrion', null, 'the Sanctuary and the Lumber Hut']], freespirit: [['aquarion', 'Free Diving', 'Temple, ocean movement and Disband']],
  roads: [['cymanti', null, 'the Mycelium and the Network task']], sailing: [['polaris', 'Sledding', 'the Battle Sled']],
  strategy: [['cymanti', null, 'the Kiton and peace treaties']], aquatism: [['polaris', 'Polarism', 'the Ice Temple and Glide']],
  chivalry: [['aquarion', 'Spearing', 'the Tridention and Destroy']], construction: [['cymanti', 'Recycling', 'Decompose']],
  mathematics: [['cymanti', null, 'the Exida and the Sawmill']], navigation: [['polaris', 'Polar Warfare', 'the Ice Fortress and starfish harvesting']],
  trade: [['polaris', null, 'the Ice Bank and the Wealth task']], philosophy: [['cymanti', null, 'the Shaman, Literacy and the Genius task']],
};
// one line per tech for the hover card, in the spirit of the game's tech card (own words)
const TECH_DESC = {
  climbing: 'Your units can climb mountains and defend better there. Reveals metal.', fishing: 'Catch fish and build ports. Units can move into shallow water.',
  hunting: 'Hunt the wild animals in the forests to grow your cities.', organization: 'Harvest fruit and see where crops grow.',
  riding: 'Train Riders – fast units to explore and to raid.', mining: 'Build Mines on mountains with metal.',
  meditation: 'Build Mountain Temples. Unlocks the Pacifist task.', sailing: 'Scouts sail the ocean and find new land.',
  ramming: 'Upgrade your boats to Rammers for battles at sea.', archery: 'Train Archers and defend better in forests.',
  forestry: 'Build Lumber Huts, or clear forests for stars.', farming: 'Build Farms on crops to grow your cities.',
  strategy: 'Train Defenders and make peace with other tribes.', roads: 'Build roads and bridges to connect your empire.',
  freespirit: 'Build Temples and disband units you no longer need.', smithery: 'Train Swordsmen and build Forges next to your mines.',
  philosophy: 'Literacy makes every tech a third cheaper. Train Mind Benders.', navigation: 'Upgrade to Bombers and harvest starfish.',
  aquatism: 'Build Water Temples – your units defend better on water.', spiritualism: 'Grow forests and build Forest Temples.',
  mathematics: 'Build Catapults, and Sawmills next to your lumber huts.', construction: 'Build Windmills next to farms and burn forests into crop fields.',
  diplomacy: 'Train Cloaks, build embassies and see the enemy capitals.', trade: 'Build Markets that earn stars every turn.',
  chivalry: 'Train Knights and destroy buildings in your land.',
};
// pictures for the units / buildings / actions in the card (own art)
const ITEM_ART = { hunt: 'forest', clear: 'field', burn: 'crop', plant: 'forest', fish: 'water', foresttemple: 'temple', mountaintemple: 'temple', watertemple: 'temple' };
function techArt() {
  const out = {}, add = k => { if (!out[k] && PP.art.has(k)) out[k] = PP.art.svg(k, 34); };
  PP.tribeUnits('standard').forEach(add); PP.ITEMS.forEach(it => add(ITEM_ART[it.id] || it.id)); Object.values(ITEM_ART).forEach(add);
  return out;
}
function techData() {
  const std = PP.tribeUnits('standard');
  return PP.TECHS.map(t => ({
    id: t.id, name: t.name, tier: t.tier, parent: t.parent,
    desc: TECH_DESC[t.id] || '', units: std.filter(k => U[k].tech === t.id).map(k => ({ art: k, name: U[k].name, cost: U[k].cost, hp: U[k].hp, atk: U[k].atk, def: U[k].def, mov: U[k].mov, rng: U[k].rng, sk: skills(k) })),
    items: PP.ITEMS.filter(it => it.tech === t.id).map(it => ({ art: ITEM_ART[it.id] || it.id, name: it.name, cost: it.cost, pop: it.pop || 0, note: it.note || '' })),
    abil: TECH_ABIL[t.id] || [], start: TRIBES16.filter(x => x.start === t.id).map(x => x.id),
    special: (TECH_SPECIAL[t.id] || []).map(([tribe, name, text]) => ({ tribe, name, text })),
  }));
}
// the tree, drawn here (own art) in the game's own arrangement: the capital in the middle, each tier 1 tech sends two
// straight rays outwards (tier 2, then tier 3). Positions measured on the in-game tech tree (official wiki, 1 Dec 2026),
// in px of a 1400 px screenshot with the capital at (700, 690)
const TECH_POS = { riding: [777, 523], roads: [722, 345], trade: [668, 165], freespirit: [930, 415], chivalry: [1083, 308],
  organization: [903, 703], farming: [1057, 597], construction: [1210, 490], strategy: [1053, 817], diplomacy: [1203, 930],
  climbing: [771, 880], meditation: [710, 1057], philosophy: [649, 1235], mining: [920, 993], smithery: [1070, 1105],
  fishing: [563, 808], ramming: [376, 805], aquatism: [189, 802], sailing: [503, 985], navigation: [441, 1163],
  hunting: [567, 587], archery: [380, 585], spiritualism: [192, 582], forestry: [512, 408], mathematics: [457, 230] };
function techSvg() {
  const NR = { 1: 33, 2: 29, 3: 29 }, K = 0.56;
  const xy = id => [Math.round((TECH_POS[id][0] - 700) * K * 10) / 10, Math.round((TECH_POS[id][1] - 690) * K * 10) / 10];
  let lines = '', nodes = '';
  for (const t of PP.TECHS) {
    const [x, y] = xy(t.id), [px, py] = t.parent ? xy(t.parent) : [0, 0];
    lines += `<path class="ln" data-to="${t.id}" d="M${px} ${py}L${x} ${y}"/>`;
    const r = NR[t.tier], art = PP.art.svg(TECH_ART[t.id], r * 1.5).replace('<svg ', `<svg x="${-r * .75}" y="${-r * .75}" `);
    const ly = r + 15, cost = t.tier + 4;
    nodes += `<g class="nd t${t.tier}" data-id="${t.id}" transform="translate(${x} ${y})" tabindex="0" role="button" aria-label="${esc(t.name)}, tier ${t.tier}">
<circle class="halo" r="${r + 7}"/><circle class="disc" r="${r}"/>${art}<g class="ck" transform="translate(${r * .72} ${-r * .72})"><circle r="9"/><path d="M-4 0l3 3 5-6"/></g>
<g class="pr" transform="translate(${-r * .78} ${-r * .72})"><rect x="-15" y="-9" width="30" height="18" rx="9"/><text y="4">${cost}★</text></g>
<text class="nm" y="${ly}">${esc(t.name)}</text></g>`;
  }
  const cap = PP.art.svg('city', 70).replace('<svg ', '<svg x="-35" y="-42" ');
  return `<svg class="ttsvg" viewBox="-350 -350 700 712" role="img" aria-label="Polytopia tech tree: five branches from the capital, tier 1 to tier 3">
${lines}
<g class="cap"><circle r="46"/>${cap}<text y="32">Capital</text></g>${nodes}</svg>`;
}
// v52 buildings and actions in the order the user chose: forest row (clear, hunt, grow, lumber hut, sawmill), field row
// (fruit, burn, farm, windmill, road), mountain + water row (mine, forge, market, fish, port), then every temple (Forest Temple first)
const COST_ORDER = ['clear', 'hunt', 'plant', 'lumber', 'sawmill', 'fruit', 'burn', 'farm', 'windmill', 'road', 'mine', 'forge', 'market', 'fish', 'port', 'foresttemple', 'temple', 'mountaintemple', 'watertemple'];
function costTiles() {
  const star = c => c < 0 ? '+' + (-c) + ' ★' : c + ' ★', tn = it => (PP.TECH[it.tech] || {}).name || '';
  const tile = it => `<li>${PP.art.svg(ITEM_ART[it.id] || it.id, 40)}<span>${esc(it.name)}</span><b>${star(it.cost)}${it.pop ? ` <small>+${it.pop} pop</small>` : ''}</b><small>${esc(tn(it))}</small></li>`;
  return COST_ORDER.map(k => PP.ITEM[k]).filter(Boolean).concat(PP.ITEMS.filter(it => !COST_ORDER.includes(it.id))).map(tile).join('');
}
function techPage(p) {
  const N = [1, 2, 3, 4, 5, 6, 8, 10];
  const tc = (tier, n, phil) => { const b = tier * n + 4; return phil ? Math.ceil(b * 2 / 3) : b; };
  const items = PP.ITEMS;
  const data = techData();
  // text version of the tree (for search engines and screen readers – the same data as the hover cards)
  const list = PP.TECHS.filter(t => !t.parent).map(r => {
    const li = t => { const d = data.find(x => x.id === t.id), u = d.units.map(x => x.name).concat(d.items.map(x => x.name), d.abil);
      return `<li><b>${esc(t.name)}</b> <small>tier ${t.tier}</small>${u.length ? ' – ' + esc(u.join(', ')) : ''}`; };
    const kids = PP.TECHS.filter(t => t.parent === r.id);
    return `${li(r)}<ul>${kids.map(c => `${li(c)}<ul>${PP.TECHS.filter(g => g.parent === c.id).map(g => li(g) + '</li>').join('')}</ul></li>`).join('')}</ul></li>`;
  }).join('');
  const tribeOpts = `<option value="">Any tribe</option><optgroup label="Tribes">${TRIBES16.filter(t => !t.special).map(t => `<option value="${t.id}">${esc(t.name)}</option>`).join('')}</optgroup><optgroup label="Special tribes">${TRIBES16.filter(t => t.special).map(t => `<option value="${t.id}">${esc(t.name)}</option>`).join('')}</optgroup>`;
  const faq = [
    ['What does the Polytopia tech tree look like?', 'There are five tier 1 techs – Climbing, Fishing, Hunting, Organization and Riding. Each one leads to two tier 2 techs, and each tier 2 tech to one tier 3 tech: 25 technologies in total.'],
    ['How much does a technology cost in Polytopia?', 'Tech cost = tier × number of cities + 4 stars. Tier 1 techs (e.g. Riding, Fishing) are cheapest, tier 3 techs (e.g. Chivalry, Mathematics) the most expensive.'],
    ['Why do techs get more expensive?', 'Every city you own increases the price of every tech by its tier: with 5 cities a tier 3 tech costs 3 × 5 + 4 = 19 stars instead of 7.'],
    ['Does Philosophy make techs cheaper?', 'Yes – Philosophy gives Literacy: all techs cost 33 % less (rounded up). Set your number of cities in the tree above and research Philosophy to see the new prices.'],
    ['Which tribe starts with which tech?', TRIBES16.map(t => `${t.name}: ${t.start ? (TECH_SPECIAL[t.start] || []).filter(x => x[0] === t.id && x[1]).map(x => x[1])[0] || PP.TECH[t.start].name : 'none'}`).join(' · ') + '.'],
    ['Do special tribes have a different tech tree?', 'Aquarion, ∑∫ỹriȱŋ, Polaris and Cymanti replace some techs with their own (e.g. Polaris Frostwork instead of Fishing). They sit in the same place in the tree and cost the same – pick the tribe in the tree to see them.'],
  ];
  const body = hero('Polytopia Tech Tree &amp; Tech Costs', 'The full tech tree: hover a tech to see what it unlocks, set your number of cities to see every price, and pick your tribe to see its starting tech.',
    'cost', 'Open the Star &amp; Tech Planner') + `
<section id="tree" class="ttwrap"><h2>Interactive Polytopia tech tree</h2>
<p class="muted">Hover or tap a tech for its units, buildings and abilities. Click to mark it as researched – the prices and the total follow your number of cities.</p>
<div class="ttgrid"><div class="ttstage">${techSvg()}<div class="tip" id="ttTip" hidden></div></div>
<aside class="ttside">
<div class="ttctl"><label>Cities <span class="step"><button type="button" data-d="-1" aria-label="fewer cities">−</button><output id="ttN">1</output><button type="button" data-d="1" aria-label="more cities">+</button></span></label>
<label>Tribe <select id="ttTribe">${tribeOpts}</select></label>
<label class="chk"><input type="checkbox" id="ttLit"> Literacy (Philosophy) <small>−33 %</small></label></div>
<div class="ttsum" id="ttSum"></div>
<div class="ttinfo" id="ttInfo"><p class="muted">Hover a tech in the tree.</p></div>
<button type="button" class="ttreset" id="ttReset">Reset</button>
</aside></div>
<details class="ttlist"><summary>The tech tree as a list</summary><ul>${list}</ul></details>
</section>
<script>window.TT = ${JSON.stringify({ techs: data, tribes: TRIBES16, art: techArt() }).replace(/</g, '\\u003c')};</script>
<section id="costs"><h2>Tech cost formula</h2>
<pre>tech cost = tier × number of cities + 4      (with Literacy from Philosophy: −33 %, rounded up)</pre>
<div class="tw"><table><thead><tr><th>Cities</th>${N.map(n => `<th class="n">${n}</th>`).join('')}</tr></thead><tbody>
${[1, 2, 3].map(t => `<tr><td><b>Tier ${t}</b></td>${N.map(n => `<td class="n">${tc(t, n)} ★</td>`).join('')}</tr>`).join('')}
${[1, 2, 3].map(t => `<tr><td class="muted">Tier ${t} + Literacy</td>${N.map(n => `<td class="n muted">${tc(t, n, 1)} ★</td>`).join('')}</tr>`).join('')}
</tbody></table></div></section>
<section id="buildings"><h2>Building &amp; action costs</h2>
<ul class="vals c5">${costTiles()}</ul></section>`;
  return layout(p, {
    title: 'Polytopia Tech Tree – Interactive, With Tech Costs & Starting Techs',
    desc: 'Interactive Polytopia tech tree: all 25 techs with their units, buildings and abilities, the cost of every tech for your number of cities, and the starting tech of every tribe.',
    appName: 'Polytopia Tech Tree & Star Planner', crumb: 'Tech Tree & Costs', body, faq,
    css: '/css/techtree.css?v=5', scripts: '<script src="/js/techpage.js?v=4"></script>'
  });
}

// ======================================================================== score guide (v51)
// Point values: official wiki "Score" (checked 1 Dec 2026). Turn 0 score = capital (100 + 9 territory tiles × 20) +
// 25 explored tiles × 5 + starting unit (5 per ★) + starting tech (100 per tier) – this reproduces every turn 0 score
// in the wiki's table (Luxidoor: a level 3 capital, Aquarion: no tech).
const START_UNIT_COST = { Warrior: 2, Rider: 3, Archer: 3, Defender: 3, Swordsman: 5, 'Mind Bender': 5, Mermaid: 2, Mooni: 5, Shaman: 5 };
function scoreStart(t) {
  const capLv = t.id === 'luxidoor' ? 3 : 1, cap = 100 + 50 * (capLv - 1), terr = 9 * 20, expl = 25 * 5;
  const unit = 5 * START_UNIT_COST[t.unit], tech = t.start ? 100 * PP.TECH[t.start].tier : 0;
  const techName = t.start ? ((TECH_SPECIAL[t.start] || []).find(x => x[0] === t.id && x[1]) || [0, PP.TECH[t.start].name])[1] : null;
  return { id: t.id, name: t.name, capLv, stars: t.stars, tier: t.start ? PP.TECH[t.start].tier : 0, unitCost: START_UNIT_COST[t.unit], parts: [['City', cap], ['Territory', terr], ['Explored', expl], [t.unit, unit], [techName ? techName : 'No tech', tech]], total: cap + terr + expl + unit + tech };
}
function scorePage(p) {
  const starts = TRIBES16.map(scoreStart).sort((a, b) => a.total - b.total || a.name.localeCompare(b.name));
  const byTotal = {}; starts.forEach(s => (byTotal[s.total] = byTotal[s.total] || []).push(s.name));
  const unitCosts = [...new Set(Object.values(U).filter(u => u.cost != null && u.train !== false).map(u => u.cost))].sort((a, b) => a - b);
  const ex = (k, v, note) => `<li${v[0] === '−' ? ' class="neg"' : ''}><span>${k}</span><b>${v}</b>${note ? `<small>${note}</small>` : ''}</li>`;
  const faq = [
    ['How is the score calculated in Polytopia?', 'Units give 5 points per star of their cost (super units 50), every territory tile 20, every explored tile 5, a city 100 plus 50 per level above 1, a park 250, a monument 400, a temple 100 to 500, and every tech 100 points per tier. Losing units, cities or buildings takes their points away again.'],
    ['How do I see what my opponent did?', 'Write down every opponent’s score at the start of your turn. The difference to last turn tells you what they did: +100 / +200 / +300 is a tech, +50 a city level-up, +5 steps are explored tiles or population, +10 to +50 a new unit. The score decoder on this page lists the likely combinations.'],
    ['Which tribe has which starting score?', Object.keys(byTotal).sort((a, b) => a - b).map(k => `${k}: ${byTotal[k].join(', ')}`).join(' · ') + '. A tribe that spawns in a corner has 5 points less (one cloud tile).'],
    ['Why does a city level-up give 50 points?', 'Every population is 5 points and every level-up adds a bonus so that a full level is always worth 50: level 2 = 2 population (10) + 40, level 3 = 3 population (15) + 35, and so on. From level 10 on the bonus turns negative.'],
    ['Do upgraded ships or converted units change the score?', 'No – boat upgrades give no extra points, and a converted unit changes neither player’s score.'],
  ];
  const vids = [['9FVnt8U1VPo', 'How Score Counting Wins Games in Polytopia', 'PolyChampions'], ['sNsKzTM0Z9s', 'Polytopia – Guide To Score Counting', 'GullYY'], ['6rLTWZvq5Yo', 'Polytopia: Score counting, and identifying the map', 'Tolbby']];
  const body = hero('Polytopia Score Guide &amp; Score Calculator', 'See what your opponents did last turn: how every point of the Polytopia score is made, the starting score of every tribe – and a decoder for the score changes.',
    'cost', 'Open the Star Planner') + `
<section id="start"><h2>Starting score of every tribe</h2>
<p>At turn 0 every player has a capital with 9 tiles of territory (280), 25 explored tiles (125), a unit and – except Aquarion and Luxidoor – a starting tech. Pick a tribe to see its score built up – it also goes into the decoder below as “last turn”:</p>
<div class="sc-start" id="scStart">${starts.map(s => `<button type="button" data-t="${s.id}"><b>${s.total}</b><span>${esc(s.name)}</span></button>`).join('')}</div>
<div class="sc-bar" id="scBar"></div>
<p class="muted">A player who spawns in a corner has 5 points less (one tile stays under a cloud). So 510 = a 515 tribe in a corner.</p></section>
<section id="decoder"><h2>Score decoder: what did they do?</h2>
<p>Enter an opponent’s score from last turn and from now, and the turn it is now (turn 1 = the first turn after the start). The decoder lists the most likely combinations – or click the actions yourself until the numbers match.</p>
<div class="sc-tool">
<div class="sc-in"><label>Last turn <input id="scA" type="number" inputmode="numeric" step="5" value="515"></label><label>Now <input id="scB" type="number" inputmode="numeric" step="5" value="565"></label><label>Turn <input id="scT" type="number" inputmode="numeric" min="1" max="99" placeholder="?" value="1"></label><output id="scD"></output></div>
<h3>Likely explanations</h3><ol class="sc-ex" id="scEx"></ol>
<h3>Try it yourself</h3><p class="muted">Click what you think happened – the total has to match the change.</p>
<div class="sc-ev" id="scEv"></div>
<div class="sc-sum" id="scSum"></div>
</div></section>
<section id="how"><h2>How to count score, turn by turn</h2><ol class="steps">
<li><b>Write the scores down</b><span>At the start of each of your turns, note every opponent’s score (the score list in the game shows them).</span></li>
<li><b>Take the difference</b><span>Now minus last turn. It is always a multiple of 5.</span></li>
<li><b>Find the big steps first</b><span>+100 / +200 / +300 is a tech of that tier, +50 a city level-up, +250 a park, +400 a monument, +280 or more a new city with its land.</span></li>
<li><b>Then the units</b><span>+10 Warrior, +15 Archer / Rider / Defender, +25 Swordsman, +40 Knight / Catapult / Cloak.</span></li>
<li><b>The rest is exploration and population</b><span>Small +5 steps: tiles they saw for the first time, or population from fruit, fish, farms …</span></li>
<li><b>Look for drops</b><span>A smaller score means a lost unit or city – somebody is fighting.</span></li>
</ol></section>
<section id="values"><h2>How the Polytopia score is made</h2>
<p>Every number below is from the official Polytopia wiki. The score only goes up by these steps – that is why you can read it like a diary of your opponent’s turn.</p>
<ul class="vals">
${ex('Explored tile', '+5', 'every tile you see for the first time')}
${ex('Territory tile', '+20', 'a new city brings 9 tiles, Border Growth up to 16')}
${ex('Population', '+5', 'per population a city gets')}
${ex('City level-up', '+50 per level', 'population + bonus: Lv 2 → 10 + 40, Lv 3 → 15 + 35 … from Lv 10 negative')}
${ex('New city', '+280', 'the city 100 + its 9 tiles of land 9 × 20 – plus the tiles it reveals')}
${ex('Unit', '+5 per ★', unitCosts.map(c => `${c} ★ = ${5 * c}`).join(' · ') + ' · super units 50')}
${ex('Technology', '+100 per tier', 'tier 1 = 100, tier 2 = 200, tier 3 = 300')}
${ex('Park', '+250', 'city reward at level 5+')}
${ex('Monument', '+400', '')}
${ex('Temple', '+100 per level', 'up to 500 at level 5')}
${ex('Unit lost / disbanded', '−5 per ★', 'boat upgrades and converted units change nothing')}
${ex('City lost', '−100 − 50 per level', '+ the territory: −20 per tile')}
</ul></section>
<section id="video"><h2>Video: score counting explained</h2>
<div class="sc-vid"><button type="button" class="yt" data-v="${vids[0][0]}" aria-label="Play: ${esc(vids[0][1])}"><span class="pl">▶</span><b>${esc(vids[0][1])}</b><small>${esc(vids[0][2])} · YouTube – loads only when you click</small></button></div>
<p class="muted">More: ${vids.slice(1).map(v => `<a href="https://www.youtube.com/watch?v=${v[0]}" rel="noopener" target="_blank">${esc(v[1])}</a> (${esc(v[2])})`).join(' · ')}. Point values: <a href="https://wiki.polytopia.com/wiki/score" rel="noopener" target="_blank">official Polytopia wiki</a>.</p></section>
<script>window.SC = ${JSON.stringify({ starts, unitCosts }).replace(/</g, '\\u003c')};</script>`;
  return layout(p, {
    title: 'Polytopia Score Guide – Score Calculator & Starting Scores',
    desc: 'How the Polytopia score works: points for units, cities, territory, exploration and techs, the starting score of every tribe, and a decoder that shows what your opponent did last turn.',
    appName: 'Polytopia Score Calculator', crumb: 'Score Guide', body, faq,
    css: '/css/score.css?v=8', scripts: '<script src="/js/scorepage.js?v=9"></script>'
  });
}

// ======================================================================== tribes overview (v1)
// One page for all 16 tribes (people search "polytopia tribes"): starting tech, unit, stars, price, resource rates,
// a few traits and the skin – facts from the official Polytopia wiki (CC BY-SA 3.0), written in our own words.
const TRIBE_INFO = {
  xinxi: { color: '#c4473f', price: 'free', year: 2016, skin: 'Sha-po', res: ['Mountain ×1.5', 'Metal ×1.5'] },
  imperius: { color: '#3d5fbf', price: 'free', year: 2016, skin: 'Lirepacci', res: ['Fruit ×2', 'Wild animals ×0.5'] },
  bardur: { color: '#5c4834', price: 'free', year: 2016, skin: 'Baergøff', res: ['Fruit ×1.5', 'No crops', 'Forest ×0.8'] },
  oumaji: { color: '#dcb441', price: 'free', year: 2016, skin: 'Khondor', res: ['Forest ×0.2', 'Wild animals ×0.2', 'Mountain ×0.5'] },
  kickoo: { color: '#4fae6b', price: '$0.99', year: 2016, skin: 'Ragoo', res: ['Fish ×1.5', 'Water ×2', 'Mountain ×0.5'] },
  hoodrick: { color: '#a87a3d', price: '$0.99', year: 2016, skin: 'Yorthwober', res: ['Forest ×1.5', 'Mountain ×0.5'] },
  luxidoor: { color: '#9a5cc2', startNote: 'no tech · Lv 2 capital', price: '$2.99 – $3.99', year: 2016, skin: 'Aumux', res: ['Normal rates'] },
  vengir: { color: '#b9bdc7', price: '$0.99', year: 2016, skin: 'Cultist', res: ['Metal ×2', 'Fruit / fish / animals ×0.1'] },
  zebasi: { color: '#dd8a3e', price: '$0.99', year: 2016, skin: 'Anzala', res: ['Forest ×0.5', 'Mountain ×0.5', 'Fruit ×0.5'] },
  aimo: { color: '#3fbd9c', price: '$0.99', year: 2016, skin: 'To-Lï', res: ['Mountain ×1.5', 'Crop ×0.1'] },
  quetzali: { color: '#2f6b57', price: '$0.99', year: 2017, skin: 'Iqaruz', res: ['Fruit ×2', 'Crop ×0.1'] },
  yadakk: { color: '#8e3b33', price: '$0.99', year: 2018, skin: 'Ürkaz', res: ['Fruit ×1.5', 'Forest ×0.5', 'Mountain ×0.5'] },
  aquarion: { color: '#df8a83', price: 'special', year: 2017, skin: 'Forgotten', res: ['Forest ×0.5', 'Flooded tiles'], traits: ['Amphibious units that move on land and water, starting with a Mermaid', 'Builds on water; Lost Cities appear from ocean ruins'] },
  elyrion: { color: '#cf5897', price: 'special', year: 2018, skin: '₼idŋighţ', res: ['Crop ×1.5', 'Mountain ×0.5'], traits: ['Turns wild animals into Polytaurs (Forest Magic)', 'Own super unit: the Dragon; Sanctuaries instead of clearing forest'] },
  polaris: { color: '#b3a185', price: 'special', year: 2019, skin: 'Solaris', res: ['No land of its own', 'Freezes its neighbours’ land'], traits: ['Freezes land, water and enemy units into ice', 'Own units: Mooni, Ice Archer, Battle Sled, Ice Fortress, Gaami'] },
  cymanti: { color: '#a3c23e', price: 'special', year: 2021, skin: 'New Dawn', res: ['Spores instead of crops', 'More mountains', 'Algae on water'], traits: ['Poison weakens enemy units', 'Bug tribe with its own units (Shaman, Hexapod, Kiton, Doomux, Centipede …)'] },
};
// Skin figures: our own simple drawings of each tribe's starting unit in its skin look, made from the skin
// descriptions in the official wiki – not the game's artwork.
const SKIN_ART = (() => {
  const P = (d, f) => `<path d="${d}" fill="${f}"/>`, E = (x, y, rx, ry, f) => `<ellipse cx="${x}" cy="${y}" rx="${rx}" ry="${ry}" fill="${f}"/>`,
    C = (x, y, r, f) => `<circle cx="${x}" cy="${y}" r="${r}" fill="${f}"/>`, L = (d, c, w) => `<path d="${d}" fill="none" stroke="${c}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"/>`;
  const SKIN = '#f1c69b', body = (a, b) => P('M14 64L18 46Q32 38 46 46L50 64Z', a) + P('M32 41Q40 41 46 46L50 64H32Z', b),
    head = (c = SKIN) => E(32, 29, 9.5, 10.5, c), eyes = (c = '#3b2a20', r = 1.3) => C(28, 29, r, c) + C(36, 29, r, c),
    belt = (c, buckle) => P('M17 56H47V59H17Z', c) + (buckle ? P('M30 55.5h4v4h-4Z', buckle) : '');
  const W = {
    sword: L('M48 59L56 31', '#cfd6de', 3) + L('M45 53L52 55.5', '#6b4426', 2.6),
    big: L('M47 61L59 22', '#cfd6de', 4) + L('M43 54L53 57.5', '#6b4426', 3),
    spear: L('M50 64L55 16', '#8a5a2e', 2.4) + P('M53.5 18L55.5 8L57.5 18Z', '#cfd6de'),
    bow: (w, grip) => L('M13 24Q2 42 13 60', w, 2.8) + L('M13 24V60', '#efe6d2', .8) + L('M7.6 40V44', grip, 3.2),
    staff: (orb) => L('M51 63V22', '#8a5a2e', 2.6) + C(51, 19, 4.2, orb) + C(49.8, 17.8, 1.3, '#fff'),
    shield: (a, rim) => E(16, 52, 9, 11, a) + `<ellipse cx="16" cy="52" rx="9" ry="11" fill="none" stroke="${rim}" stroke-width="2"/>`,
  };
  const A = {
    xinxi: body('#24242c', '#18181e') + P('M20 34Q18 13 32 13Q46 13 44 34L48 46Q32 40 16 46Z', '#1d1d24') + E(32, 28, 7.5, 4.2, SKIN) + eyes() +
      P('M23 31H41V36Q32 40 23 36Z', '#0c0c10') + P('M24 19l3-4 1.5 6Z', '#d22') + P('M40 19l-3-4-1.5 6Z', '#d22') + W.sword,
    imperius: body('#f4f1e8', '#ddd8c8') + P('M19 47L45 61L47 57L22 44Z', '#3d5fbf') + head() + eyes() + P('M22 26Q23 16 32 16Q41 16 42 26Q37 20 32 20Q27 20 22 26Z', '#6b4426') +
      [[22, 25, -60], [23.5, 20.5, -40], [27, 17, -20], [37, 17, 20], [40.5, 20.5, 40], [42, 25, 60]].map(([x, y, r]) => `<ellipse cx="${x}" cy="${y}" rx="3.2" ry="1.7" fill="#e2b53a" transform="rotate(${r} ${x} ${y})"/>`).join('') + W.sword,
    bardur: body('#4a3220', '#3a2618') + head() + eyes() + P('M20 31L15 46L23 43Z', '#6b4a2e') + P('M44 31L49 46L41 43Z', '#6b4a2e') +
      C(21, 14, 4.2, '#6b4a2e') + C(43, 14, 4.2, '#6b4a2e') + C(21, 14, 2, '#3a2618') + C(43, 14, 2, '#3a2618') +
      P('M20 31Q17 11 32 11Q47 11 44 31Q40 22 32 22Q24 22 20 31Z', '#6b4a2e') + E(32, 20, 5, 3.6, '#8a6644') + C(32, 18.6, 1.6, '#1a1a1a') + W.sword,
    oumaji: body('#dcb441', '#c29d33') + P('M18 24Q32 11 46 24L48 46L16 46Z', '#e9d08e') + P('M23 23L21 7L30 18Z', '#9aa0a8') + P('M41 23L43 7L34 18Z', '#9aa0a8') +
      E(32, 28, 9, 10, '#9aa0a8') + P('M25.5 31Q32 46 38.5 31Z', '#8a9098') + C(32, 41, 1.7, '#222') + P('M31 19H33V31H31Z', '#dcb441') + eyes('#111', 1.5) + W.spear,
    kickoo: body('#4fae6b', '#3f945a') + belt('#6b4426') + head() + C(28, 29, 1.3, '#3b2a20') + L('M23 24L42 33', '#111', 1.2) + C(36, 29.5, 2.8, '#111') +
      P('M22 25Q32 17 42 25V27H22Z', '#d33b2c') + P('M13 23Q32 1 51 23Q32 16 13 23Z', '#15151a') + C(32, 13, 2, '#f4f1e8') + W.sword,
    hoodrick: P('M14 44L9 64H55L50 44Z', '#3f5a2a') + body('#9a6a2a', '#7d5520') + belt('#5a3a1e', '#e2b53a') + head() + eyes() + P('M23 31H41V35Q32 40 23 35Z', '#3f8a3a') +
      P('M23 23Q24 9 34 8Q38 12 41 23Z', '#8a5a22') + P('M17 24Q32 17 47 24L45 26.5Q32 21 19 26.5Z', '#6b4a1e') + W.bow('#4a2c16', '#c0392b'),
    luxidoor: body('#9a5cc2', '#8049a8') + P('M24 41Q32 45 40 41L41 44Q32 48 23 44Z', '#e2b53a') + E(32, 29, 9.5, 10.5, '#e2b53a') + P('M32 18.5A9.5 10.5 0 0 1 32 39.5Z', '#c99a26') +
      L('M26 28.5h4.5M33.5 28.5h4.5', '#3b2a20', 1.6) + P('M20 25Q19 11 32 11Q45 11 44 25Q32 19 20 25Z', '#6b3f8f') + L('M22 19Q32 14 42 19', '#5e1f80', 1.4) +
      P('M30 11L32 2L34 11Z', '#e2b53a') + P('M23.5 14.5L22 7L28.5 12.5Z', '#e2b53a') + P('M40.5 14.5L42 7L35.5 12.5Z', '#e2b53a') + C(32, 16.5, 2.6, '#2fbf5a') + W.sword,
    vengir: body('#2a2a30', '#1d1d22') + L('M32 44V62M26 48H38M25 52.5H39M26 57H38', '#e8e4d8', 1.6) + P('M13 47L17 38L20 44L23 36L26 44Z', '#e8e4d8') + P('M51 47L47 38L44 44L41 36L38 44Z', '#e8e4d8') +
      E(32, 27, 9.5, 10.5, '#ece7da') + E(28, 28, 2.6, 3.1, '#1a1a1a') + E(36, 28, 2.6, 3.1, '#1a1a1a') + P('M31 34L32 31.5L33 34Z', '#1a1a1a') + L('M27 37H37M29.5 35.5V38.5M32 35.5V38.5M34.5 35.5V38.5', '#1a1a1a', 1) + W.big,
    zebasi: body('#dd8a3e', '#c37532') + P('M17 52H47V55H17Z', '#1a1a1a') + head('#d79a6a') + eyes() + P('M22 25Q22 7 32 7Q42 7 42 25Z', '#dd8a3e') +
      P('M22 20H42V23.5H22Z', '#de7ea6') + P('M23 14.5H41V17.5H23Z', '#4fae6b') + C(32, 7.5, 2.6, '#1a1a1a') + W.sword,
    aimo: body('#3fbd9c', '#32a284') + head() + eyes() + P('M9 26L32 5L55 26Z', '#e8c873') + P('M32 5L55 26H32Z', '#cfae55') + L('M18 22H46', '#b8963f', 1.2) + W.staff('#7fe3ff'),
    quetzali: P('M15 46Q1 30 9 18Q14 34 23 40Z', '#f4f4f0') + P('M49 46Q63 30 55 18Q50 34 41 40Z', '#f4f4f0') + body('#275c4a', '#1e4a3b') + P('M26 44H38L36 56H28Z', '#d33b2c') +
      head() + eyes() + P('M20 33Q17 11 32 11Q47 11 44 33Q40 22 32 21Q24 22 20 33Z', '#2f7a5e') + C(25.5, 16.5, 1.5, '#e2b53a') + C(32, 13.5, 1.8, '#e2b53a') + C(38.5, 16.5, 1.5, '#e2b53a') + W.shield('#275c4a', '#e2b53a'),
    yadakk: body('#7d231c', '#651b15') + P('M14 53h7v7h-7Z', '#8a5a2e') + P('M43 53h7v7h-7Z', '#8a5a2e') + head() + eyes() +
      C(23.5, 21, 6.5, '#7a5a3e') + C(40.5, 21, 6.5, '#7a5a3e') + C(32, 16, 8, '#7a5a3e') + C(29, 14, 3, '#9a7650') + C(38, 18, 2.4, '#9a7650') + C(22, 19, 2.2, '#9a7650') + W.sword,
    aquarion: body('#5d7a4a', '#4a6339') + [[24, 50], [30, 55], [38, 52], [44, 58], [22, 59]].map(([x, y]) => C(x, y, 1.6, '#3b78c2')).join('') +
      P('M22 27L13 23L19 31L12 33L22 35Z', '#4f7a32') + P('M42 27L51 23L45 31L52 33L42 35Z', '#4f7a32') + head('#7fa35a') +
      P('M25 21L22 8L29.5 18Z', '#4f7a32') + P('M30 19L32 4L34 19Z', '#4f7a32') + P('M39 21L42 8L34.5 18Z', '#4f7a32') +
      C(26, 34, 1.1, '#3b78c2') + C(38, 34, 1.1, '#3b78c2') + C(24.5, 31.5, .9, '#3b78c2') + C(39.5, 31.5, .9, '#3b78c2') +
      E(28, 29, 2.3, 2.7, '#111') + E(36, 29, 2.3, 2.7, '#111') + C(27.3, 28, .8, '#fff') + C(35.3, 28, .8, '#fff'),
    elyrion: body('#2a2540', '#1f1b33') + P('M24 41Q32 45 40 41L41 43.5Q32 47.5 23 43.5Z', '#cf5897') + head('#e2d8ea') + eyes('#2a2232') +
      P('M21 31Q19 13 32 13Q45 13 43 31Q40 21 32 20Q24 21 21 31Z', '#f2f2f6') + P('M21 31L19 42L23 38Z', '#f2f2f6') + P('M43 31L45 42L41 38Z', '#f2f2f6') +
      L('M27.5 21.5L29 25M36.5 21.5L35 25', '#6b6b7a', 1.2) + C(32, 22, 1.9, '#3fa9ff') +
      P('M23 17Q9 13 11 1Q15 10 26 13Z', '#2a2232') + P('M41 17Q55 13 53 1Q49 10 38 13Z', '#2a2232') + W.sword,
    polaris: body('#3a2a26', '#2a1e1a') + E(32, 28, 10, 11, '#ff7a1a') + E(32, 29, 6.5, 7.5, '#ffc23a') +
      P('M22 22L25 14L31 18L28 24Z', '#1d1716') + P('M34 15L41 13.5L43 22L36.5 21Z', '#1d1716') + P('M21.5 31L26 37L21 37.5Z', '#1d1716') + P('M42.5 31L38 37.5L43 37Z', '#1d1716') + P('M29.5 37.5H34.5L32 40Z', '#1d1716') +
      C(28.5, 28.5, 1.6, '#fff2a8') + C(35.5, 28.5, 1.6, '#fff2a8'),
    cymanti: body('#a3c23e', '#8aa634') + head('#f4e9c8') + E(27.5, 30, 3.4, 4.1, '#111') + E(36.5, 30, 3.4, 4.1, '#111') + C(26.3, 28.4, 1.2, '#fff') + C(35.3, 28.4, 1.2, '#fff') +
      L('M28 15Q26 9 22.5 9M36 15Q38 9 41.5 9', '#333', 1.3) + E(32, 18, 7.5, 4.6, '#7fd3e8') + L('M27 18H37M28.5 15.5V20.5M32 14V22M35.5 15.5V20.5', '#4fa9c0', 1) + W.staff('#ffe08a'),
  };
  return id => `<svg viewBox="0 0 64 64" width="72" height="72" aria-hidden="true">${A[id] || ''}</svg>`;
})();
function tribesPage(p) {
  const startTech = t => t.start ? ((TECH_SPECIAL[t.start] || []).find(x => x[0] === t.id && x[1]) || [0, PP.TECH[t.start].name])[1] : null;
  const priceTxt = i => i.price === 'free' ? 'Free' : i.price === 'special' ? '$1.99 · Steam $2.99' : i.price;
  const unitLink = n => { const k = Object.keys(U).find(k => U[k].name === n); return k ? `<a href="/units/${unitSlug(k)}/">${esc(n)}</a>` : esc(n); };
  const card = t => { const i = TRIBE_INFO[t.id], st = startTech(t);
    return `<li id="${t.id}" style="--tc:${i.color}"><div class="tr-hd"><span class="tr-sw" aria-hidden="true"></span><h3>${esc(t.name)}${t.id === 'elyrion' ? ' <small>(Elyrion)</small>' : ''}</h3><span class="tr-pr${i.price === 'free' ? ' free' : ''}">${esc(priceTxt(i))}</span></div>
<dl><div><dt>Starts with</dt><dd>${st ? `<a href="/tech-tree/">${esc(st)}</a>` : esc(i.startNote || 'no tech')}</dd></div><div><dt>Unit</dt><dd>${unitLink(t.unit)}</dd></div><div><dt>Stars</dt><dd>${t.stars} ★</dd></div></dl>
<ul class="tr-res">${i.res.map(r => `<li>${esc(r)}</li>`).join('')}</ul>
${i.traits ? `<ul class="tr-tr">${i.traits.map(r => `<li>${esc(r)}</li>`).join('')}</ul>
` : ''}<p class="tr-skin">Skin: <b>${esc(i.skin)}</b> · since ${i.year}</p></li>`; };
  const reg = TRIBES16.filter(t => !t.special), spec = TRIBES16.filter(t => t.special);
  const free = reg.filter(t => TRIBE_INFO[t.id].price === 'free').map(t => t.name);
  const faq = [
    ['How many tribes are there in Polytopia?', `16: twelve regular tribes (${reg.map(t => t.name).join(', ')}) and four special tribes (${spec.map(t => t.name === '∑∫ỹriȱŋ' ? '∑∫ỹriȱŋ (Elyrion)' : t.name).join(', ')}).`],
    ['Which Polytopia tribes are free?', `On phones and tablets ${free.join(', ')} are free. On Steam (PC/Mac) all twelve regular tribes come with the game; only the four special tribes are paid extras.`],
    ['How much do Polytopia tribes cost?', 'In the mobile app most regular tribes cost $0.99, Luxidoor more ($2.99 – $3.99), and each special tribe $1.99. On Steam the special tribes are DLC for $2.99 each. There are bundles with all tribes (and with all skins) at a discount. Prices are in US dollars and vary by country and store.'],
    ['What are the special tribes?', 'Aquarion, ∑∫ỹriȱŋ (Elyrion), Polaris and Cymanti. They play by their own rules – own units, own techs or terrain – while the twelve regular tribes share the same units and differ mainly in their start and their land.'],
    ['Which tribes start without a tech?', 'Luxidoor (it gets a level 2 capital instead) and Aquarion (its starting tech is hidden). Every other tribe starts with one tech – see the tech tree.'],
    ['What is the best tribe for beginners?', 'Imperius or Bardur: simple, free, and their starting tech (fruit or hunting) grows the capital fast. Xin-xi is a strong free choice too, thanks to mountains and metal.'],
    ['What are tribe skins?', 'Every tribe has one alternative look (skin) that only changes how it looks, not how it plays. Aquarion’s Forgotten skin also changes the tribe colour.'],
  ];
  const body = hero('Polytopia Tribes – All 16 Tribes Compared', 'Every tribe of The Battle of Polytopia at a glance: starting tech, starting unit, stars, what their land is like, their skin – and what each tribe costs.',
    'cost', 'Plan your tribe’s techs') + `
<ul class="chips" style="margin-top:22px"><li><a href="#regular">Regular tribes</a></li><li><a href="#special">Special tribes</a></li><li><a href="#skins">Skins</a></li></ul>
<section id="regular"><h2>The 12 regular tribes</h2><p class="muted">They all use the same units and tech tree – the difference is the start (tech, unit, stars) and the land around them. “Fruit ×2” means twice as much fruit as normal.</p>
<ul class="tribes">${reg.map(card).join('\n')}</ul></section>
<section id="special"><h2>The 4 special tribes</h2><p class="muted">Special tribes change the rules: own units, own techs or a terrain only they have. They are paid extras on every platform.</p>
<ul class="tribes">${spec.map(card).join('\n')}</ul></section>
<section id="skins"><h2>Tribe skins</h2><p>Each tribe has one skin – a different look for its people, buildings and units. Skins are cosmetic only.</p>
<ul class="tr-skins">${TRIBES16.map(t => { const i = TRIBE_INFO[t.id]; return `<li style="--tc:${i.color}"><span class="tr-fig">${SKIN_ART(t.id)}</span><b>${esc(i.skin)}</b><span>${esc(t.name)} · ${esc(t.unit)}</span></li>`; }).join('')}</ul>
<p class="muted">Our own drawings of each tribe’s starting unit in its skin look – not the game’s artwork.</p>
<p class="muted">Tribe facts: <a href="https://wiki.polytopia.com/wiki/Tribes" rel="noopener" target="_blank">official Polytopia wiki</a> (CC BY-SA 3.0), summarised in our own words.</p></section>`;
  return layout(p, {
    title: 'Polytopia Tribes – All 16 Tribes, Starting Techs, Prices & Skins',
    desc: 'All 16 Polytopia tribes compared: starting tech, unit and stars, terrain and resources, special abilities, skins, and which tribes are free or how much they cost.',
    appName: 'Polytopia Planner', crumb: 'Tribes', body, faq, css: '/css/tribes.css?v=3'
  });
}

// ======================================================================== market planner
function marketPage(p) {
  const faq = [
    ['How do markets work in Polytopia?', 'A Market earns stars every turn: one per level of each Windmill, Forge and Sawmill next to it (the 8 surrounding tiles), up to 8 stars per turn.'],
    ['What is the market range in Polytopia?', 'The Market only counts the workshops on the 8 tiles directly around it. A Windmill, Forge or Sawmill two tiles away adds nothing.'],
    ['How do I get a level 8 market?', 'Surround the Market with high-level workshops: Windmills next to many Farms, Forges next to many Mines, Sawmills next to many Lumber Huts. The Market Planner tries every layout in your territory and shows the best one.'],
    ['What does the Market Planner need?', 'Load a screenshot, tap your cities, paint what is on each tile (field, forest, mountain, crops, metal …) and press Plan. It finds the layout with the most stars per turn and the lowest cost.'],
    ['How long does a market take to pay back?', 'An 8 ★ Market fed by a level-4 Sawmill (4 Lumber Huts) and a level-4 Windmill (4 Farms) costs 47 ★ in buildings and earns 8 ★ every turn – it has paid for itself after 6 turns. The planner shows the payback of every plan.'],
    ['Does a Lumber Hut count for two Sawmills?', 'Yes – a Farm, Mine or Lumber Hut counts for every matching workshop next to it, also for a neighbouring city’s. Sharing producers between two cities is one of the cheapest ways to a high Market.'],
    ['Which workshop is best for a Market?', 'Usually the Sawmill: Lumber Huts cost only 3 ★ and forests are everywhere. Windmills need crops (Farms 5 ★), Forges need metal on mountains (Mines 5 ★) but give the most population. The best mix depends on your land – that is what the planner works out.'],
  ];
  const body = hero('Polytopia Market Calculator &amp; Planner', 'Find the Market layout with the most stars per turn: the planner tries every position for Market, Windmill, Forge and Sawmill in your territory – including clearing, burning or growing forest.',
    'market', 'Open the Market Calculator') + `
<section><h2>How to use the Market Planner</h2><ol class="steps">
<li><b>Cities</b><span>Load a screenshot and tap your cities – their territory is marked automatically.</span></li>
<li><b>What’s here</b><span>Paint fields, forests, mountains, crops, metal and existing buildings.</span></li>
<li><b>Plan</b><span>The calculator shows the best layout, its stars per turn, the cost and the steps to build it.</span></li>
</ol></section>
<section><h2>How to get an 8 ★ market</h2>
<div class="chain">${['lumber', 'sawmill', 'market', 'windmill', 'farm'].map((k, i) => `${i ? '<i>' + (i < 3 ? '→' : '←') + '</i>' : ''}<figure>${PP.art.svg(k, 72)}<figcaption>${{ lumber: 'Lumber Hut', sawmill: 'Sawmill', market: 'Market', windmill: 'Windmill', farm: 'Farm' }[k]}</figcaption></figure>`).join('')}</div>
<ol class="steps">
<li><b>Pick the Market tile</b><span>An empty field (crops are fine) with free land on several sides – the workshops have to stand on the 8 tiles around it.</span></li>
<li><b>Put two or three workshops next to it</b><span>The Market adds up their levels: a level-4 Sawmill plus a level-4 Windmill already make 8 ★ per turn. One Sawmill, Windmill and Forge per city.</span></li>
<li><b>Feed every workshop</b><span>A workshop’s level is the number of its producers next to it: Lumber Huts on forest (3 ★), Farms on crops (5 ★), Mines on metal (5 ★).</span></li>
<li><b>Share between cities</b><span>A producer between two workshops counts for both – also across city borders. Two cities can feed each other’s Markets.</span></li>
<li><b>Build in the right order</b><span>Start with what earns soonest: finish one workshop and the Market before spreading out. The planner lists the steps income-first.</span></li>
</ol></section>
<section><h2>How do markets work in Polytopia?</h2>
<div class="grid2">
<div class="card"><b>Market</b><span>Earns ★ per turn = the levels of the Windmills, Forges and Sawmills on the 8 tiles around it – max. 8 ★ per turn.</span></div>
<div class="card"><b>Windmill · Forge · Sawmill</b><span>Level = number of adjacent Farms, Mines or Lumber Huts. One of each per city, built on empty land.</span></div>
<div class="card"><b>Farm · Mine · Lumber Hut</b><span>Farms need crops, Mines need metal on a mountain, Lumber Huts need a forest.</span></div>
<div class="card"><b>Terrain changes</b><span>Clear Forest (+1 ★), Burn Forest (field with crop) and Grow Forest can create better layouts – the planner can use them.</span></div>
</div></section>
<section><h2>What a market layout costs</h2><ul class="vals">
${[['market', 'empty field next to workshops'], ['sawmill', 'field; level = adjacent Lumber Huts'], ['windmill', 'field; level = adjacent Farms'], ['forge', 'field; level = adjacent Mines'], ['lumber', 'forest'], ['farm', 'field with crops'], ['mine', 'mountain with metal']].map(([k, n]) => { const it = PP.ITEM[k]; return `<li>${PP.art.svg(k, 40)}<span>${esc(it.name)}</span><b>${it.cost} ★</b><small>${esc(PP.TECH[it.tech] ? PP.TECH[it.tech].name : it.tech)} · ${esc(n)}</small></li>`; }).join('')}</ul>
<p class="muted">Example: Market + Sawmill + Windmill (15 ★) with 4 Lumber Huts (12 ★) and 4 Farms (20 ★) = 47 ★ for 8 ★ per turn – back in 6 turns.</p></section>
<section><h2>Common market mistakes</h2><ul class="skills">
<li><b>A workshop two tiles away</b> adds nothing – only the 8 tiles directly around the Market count.</li>
<li><b>Clearing the forest you need</b> – every forest next to a Sawmill is a possible Lumber Hut. Cutting it for +1 ★ can cost you a star every turn.</li>
<li><b>No room around the Market</b> – a Market squeezed between water and mountains can’t reach level 8.</li>
<li><b>Building workshops too early</b> – a Sawmill without huts earns nothing. Producers and workshop together, then the Market.</li>
</ul></section>
`;
  return layout(p, {
    title: 'Polytopia Market Calculator & Planner – Best Market Layout',
    desc: 'Free Polytopia market calculator: finds the Market, Windmill, Forge and Sawmill layout with the most stars per turn in your territory. Plus: how markets work.',
    appName: 'Polytopia Market Calculator', crumb: 'Market Calculator', body, faq
  });
}

// ======================================================================== units
function unitsPage(p) {
  const NAMES = { standard: 'Standard tribes', aquarion: 'Aquarion units', elyrion: '∑∫ỹriȱŋ (Elyrion) units', polaris: 'Polaris units', cymanti: 'Cymanti units' };
  const shown = new Set();
  const groups = PP.TRIBES.map(t => {
    let list = PP.tribeUnits(t.id);
    if (t.id !== 'standard') list = list.filter(k => !PP.tribeUnits('standard').includes(k));
    let sea = [];
    if (t.id === 'standard') { sea = list.filter(k => U[k].carry || /^(juggernaut|pirate|dinghy)$/.test(k)); list = list.filter(k => !sea.includes(k)); }
    list.forEach(k => shown.add(k));
    return { t, list, sea };
  });
  // v52 unit cards instead of 9-column tables: name + cost, the five numbers, skills and tech in one small line
  const st = (v, l) => `<div><dt>${l}</dt><dd>${v}</dd></div>`;
  const table = list => `<ul class="ucards">${list.map(k => { const u = U[k], sk = skills(k), t = techName(k); return `<li><div class="hd">${icon(k)}<a href="/units/${unitSlug(k)}/">${esc(u.name)}</a><span class="cost">${esc(costTxt(k))}</span></div>
<dl>${st(u.hp == null ? '=' : u.hp, 'HP')}${st(u.atk, 'Atk')}${st(u.def, 'Def')}${st(u.mov, 'Mov')}${st(u.rng, 'Rng')}</dl><p>${esc([t !== '–' ? t : '', sk.join(' · ')].filter(Boolean).join(' · ') || 'no skills')}</p></li>`; }).join('\n')}</ul>`;
  // skills explained ("what does poison do?" is a common search): the effect and every unit that has it
  const SKILL_EXTRA = { heal: 'heals the friendly units next to it', autoFreeze: 'freezes the enemies next to it' };
  const glossary = Object.keys(PP.SKILL_NAMES).filter(s => s !== 'carry' && (PP.SKILL_INFO[s] || SKILL_EXTRA[s])).map(s => {
    const has = Object.keys(U).filter(k => U[k][s]);
    return has.length ? `<li><b>${esc(PP.SKILL_NAMES[s])}</b><span>${esc(PP.SKILL_INFO[s] || SKILL_EXTRA[s])}</span></li>` : '';
  }).join('');
  const count = Object.keys(U).length;
  const faq = [
    ['How many units are there in Polytopia?', `The planner knows all ${count} current unit types: the standard land units, ships (Raft, Scout, Rammer, Bomber, Juggernaut, Pirate, Dinghy), super units and the special units of Aquarion, ∑∫ỹriȱŋ, Polaris and Cymanti.`],
    ['Which tribes have different units?', 'Only the four special tribes: Aquarion (amphibious mermaid units, Shark, Puffer, Jelly, Crab), ∑∫ỹriȱŋ (Polytaur and the Dragon), Polaris (Ice Archer, Mooni, Battle Sled, Ice Fortress, Gaami) and Cymanti (Hexapod, Phychi, Kiton, Doomux, Centipede …). All other tribes share the standard units.'],
    ['How do ships get their HP?', 'Raft, Scout, Rammer and Bomber have the HP of the unit they carry – a Swordsman on a Bomber has 15 HP (20 as a veteran).'],
    ['What does Static mean?', 'Static units can’t become veterans – ships, super units, Daggers, Pirates and other units that aren’t trained in a city.'],
  ];
  const body = hero(`All Polytopia Units – Stats &amp; Skills`, `Cost, HP, attack, defense, movement, range and skills of all ${count} units – standard tribes, ships, Aquarion, ∑∫ỹriȱŋ, Polaris and Cymanti. Try any matchup in the damage calculator.`,
    'units', 'Try them in the Damage Calculator') + `
<ul class="chips" style="margin-top:22px">${groups.map(g => `<li><a href="#${g.t.id}">${esc(NAMES[g.t.id])}</a></li>`).join('')}<li><a href="#ships">Ships</a></li><li><a href="#skills">Skills explained</a></li></ul>
${groups.map(g => `<section id="${g.t.id}"><h2>${esc(NAMES[g.t.id])}</h2>${g.t.id === 'standard' ? `<p class="muted">${esc(g.t.title)}</p>` : `<p class="muted">Plus the standard units it shares: ${PP.tribeUnits(g.t.id).filter(k => PP.tribeUnits('standard').includes(k)).map(k => U[k].name).join(', ') || 'none – all Aquarion units are their own (amphibious) versions'}.</p>`}
${table(g.list)}</section>${g.sea.length ? `<section id="ships"><h2>Ships (naval units)</h2><p class="muted">A land unit that moves into a port becomes a Raft; upgrade it to Scout, Rammer or Bomber. Giants become a Juggernaut, Daggers a Pirate, Cloaks a Dinghy.</p>${table(g.sea)}</section>` : ''}`).join('\n')}
<section id="skills"><h2>Polytopia unit skills explained</h2><p class="muted">What each skill does in battle. HP / Atk / Def · Mov = movement · Rng = range. “=” means the ship has the HP of the unit it carries.</p><ul class="skl">${glossary}</ul></section>`;
  return layout(p, {
    title: `Polytopia Units List – Stats, Costs & Skills of All ${count} Units`,
    desc: `Complete Polytopia unit list: cost, HP, attack, defense, movement, range and skills of all ${count} units incl. ships and the Aquarion, ∑∫ỹriȱŋ, Polaris and Cymanti special units.`,
    appName: 'Polytopia Units & Battle Calculator', crumb: 'All Units', body, faq
  });
}

// ======================================================================== one page per unit (v51)
// Everything on these pages is worked out from the app's own data and damage engine: stats, skills, which tribes have
// the unit, and its damage against every other unit (open field and with a ×1.5 defense bonus).
const unitSlug = k => U[k].name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const ALL = Object.keys(U);
const E2 = PP.engine;
const full = k => E2.maxHp({ type: k, carry: 'warrior' });
// one attack at full HP: attacker a hits defender d (bonus on the defender) → { dmg, ret, kill, hits }
function fight(a, d, bonus) {
  if (!(U[a].atk > 0 || U[a].convert)) return null;
  const mk = (k, side, b) => ({ type: k, hp: full(k), side, bonus: b, carry: 'warrior' });
  const r = E2.attack(mk(a, 'me', 1), mk(d, 'enemy', bonus), null);
  // fresh attackers of this type, one after the other: how many hits until the defender dies (max 9)
  let hp = full(d), hits = 0;
  while (hp > 0 && hits < 9) { const q = E2.attack(mk(a, 'me', 1), Object.assign(mk(d, 'enemy', bonus), { hp }), null); if (!(q.dmg > 0) && !q.convert) { hits = 0; break; } hp = q.convert ? 0 : q.defHp; hits++; }
  return { dmg: Math.round(r.dmg * 10) / 10, ret: r.ret || 0, kill: r.defHp <= 0 || !!r.convert, convert: !!r.convert, hits: hp <= 0 ? hits : 0 };
}
const tribesOf = k => PP.TRIBES.filter(t => t.units.includes(k)).map(t => t.id === 'standard' ? 'all standard tribes' : t.name.replace('∑∫ỹriȱŋ', '∑∫ỹriȱŋ (Elyrion)'));
const fmtN = v => String(+(+v).toFixed(1));
function unitPage(k) {
  const u = U[k], slug = unitSlug(k), name = u.name, hp = u.hp == null ? null : u.hp, sk = skills(k);
  const p = { slug: 'units', path: 'units/' + slug, tool: 'units' };
  const tribes = tribesOf(k), special = !tribes.includes('all standard tribes');
  const canVet = !(u.noVet || u.carry || u.super || u.train === false);
  const art = PP.art && PP.art.has(k) ? PP.art.svg(k, 150) : icon(k, 90);
  const attacks = u.atk > 0 || !!u.convert;
  // matchups against every unit (attacking and defending)
  const others = ALL.filter(x => x !== k && U[x].atk >= 0);
  const out = attacks ? others.map(d => ({ d, o: fight(k, d, 1), b: fight(k, d, 1.5) })) : [];
  const inc = others.map(a => ({ a, o: fight(a, k, 1), b: fight(a, k, 1.5) })).filter(x => x.o);
  const STDSET = new Set(PP.tribeUnits('standard'));
  const cell = r => !r ? '<td class="n">–</td>' : `<td class="n${r.kill ? ' kill' : ''}">${r.convert ? 'converts' : fmtN(r.dmg) + (r.kill ? ' ☠' : '')}${!r.kill && r.ret ? `<small> / ${fmtN(r.ret)}</small>` : ''}</td>`;
  const hitsTd = r => `<td class="n">${r && r.hits ? r.hits : '–'}</td>`;
  const link = x => `<a href="/units/${unitSlug(x)}/">${esc(U[x].name)}</a>`;
  const rowsOut = out.map(x => `<tr><td class="u">${icon(x.d, 18)}${link(x.d)}</td><td class="n">${full(x.d)}</td>${cell(x.o)}${cell(x.b)}${hitsTd(x.o)}</tr>`).join('');
  const rowsIn = inc.map(x => `<tr><td class="u">${icon(x.a, 18)}${link(x.a)}</td>${cell(x.o)}${cell(x.b)}</tr>`).join('');
  const std = ['warrior', 'defender', 'swordsman', 'archer', 'rider', 'knight', 'catapult', 'giant'].filter(x => x !== k && U[x]);
  const vsW = attacks ? fight(k, 'warrior', 1) : null, vsD = attacks ? fight(k, 'defender', 1) : null;
  const statLine = `${hp == null ? 'the HP of the unit it carries' : hp + ' HP'}, attack ${u.atk}, defense ${u.def}, movement ${u.mov}, range ${u.rng}`;
  const costS = costTxt(k), techS = techName(k);
  const faq = [
    [`How much does a ${name} cost in Polytopia?`, `${name}: ${costS}${u.tech ? ', unlocked with ' + techS : ''}.`],
    [`What are the ${name}'s stats?`, `${name}: ${statLine}.${canVet ? ` As a veteran it has ${(hp || 10) + 5} HP.` : ` It can't become a veteran.`}`],
  ];
  if (vsW || vsD) faq.push([`How much damage does a ${name} do?`, `At full HP in the open field a ${name} deals ${vsW ? fmtN(vsW.dmg) + ' damage to a Warrior' + (vsW.kill ? ' (kill)' : vsW.ret ? ` (${fmtN(vsW.ret)} back)` : '') : ''}${vsW && vsD ? ' and ' : ''}${vsD ? fmtN(vsD.dmg) + ' to a Defender' + (vsD.kill ? ' (kill)' : vsD.ret ? ` (${fmtN(vsD.ret)} back)` : '') : ''}. The tables on this page list its damage against all ${ALL.length} units.`]);
  const calcLink = d => `/damage-calculator/?a=${k}&d=${d}`;
  // v52 at a glance: stat tiles instead of a key/value table, matchups as unit chips grouped by hits, the full tables folded
  const chip = (x, badge, kill) => `<li><a href="/units/${unitSlug(x)}/">${icon(x, 20)}${esc(U[x].name)}${badge ? ` <em${kill ? (badge === 'converts' ? ' class="k c"' : ' class="k"') : ''}>${badge}</em>` : ''}</a></li>`;
  const chips = list => `<ul class="uchips">${list.join('')}</ul>`;
  const tile = (v, l, small) => `<li${small ? ' class="sm"' : ''}><b>${v}</b><span>${l}</span></li>`;
  const longCost = !/^\d+ ★$/.test(costS);
  const tiles = `<ul class="stats">${tile(esc(costS), 'Cost', longCost)}${tile(hp == null ? '=' : hp + (canVet ? `<small> / ${(hp || 10) + 5}</small>` : ''), hp == null ? 'HP (carried unit)' : canVet ? 'HP / veteran' : 'HP')}${tile(u.atk, 'Attack')}${tile(u.def, 'Defense')}${tile(u.mov, 'Movement')}${tile(u.rng, 'Range')}</ul>`;
  const meta = `<ul class="meta"><li>Tech <b>${esc(techS)}</b></li><li>${canVet ? 'Veteran <b>after 3 kills</b>' : '<b>No veteran</b> (static unit)'}</li></ul>`;
  const skillCards = Object.keys(PP.SKILL_NAMES).filter(s => u[s] && s !== 'carry').map(s => `<li><b>${esc(PP.SKILL_NAMES[s])}</b>${PP.SKILL_INFO[s] ? `<span>${esc(PP.SKILL_INFO[s])}</span>` : ''}</li>`).join('');
  // matchups shown as chips: the units a player meets most (standard units; a special unit also its own tribe's)
  const sameTribe = x => special && tribesOf(x).some(t => tribes.includes(t));
  const seen = x => STDSET.has(x) || sameTribe(x);
  const outG = out.filter(x => x.o && seen(x.d));
  const hitGroup = r => r.convert || (r.hits && r.hits <= 2) ? (r.hits || 1) : r.hits >= 3 && r.hits <= 4 ? 3 : r.dmg > 0 ? 5 : 0;
  const byHits = [[1, 'Kills in one hit'], [2, 'Two hits'], [3, 'Three or four hits'], [5, 'Five or more hits'], [0, 'No damage']].map(([n, label]) => [label, outG.filter(x => hitGroup(x.o) === n)]).filter(g => g[1].length);
  const oneShot = inc.filter(x => x.o.kill && seen(x.a) && U[x.a].cost != null);
  const body = `<div class="sky unit-sky"><div class="unit-art">${art}</div><h1><span>Polytopia</span>${esc(name)}</h1>
<div class="ctas">${attacks ? `<a class="cta" href="${calcLink('defender')}">Try the ${esc(name)} in the damage calculator →</a>` : `<a class="cta" href="/damage-calculator/?a=warrior&d=${k}">Attack a ${esc(name)} in the damage calculator →</a>`}</div>
<p class="note">Rules checked ${CHECKED_HUMAN} · worked out by the calculator's own engine</p>${horizon()}</div>
<section><h2>${esc(name)} stats</h2>${tiles}${meta}${skillCards ? `<ul class="skl">${skillCards}</ul>` : ''}</section>
${attacks ? `<section id="damage-dealt"><h2>${esc(name)} damage against every unit</h2>
<p class="muted">How many full-HP ${esc(name)}s it takes to kill each unit in the open field · the number is the damage of one attack (/ damage back) · ☠ = kill.</p>
${byHits.map(([label, list]) => `<div class="hits"><h3>${label}</h3>${chips(list.map(x => chip(x.d, x.o.convert ? 'converts' : x.o.kill ? fmtN(x.o.dmg) : fmtN(x.o.dmg) + (x.o.ret ? ' / ' + fmtN(x.o.ret) : ''), x.o.kill)))}</div>`).join('')}
<details class="fold"><summary>Full damage table – all ${out.length} units, open field and ×1.5 bonus</summary>
<p class="muted" style="margin:0 14px 8px"><b>damage</b> / <small>damage back</small> · ☠ = kill. “Bonus” = the defender stands on forest, a mountain or in a city with the right tech (×1.5). “Hits” = full-HP ${esc(name)}s needed.</p>
<div class="tw"><table class="chart"><thead><tr><th>Defender</th><th class="n">HP</th><th class="n">Open field</th><th class="n">Bonus ×1.5</th><th class="n">Hits</th></tr></thead><tbody>
${rowsOut}</tbody></table></div></details></section>` : `<section><h2>Attack</h2><p>The ${esc(name)} has no attack of its own${u.carry ? ' – a ship with attack 0 moves units over water' : ''}.</p></section>`}
<section id="damage-taken"><h2>Damage a ${esc(name)} takes</h2>
${oneShot.length ? `<div class="hits"><h3>Kill a full-HP ${esc(name)} in one hit</h3>${chips(oneShot.map(x => chip(x.a, x.o.convert ? 'converts' : fmtN(x.o.dmg), true)))}</div>` : `<p>No unit kills a full-HP ${esc(name)} with a single attack in the open field.</p>`}
<details class="fold"><summary>All ${inc.length} attackers – damage to the ${esc(name)}${u.fort ? ', open field and fortified' : ''}</summary><div class="tw"><table class="chart"><thead><tr><th>Attacker</th><th class="n">Open field</th><th class="n">Bonus ×1.5</th></tr></thead><tbody>
${rowsIn}</tbody></table></div></details></section>
<section><h2>More units</h2>${chips(ALL.filter(x => x !== k && (special ? tribesOf(x).join() === tribes.join() : std.includes(x))).slice(0, 12).map(x => chip(x)).concat(`<li><a href="/units/">All ${ALL.length} units →</a></li>`))}</section>`;
  return { slug, html: layout(p, {
    title: `Polytopia ${name} – Stats, Cost & Damage vs Every Unit`,
    desc: `${name} in The Battle of Polytopia: ${costS}, ${statLine}. Its damage against all ${ALL.length} units.`,
    appName: 'Polytopia Damage Calculator', crumbs: [['All Units', SITE + '/units/'], [name, SITE + '/units/' + slug + '/']], body, faq }) };
}

// ======================================================================== write
const BUILD = { 'damage-calculator': battlePage, 'tech-tree': techPage, 'market-planner': marketPage, units: unitsPage, 'score-guide': scorePage, tribes: tribesPage };
for (const p of PAGES) {
  const dir = path.join(ROOT, p.slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), BUILD[p.slug](p));
}
const UNIT_PAGES = ALL.map(unitPage);
for (const up of UNIT_PAGES) { const dir = path.join(ROOT, 'units', up.slug); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'index.html'), up.html); }
const PAGE_SRC = ['scripts/build-pages.js', 'js/data.js', 'css/pages.css', 'css/sun.css'];
const SRC = { 'damage-calculator': PAGE_SRC.concat('js/dmgpage.js', 'js/engine.js', 'css/dmg.css'), 'tech-tree': PAGE_SRC.concat('js/techpage.js', 'css/techtree.css', 'js/art.js'), 'market-planner': PAGE_SRC, units: PAGE_SRC, 'score-guide': PAGE_SRC.concat('js/scorepage.js', 'css/score.css'), tribes: PAGE_SRC.concat('css/tribes.css') };
const urls = [['/', '1.0', changed(['index.html'])]].concat(PAGES.map(p => ['/' + p.slug + '/', '0.9', changed(SRC[p.slug])]),
  UNIT_PAGES.map(up => ['/units/' + up.slug + '/', '0.6', changed(PAGE_SRC.concat('js/engine.js', 'js/art.js'))]), [['/privacy.html', '0.2', changed(['privacy.html'])]]);
fs.writeFileSync(path.join(ROOT, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map(u => `  <url>
    <loc>${SITE}${u[0]}</loc>
    <lastmod>${u[2]}</lastmod>
    <priority>${u[1]}</priority>
  </url>`).join('\n')}
</urlset>
`);
console.log('pages built:', PAGES.map(p => '/' + p.slug + '/').join(' '), '+', UNIT_PAGES.length, 'unit pages');
