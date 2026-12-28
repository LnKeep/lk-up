#!/usr/bin/env python3
"""Build <site checkout>/up/manual/index.html (the LK Up manual) from docs/USER_GUIDE.md.

The generated page carries the marketing site's chrome (nav, hero, sticky table of
contents, contact form, footer) around the manual content and reuses the site's
.article / .manual-* / .compare-table styles. It is the LK Up twin of
lk-on/tools/build_manual_page.py (the LK On manual, site/user-guide.html); the two
stay separate because each product's manual lives with that product's code.

Screenshots: the manual references the gallery images the /up page already serves
(`/assets/img/up/g/<name>.webp`, root-absolute, made by store/site/shots.mjs); nothing
is copied. Their size is read from the WebP header; a shot narrower than 1000 px after
the 2x scale keeps the narrow (phone) column.

Nav and footer come from the site repo's shared partials
(<site checkout>/../templates/partials/{nav,footer}.html), rendered the way the site's
tools/chrome.js renders them for `up/manual/index.html` (its PAGES map has the entry),
so a later `node tools/chrome.js --write` there leaves the page unchanged.

Usage: python3 tools/build_manual_page.py [--lang es]
`--lang es` builds the Spanish twin, docs/USER_GUIDE.es.md -> <site>/es/manual-de-usuario-lk-up.html,
with the header and footer of the site's hand-made /es/ pages (taken from
es/plantillas-excel-mantenimiento.html, as the other es pages copy them); the two pages point at
each other with hreflang. The videos are English in both.
Re-run after every edit to docs/USER_GUIDE.md (or .es.md); the output is committed in the
linekeeper-site repo (push there deploys it). The site checkout is found at
$LINEKEEPER_SITE_DIR, else ../site/site next to this repository.
"""

import json
import os
import re
import struct
import sys
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def lang_arg() -> str:
    args = sys.argv[1:]
    if not args:
        return "en"
    if len(args) == 2 and args[0] == "--lang" and args[1] in ("en", "es"):
        return args[1]
    sys.exit("usage: build_manual_page.py [--lang en|es]")


LANG = lang_arg()
SRC = ROOT / "docs" / ("USER_GUIDE.es.md" if LANG == "es" else "USER_GUIDE.md")


def site_dir() -> Path:
    env = os.environ.get("LINEKEEPER_SITE_DIR")
    path = Path(env).expanduser() if env else ROOT.parent / "site" / "site"
    if not path.is_dir():
        sys.exit(
            f"site checkout not found at {path} — clone github.com/zritel17/linekeeper-site "
            "as ../site next to this repository or set LINEKEEPER_SITE_DIR"
        )
    return path


SITE = site_dir()
EN_PATH, ES_PATH = "/up/manual", "/es/manual-de-usuario-lk-up.html"
OUT = SITE / ("es/manual-de-usuario-lk-up.html" if LANG == "es" else "up/manual/index.html")

IMG_SCALE = 2  # the gallery shots are taken at device_scale_factor=2

CANONICAL = "https://lnkeep.tech" + (ES_PATH if LANG == "es" else EN_PATH)
OG_TITLE = {
    "en": "LK Up User Manual: install, phones, work orders, PM, parts, reports",
    "es": "Manual de usuario de LK Up: instalación, teléfonos, órdenes de trabajo, MP, repuestos",
}[LANG]
PAGE_TITLE = f"{OG_TITLE} | LineKeeper"
DESCRIPTION = {
    "en": (
        "LineKeeper Up (LK Up) user manual: download, install and first run on a Mac, a Windows "
        "or a Linux PC, connecting phones, problem reports, work orders, assets and labels, preventive "
        "maintenance, parts and purchasing, documents, reports, administration, backups and "
        "troubleshooting — with screenshots from a demo plant."
    ),
    "es": (
        "Manual de usuario de LineKeeper Up (LK Up), el sistema de mantenimiento gratuito: descargar, "
        "instalar y primer uso en una Mac o una PC con Windows o Linux, conectar teléfonos, solicitudes, órdenes "
        "de trabajo, activos y etiquetas, mantenimiento preventivo, repuestos y compras, documentos, "
        "informes, administración, respaldos y solución de problemas, con capturas de una planta de demostración."
    ),
}[LANG]
DATE_PUBLISHED = {"en": "2026-10-09", "es": "2026-11-18"}[LANG]

# The page's own words around the manual (the manual text itself comes from the source file).
T = {
    "en": {
        "html_lang": "en", "in_language": "en", "crumbs_label": "Breadcrumb",
        "crumb": "User manual", "eyebrow": "Documentation", "cta": "Download LK Up free",
        "toc_label": "On this page", "enlarge": "Enlarge", "watch": "Watch", "on_youtube": "on YouTube",
        "play": "Play", "video_lang": "", "videos_label": "How-to videos for this chapter",
        "other_lang": ('<p class="small-note">En español: <a href="' + ES_PATH + '" hreflang="es">'
                       'Manual de usuario de LK Up</a></p>'),
    },
    "es": {
        "html_lang": "es-MX", "in_language": "es", "crumbs_label": "Ruta",
        "crumb": "Manual de usuario", "eyebrow": "Documentación", "cta": "Descargar LK Up gratis",
        "toc_label": "En esta página", "enlarge": "Ampliar", "watch": "Ver", "on_youtube": "en YouTube",
        "play": "Reproducir", "video_lang": " (en inglés)",
        "videos_label": "Videos de este capítulo, en inglés",
        "other_lang": ('<p class="small-note">This manual in English: <a href="' + EN_PATH + '" hreflang="en">'
                       'LK Up user manual</a> · Los videos y la galería de pantallas están en inglés.</p>'),
    },
}[LANG]
# The cache counters (styles.css ?v=N, main.js ?v=N) are read from the site's /up/index.html when the page is built, so a
# regeneration never moves them back; the constants are only the fallback when that page cannot be read.
STYLES_V = 32
MAIN_JS_V = 20


def site_counters() -> tuple[int, int]:
    """The ?v=N of styles.css and main.js as /up/index.html carries them today (the fallbacks when absent)."""
    try:
        up = (SITE / "up" / "index.html").read_text(encoding="utf-8")
    except OSError:
        return STYLES_V, MAIN_JS_V
    found = []
    for name, fallback in (("styles.css", STYLES_V), ("main.js", MAIN_JS_V)):
        m = re.search(re.escape(name) + r"\?v=(\d+)", up)
        found.append(int(m.group(1)) if m else fallback)
    return found[0], found[1]

# The nav partial's placeholders, as tools/chrome.js fills them for this page
# (PAGES['up/manual/index.html'] = { cur: null, cta: 'up' }: no aria-current, the page is
# not the /up entry itself).
NAV_CUR = None
NAV_CTA = {
    "CTA_HREF": "/up#download",
    "CTA_LABEL": "Download LK Up",
    "CTA_TRACK": "up-manual-nav-cta",
}


# ── how-to videos ───────────────────────────────────────────────────────────
# The "LineKeeper Up: how to" series on YouTube (marketing/video/lk-up-promo in the workspace):
# (slug, YouTube id, title, seconds, chapters it is shown under, upload date). A card strip goes under
# the heading of each chapter named; the cover is /assets/img/up/video/<slug>.webp (800×450, the
# video's title card), and the YouTube frame (youtube-nocookie.com) loads only when the card is pressed (the
# handler is in the site's main.js; /up shows the same cards in its How-to videos section).
VIDEOS = [
    ("02-create-work-order", "ld5ITBF3njk", "How to create a work order", 70, (6,), "2026-10-19"),
    ("03-technician-phone", "OdYytWbtafQ", "How a technician does a work order on the phone", 91, (6, 14), "2026-10-19"),
    ("01-pm-schedule", "iQFKAM8gn-Q", "How to schedule preventive maintenance", 104, (8,), "2026-10-19"),
    ("04-report-by-qr", "wBvHj5IQYlw", "How to report a machine problem by QR code", 98, (5,), "2026-10-19"),
    ("05-add-machine-labels", "s5jPipNq09I", "How to add a machine and print its QR labels", 69, (7,), "2026-10-20"),
    ("06-downtime-reliability", "4FvRPO-h7SM", "How to log downtime and read MTBF, MTTR and availability", 68, (12,), "2026-10-20"),
    ("07-parts-stock-count", "iCo0kNlOdgw", "How to use parts on a work order and count stock by scanning labels", 114, (9,), "2026-10-20"),
    ("09-import-csv", "iKj9tjXhHwE", "How to import machines and parts from a spreadsheet", 81, (7, 9), "2026-10-20"),
    ("10-people-roles-phones", "wiEuuA3ctak", "How to add people, set their roles and connect their phones", 117, (2, 15), "2026-10-20"),
    ("11-meter-pm", "Qi-MLz0bqu4", "How to track running hours with a meter and schedule PM by the counter", 118, (7, 8), "2026-10-20"),
    ("12-calendar-planning", "QW8OOp-p5r8", "How to plan the week: calendar, team week and technician load", 74, (11,), "2026-10-20"),
    ("13-documents-procedures", "G3pfrQkvfBg", "How to keep machine documents and procedures where technicians find them", 127, (10, 8), "2026-10-20"),
]
VIDEO_COVER = "/assets/img/up/video/{slug}.webp"
VIDEO_COVER_W, VIDEO_COVER_H = 800, 450
PLAYLIST = "https://www.youtube.com/playlist?list=PLPy4W7oyAQCk"


def mmss(seconds: int) -> str:
    return f"{seconds // 60}:{seconds % 60:02d}"


def chapter_number(title: str):
    m = re.match(r"\s*(\d+)\.", title)
    return int(m.group(1)) if m else None


def videos_html(chapter: int) -> str:
    """The card strip of the videos shown under this chapter's heading ('' when there are none)."""
    cards = []
    for slug, yt, title, seconds, chapters, _date in VIDEOS:
        if chapter not in chapters:
            continue
        cover = VIDEO_COVER.format(slug=slug)
        if not (SITE / cover.lstrip("/")).exists():
            sys.exit(f"build_manual_page: missing video cover: {cover}")
        cards.append(
            f'    <figure class="video-card" data-yt="{yt}">\n'
            f'        <button class="video-card-play" type="button" data-track="up-manual-video-{slug}" '
            f'aria-label="{T["play"]}: {esc(title)}{T["video_lang"]} ({mmss(seconds)})">\n'
            f'            <img src="{cover}" alt="" width="{VIDEO_COVER_W}" height="{VIDEO_COVER_H}" '
            f'loading="lazy" decoding="async">\n'
            f'            <span class="video-card-badge">{mmss(seconds)}</span>\n'
            f"        </button>\n"
            f'        <figcaption><b>{T["watch"]}:</b> {esc(title)}{T["video_lang"]} · '
            f'<a href="https://youtu.be/{yt}" rel="noopener">{T["on_youtube"]}</a></figcaption>\n'
            f"    </figure>"
        )
    if not cards:
        return ""
    return f'<div class="video-cards" aria-label="{T["videos_label"]}">\n' + "\n".join(cards) + "\n</div>"


def videos_ld() -> str:
    """schema.org VideoObject for every video of the series (one JSON-LD ItemList in the head)."""
    items = []
    for slug, yt, title, seconds, _chapters, date_ in VIDEOS:
        items.append(
            "    {"
            '"@type": "VideoObject", '
            f'"name": {json.dumps(title + " in LineKeeper Up")}, '
            f'"description": {json.dumps(title + ": a short screen recording from the LineKeeper Up how-to series, step numbers in the corner, no voice.")}, '
            f'"thumbnailUrl": "https://lnkeep.tech{VIDEO_COVER.format(slug=slug)}", '
            f'"uploadDate": "{date_}", '
            f'"duration": "PT{seconds // 60}M{seconds % 60}S", '
            f'"embedUrl": "https://www.youtube-nocookie.com/embed/{yt}", '
            f'"url": "https://www.youtube.com/watch?v={yt}"'
            "}"
        )
    return (
        '    <script type="application/ld+json">\n'
        '    {"@context": "https://schema.org", "@type": "ItemList", "name": "LineKeeper Up: how to", '
        f'"url": "{PLAYLIST}", "itemListElement": [\n' + ",\n".join(items) + "\n    ]}\n"
        "    </script>"
    )


# ── markdown subset parser ───────────────────────────────────────────────────

def slugify(text: str) -> str:
    """GitHub-style anchor: lowercase, drop punctuation, spaces to hyphens."""
    s = re.sub(r"[^\w\s-]", "", text.lower())
    return re.sub(r"\s", "-", s)


def webp_size(path: Path) -> tuple[int, int]:
    """Width/height of a WebP file (VP8X, VP8L or VP8 header; stdlib only)."""
    head = path.read_bytes()[:40]
    if head[:4] != b"RIFF" or head[8:12] != b"WEBP":
        sys.exit(f"build_manual_page: not a WebP file: {path}")
    chunk = head[12:16]
    if chunk == b"VP8X":
        w = int.from_bytes(head[24:27], "little") + 1
        h = int.from_bytes(head[27:30], "little") + 1
        return w, h
    if chunk == b"VP8L":
        b = head[21:25]
        bits = int.from_bytes(b, "little")
        return (bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1
    if chunk == b"VP8 ":
        w, h = struct.unpack("<HH", head[26:30])
        return w & 0x3FFF, h & 0x3FFF
    sys.exit(f"build_manual_page: unknown WebP chunk {chunk!r} in {path}")


def esc(s: str) -> str:
    return (s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
            .replace('"', "&quot;"))


def inline(s: str) -> str:
    s = esc(s)
    s = re.sub(r"`([^`]+)`", r'<code class="mono">\1</code>', s)
    s = re.sub(r"\*\*([^*]+)\*\*", r"<b>\1</b>", s)
    s = re.sub(r"\[([^\]]+)\]\(([^)\s]+)\)", r'<a href="\2">\1</a>', s)
    s = re.sub(r"(?<![\w*])\*([^*\n]+)\*(?![\w*])", r"<em>\1</em>", s)
    return s


def parse_blocks(lines):
    """Yield (kind, payload) blocks from markdown lines."""
    i, n = 0, len(lines)
    while i < n:
        line = lines[i]
        stripped = line.strip()

        if not stripped:
            i += 1
            continue
        if stripped == "---":
            yield ("hr", None)
            i += 1
            continue
        m = re.match(r"^(#{1,3})\s+(.*)$", stripped)
        if m:
            yield (f"h{len(m.group(1))}", m.group(2).strip())
            i += 1
            continue
        if stripped.startswith(">"):
            quote = []
            while i < n and lines[i].strip().startswith(">"):
                quote.append(lines[i].strip().lstrip(">").strip())
                i += 1
            yield ("quote", " ".join(q for q in quote if q))
            continue
        m = re.match(r"^!\[([^\]]*)\]\(([^)]+)\)$", stripped)
        if m:
            yield ("img", (m.group(1), m.group(2)))
            i += 1
            continue
        if stripped.startswith("|"):
            rows = []
            while i < n and lines[i].strip().startswith("|"):
                cells = [c.strip() for c in lines[i].strip().strip("|").split("|")]
                rows.append(cells)
                i += 1
            if len(rows) >= 2 and all(re.match(r"^:?-+:?$", c) for c in rows[1]):
                yield ("table", (rows[0], rows[2:]))
            continue
        m = re.match(r"^(-|\d+\.)\s+(.*)$", stripped)
        if m:
            ordered = m.group(1) != "-"
            items = []
            while i < n:
                im = re.match(r"^(-|\d+\.)\s+(.*)$", lines[i].strip())
                if im and bool(im.group(1) != "-") == ordered:
                    items.append(im.group(2).strip())
                    i += 1
                    # hanging-indent continuation lines
                    while i < n and lines[i].startswith("  ") and lines[i].strip() \
                            and not re.match(r"^(-|\d+\.)\s", lines[i].strip()):
                        items[-1] += " " + lines[i].strip()
                        i += 1
                else:
                    break
            yield ("ol" if ordered else "ul", items)
            continue
        # paragraph: join until a blank line or another block opener
        para = [stripped]
        i += 1
        while i < n:
            nxt = lines[i]
            ns = nxt.strip()
            if (not ns or ns == "---" or ns.startswith(("#", ">", "|", "- ", "!["))
                    or re.match(r"^\d+\.\s", ns)):
                break
            para.append(ns)
            i += 1
        yield ("p", " ".join(para))


def block_html(kind, payload):
    if kind == "p":
        return f"<p>{inline(payload)}</p>"
    if kind == "quote":
        return f'<div class="manual-note">{inline(payload)}</div>'
    if kind in ("ul", "ol"):
        items = "\n".join(f"    <li>{inline(it)}</li>" for it in payload)
        return f"<{kind}>\n{items}\n</{kind}>"
    if kind == "img":
        alt, src = payload
        if not src.startswith("/"):
            sys.exit(f"build_manual_page: image paths must be root-absolute: {src}")
        file = SITE / src.lstrip("/")
        if not file.exists():
            sys.exit(f"build_manual_page: missing image: {file}")
        w, h = webp_size(file)
        w, h = w // IMG_SCALE, h // IMG_SCALE
        # a phone-shaped shot keeps the narrow column; a desktop screen gets the wide one
        # (styles.css .manual-shot / .manual-shot.narrow)
        narrow = " narrow" if w < 1000 else ""
        return (
            f'<figure class="shot manual-shot{narrow}">\n'
            f'    <button class="shot-btn" type="button" aria-label="{T["enlarge"]}: {esc(alt)}">\n'
            f'        <img src="{src}" alt="{esc(alt)}" '
            f'width="{w}" height="{h}" loading="lazy" decoding="async">\n'
            f"    </button>\n"
            f"    <figcaption>{inline(alt)}</figcaption>\n"
            f"</figure>"
        )
    if kind == "table":
        header, rows = payload
        thead = "".join(f"<th>{inline(c)}</th>" for c in header)
        body_rows = "\n".join(
            "        <tr>" + "".join(f"<td>{inline(c)}</td>" for c in r) + "</tr>"
            for r in rows
        )
        return (
            '<div class="compare-scroll manual-table">\n'
            '    <table class="compare-table">\n'
            f"        <thead><tr>{thead}</tr></thead>\n"
            f"        <tbody>\n{body_rows}\n        </tbody>\n"
            "    </table>\n</div>"
        )
    if kind == "h3":
        return f'<h3 id="{slugify(payload)}">{inline(payload)}</h3>'
    return ""


# ── site chrome ──────────────────────────────────────────────────────────────

ES_CHROME_FROM = "es/plantillas-excel-mantenimiento.html"


def es_chrome() -> tuple[str, str]:
    """The header and footer of the site's hand-made /es/ pages, from the Excel templates hub."""
    try:
        page = (SITE / ES_CHROME_FROM).read_text(encoding="utf-8")
    except FileNotFoundError:
        sys.exit(f"build_manual_page: {ES_CHROME_FROM} not found in the site checkout")
    nav = re.search(r'<header class="nav" id="top">.*?</header>', page, re.S)
    footer = re.search(r'<footer class="footer">.*?</footer>', page, re.S)
    if not nav or not footer:
        sys.exit(f"build_manual_page: no header or footer in {ES_CHROME_FROM}")
    nav_html, n = re.subn(r'data-track="[\w-]+-nav-cta"', 'data-track="es-manual-nav-cta"', nav.group(0))
    english = '<a href="/up/templates" hreflang="en">English version</a>'
    footer_html = footer.group(0)
    if n != 1 or english not in footer_html:
        sys.exit(f"build_manual_page: the es header or footer of {ES_CHROME_FROM} changed shape")
    footer_html = footer_html.replace(english, f'<a href="{EN_PATH}" hreflang="en">English version</a>')
    return nav_html, footer_html


def site_chrome() -> tuple[str, str]:
    """Nav and footer from the site's partials, rendered as tools/chrome.js does."""
    if LANG == "es":
        return es_chrome()
    partials = SITE.parent / "templates" / "partials"
    try:
        nav = (partials / "nav.html").read_text(encoding="utf-8").rstrip()
        footer = (partials / "footer.html").read_text(encoding="utf-8").rstrip()
    except FileNotFoundError as e:
        sys.exit(f"build_manual_page: site partial not found: {e.filename}")
    nav = re.sub(r"\{\{CUR:(\w+)\}\}",
                 lambda m: ' aria-current="page"' if m.group(1) == NAV_CUR else "", nav)
    for key, value in NAV_CTA.items():
        nav = nav.replace("{{%s}}" % key, value, 1)
    leftover = re.findall(r"\{\{\w+[^}]*\}\}", nav + footer)
    if leftover:
        sys.exit(f"build_manual_page: unfilled placeholders in the partials: {leftover}")
    return nav, footer


# ── document assembly ────────────────────────────────────────────────────────

def build():
    styles_v, main_js_v = site_counters()
    lines = SRC.read_text(encoding="utf-8").splitlines()
    blocks = list(parse_blocks(lines))

    title = next(p for k, p in blocks if k == "h1")

    # split: intro (before "Contents"), sections (after it)
    intro_blocks, sections = [], []  # sections: [{title, blocks}]
    state = "intro"
    for kind, payload in blocks:
        if kind == "h1" or kind == "hr":
            continue
        if kind == "h2":
            if payload.strip().lower() in ("contents", "contenido"):
                state = "skip"
                continue
            state = "sections"
            sections.append({"title": payload, "blocks": []})
            continue
        if state == "intro":
            intro_blocks.append((kind, payload))
        elif state == "sections":
            sections[-1]["blocks"].append((kind, payload))

    hero_sub = inline(intro_blocks.pop(0)[1]) if intro_blocks else ""
    intro_html = "\n".join(block_html(k, p) for k, p in intro_blocks)

    toc_html = "\n".join(
        f'            <a href="#{slugify(s["title"])}">{inline(s["title"])}</a>'
        for s in sections
    )

    body_parts = []
    for s in sections:
        sid = slugify(s["title"])
        body_parts.append(f'<h2 id="{sid}">{inline(s["title"])}</h2>')
        chapter = chapter_number(s["title"])
        if chapter is not None:
            strip = videos_html(chapter)
            if strip:
                body_parts.append(strip)
        body_parts.extend(block_html(k, p) for k, p in s["blocks"])
    body_html = "\n".join(body_parts)

    # every in-page link must have its anchor
    ids = set(re.findall(r' id="([^"]+)"', body_html))
    dangling = [a for a in re.findall(r'href="#([^"]+)"', intro_html + body_html)
                if a not in ids and a != "contact"]
    if dangling:
        sys.exit(f"build_manual_page: links to missing anchors: {sorted(set(dangling))}")
    nav, footer = site_chrome()

    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(TEMPLATE.format(
        title=esc(title), page_title=esc(PAGE_TITLE), og_title=esc(OG_TITLE),
        description=esc(DESCRIPTION), nav=nav, footer=footer,
        canonical=CANONICAL, date_published=DATE_PUBLISHED,
        date_modified=date.today().isoformat(),
        styles_v=styles_v, main_js_v=main_js_v,
        hero_sub=hero_sub, intro=intro_html, toc=toc_html, body=body_html,
        video_ld=videos_ld(), contact=CONTACT[LANG], founders=FOUNDERS[LANG],
        en_url="https://lnkeep.tech" + EN_PATH, es_url="https://lnkeep.tech" + ES_PATH,
        source=SRC.name, **T,
    ), encoding="utf-8")

    n_imgs = body_html.count('class="shot-btn"')
    n_vids = body_html.count('class="video-card-play"')
    print(f"build_manual_page: {len(sections)} sections, {n_imgs} screenshots, "
          f"{n_vids} video cards ({len(VIDEOS)} videos) -> {OUT}")


FOUNDERS = {
    "en": '            <div class="founders-note">\n                <b>Something the manual doesn\'t answer?</b> Ask us directly — the form below\n                reaches the people who built LK Up. Or look at the\n                <a href="/up#screens">screen gallery</a>: the technician\'s, the manager\'s and the\n                administrator\'s screens from a demo plant, and the iPhone app.\n            </div>\n',
    "es": '            <div class="founders-note">\n                <b>¿Algo que el manual no responde?</b> Pregúntenos directamente: el formulario de\n                abajo llega a las personas que hicieron LK Up. O vea la\n                <a href="/up#screens" hreflang="en">galería de pantallas</a> (en inglés): las pantallas del\n                técnico, del gerente y del administrador de una planta de demostración, y la app del iPhone.\n            </div>\n',
}
CONTACT = {
    "en": '    <section class="contact" id="contact">\n        <div class="contact-card">\n            <div class="sec-head">\n                <div class="eyebrow">Get help</div>\n                <h2>Questions about setup or features?</h2>\n                <p class="contact-sub">Write what you\'re trying to do — we answer with concrete\n                   steps, not a ticket number. We set each plant up together; the first ones by invite.</p>\n            </div>\n            <form id="leadForm" class="lead-form">\n                <div class="form-grid">\n                    <label>Name<input type="text" name="name" required autocomplete="name" placeholder="John Miller"></label>\n                    <label>Phone or email<input type="text" name="contact" required autocomplete="email" placeholder="+1 555 0123 · john@plant.com"></label>\n                </div>\n                <label>How urgent is it?\n                    <select name="urgency">\n                        <option value="LK Up: something stopped working">Something stopped working</option>\n                        <option value="LK Up: setting it up" selected>Setting LK Up up</option>\n                        <option value="LK Up: exploring / pre-install question">Exploring / pre-install question</option>\n                    </select>\n                </label>\n                <label>Your question <span class="opt">(what the page said and the versions from Settings → About help)</span>\n                    <textarea name="message" rows="3" placeholder="Connecting the first phone — after Trust this server it says…"></textarea>\n                </label>\n                <label class="hp" aria-hidden="true">Company<input type="text" name="company" tabindex="-1" autocomplete="off"></label>\n                <button type="submit" class="btn btn-primary btn-wide">Send question</button>\n            </form>\n        </div>\n    </section>\n',
    "es": '    <section class="contact" id="contact">\n        <div class="contact-card">\n            <div class="sec-head">\n                <div class="eyebrow">Ayuda</div>\n                <h2>¿Preguntas sobre la instalación o las funciones?</h2>\n                <p class="contact-sub">Escriba lo que intenta hacer: respondemos con pasos concretos, no con un\n                   número de ticket. Instalamos cada planta junto con usted; las primeras, por invitación.</p>\n            </div>\n            <form id="leadForm" class="lead-form" data-thanks-url="/es/gracias.html" data-sending-label="Enviando…">\n                <input type="hidden" name="kind" value="up-manual-es">\n                <div class="form-grid">\n                    <label>Nombre<input type="text" name="name" required autocomplete="name" placeholder="Juan Pérez"></label>\n                    <label>Teléfono o correo<input type="text" name="contact" required autocomplete="email" placeholder="+52 55 1234 5678 · juan@planta.com"></label>\n                </div>\n                <label>¿Qué tan urgente es?\n                    <select name="urgency">\n                        <option value="LK Up (es): algo dejó de funcionar">Algo dejó de funcionar</option>\n                        <option value="LK Up (es): instalación" selected>Instalando LK Up</option>\n                        <option value="LK Up (es): explorando / pregunta antes de instalar">Explorando / pregunta antes de instalar</option>\n                    </select>\n                </label>\n                <label>Su pregunta <span class="opt">(ayuda lo que decía la pantalla y las versiones de Ajustes → Acerca de)</span>\n                    <textarea name="message" rows="3" placeholder="Al conectar el primer teléfono, después de confiar en el servidor dice…"></textarea>\n                </label>\n                <label class="hp" aria-hidden="true">Empresa<input type="text" name="company" tabindex="-1" autocomplete="off"></label>\n                <button type="submit" class="btn btn-primary btn-wide">Enviar pregunta</button>\n            </form>\n        </div>\n    </section>\n',
}

TEMPLATE = """<!DOCTYPE html>
<!-- GENERATED FILE — do not edit by hand.
     Source: linekeeper-up docs/{source} · Builder: tools/build_manual_page.py -->
<html lang="{html_lang}">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>{page_title}</title>
    <meta name="description" content="{description}">
    <link rel="canonical" href="{canonical}">
    <link rel="alternate" hreflang="en" href="{en_url}">
    <link rel="alternate" hreflang="es-MX" href="{es_url}">
    <link rel="alternate" hreflang="es-419" href="{es_url}">
    <link rel="alternate" hreflang="es" href="{es_url}">
    <link rel="alternate" hreflang="x-default" href="{en_url}">
    <meta name="robots" content="max-image-preview:large">
    <link rel="icon" type="image/svg+xml" href="/assets/brand/products/lk-up/favicon.svg">
    <link rel="icon" type="image/png" sizes="32x32" href="/assets/brand/products/lk-up/favicon-32.png">
    <link rel="apple-touch-icon" href="/assets/brand/products/lk-up/apple-touch-icon.png">
    <link rel="preload" href="/assets/fonts/archivo-var-latin.woff2" as="font" type="font/woff2" crossorigin>
    <link rel="preload" href="/assets/fonts/jetbrains-mono-var-latin.woff2" as="font" type="font/woff2" crossorigin>
    <link rel="stylesheet" href="/styles.css?v={styles_v}">

    <meta property="og:type" content="article">
    <meta property="og:url" content="{canonical}">
    <meta property="og:title" content="{og_title}">
    <meta property="og:description" content="{description}">
    <meta property="og:image" content="https://lnkeep.tech/assets/og-up.png">
    <meta name="twitter:card" content="summary_large_image">

    <script type="application/ld+json">
    {{
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      "itemListElement": [
        {{"@type": "ListItem", "position": 1, "name": "LineKeeper", "item": "https://lnkeep.tech/"}},
        {{"@type": "ListItem", "position": 2, "name": "LineKeeper Up", "item": "https://lnkeep.tech/up"}},
        {{"@type": "ListItem", "position": 3, "name": "{crumb}", "item": "{canonical}"}}
      ]
    }}
    </script>
    <script type="application/ld+json">
    {{
      "@context": "https://schema.org",
      "@type": "TechArticle",
      "headline": "{title}",
      "inLanguage": "{in_language}",
      "description": "{description}",
      "image": ["https://lnkeep.tech/assets/og-up.png"],
      "datePublished": "{date_published}",
      "dateModified": "{date_modified}",
      "mainEntityOfPage": "{canonical}",
      "author": {{"@type": "Organization", "name": "LineKeeper", "url": "https://lnkeep.tech/"}},
      "publisher": {{"@type": "Organization", "name": "LineKeeper", "url": "https://lnkeep.tech/",
                    "logo": {{"@type": "ImageObject", "url": "https://lnkeep.tech/assets/favicon.svg"}}}}
    }}
    </script>
{video_ld}
    <script defer src="/_vercel/insights/script.js"></script>
    <noscript><style>.reveal{{opacity:1;transform:none}}</style></noscript>
</head>
<body>

{nav}

<main class="landing">
<div class="wrap">

    <nav class="crumbs" aria-label="{crumbs_label}"><a href="/">LineKeeper</a> / <a href="/up">LK Up</a> / {crumb}</nav>

    <header class="page-hero">
        <div class="eyebrow">{eyebrow}</div>
        <h1>{title}</h1>
        <p class="hero-sub">{hero_sub}</p>
        <p class="urgent-cta"><a class="btn btn-primary btn-sm" href="/up#download">{cta}</a></p>
        {other_lang}
    </header>

    <div class="manual-layout">
        <aside class="manual-toc" aria-label="{toc_label}">
            <details class="toc-box" open>
                <summary>{toc_label}</summary>
                <nav>
{toc}
                </nav>
            </details>
        </aside>

        <article class="article manual-body">
{intro}
{body}

{founders}        </article>
    </div>

{contact}
</div>
</main>

{footer}

<script src="/main.js?v={main_js_v}"></script>
</body>
</html>
"""


if __name__ == "__main__":
    build()
