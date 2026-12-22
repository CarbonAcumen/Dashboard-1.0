"""Policy news for the News tab: headline, source, date and link for each
program in config.yaml (news:). Sources are Google News search feeds (RSS,
headlines and links only) and the Federal Register API for EPA rules and
notices. No article text is stored, so the public page only links out.
"""
from __future__ import annotations

import datetime as dt
import email.utils
import re
import time
import xml.etree.ElementTree as ET

import requests

from common import load_config, write_json

UA = {"User-Agent": "Mozilla/5.0 (price-dashboard news)"}
GNEWS = "https://news.google.com/rss/search"
FEDREG = "https://www.federalregister.gov/api/v1/documents.json"


def google_news(query, max_age):
    params = {"q": f"{query} when:{max_age}d", "hl": "en-US", "gl": "US", "ceid": "US:en"}
    for wait in (0, 15, 45):  # Google throttles bursts: pause and retry on 429
        time.sleep(wait or 2)
        r = requests.get(GNEWS, params=params, headers=UA, timeout=60)
        if r.status_code != 429:
            break
    r.raise_for_status()
    out = []
    for it in ET.fromstring(r.content).iter("item"):
        title = (it.findtext("title") or "").strip()
        src = it.find("source")
        source = (src.text or "").strip() if src is not None else ""
        if source and title.endswith(" - " + source):
            title = title[: -len(source) - 3]
        try:
            date = email.utils.parsedate_to_datetime(it.findtext("pubDate")).astimezone(dt.timezone.utc)
        except Exception:
            continue
        out.append({"title": title, "source": source or "News", "date": date.strftime("%Y-%m-%d"),
                    "ts": date.isoformat(), "url": it.findtext("link")})
    return out


def federal_register(term, max_age):
    since = (dt.date.today() - dt.timedelta(days=max_age)).isoformat()
    r = requests.get(FEDREG, params={"conditions[term]": term, "conditions[agencies][]": "environmental-protection-agency",
                                     "order": "newest", "per_page": 40,
                                     "fields[]": ["title", "publication_date", "html_url", "type"]}, headers=UA, timeout=60)
    r.raise_for_status()
    return [{"title": d["title"], "source": f"Federal Register ({d.get('type', 'notice')})", "date": d["publication_date"],
             "ts": d["publication_date"] + "T12:00:00+00:00", "url": d["html_url"], "official": True}
            for d in r.json().get("results", []) if d["publication_date"] >= since]


def key(title):
    return re.sub(r"[^a-z0-9]", "", title.lower())[:80]


def main():
    cfg = load_config()["news"]
    max_age, per = cfg.get("max_age_days", 120), cfg.get("per_program", 40)
    items, errors = {}, []
    for prog in cfg["programs"]:
        got = []
        for q in prog.get("queries", []):
            try:
                got += google_news(q, max_age)
            except Exception as e:
                errors.append(f"{prog['name']} / {q}: {e}")
        if prog.get("federal_register"):
            try:
                got += federal_register(prog["federal_register"], max_age)
            except Exception as e:
                errors.append(f"{prog['name']} / Federal Register: {e}")
        req = re.compile(prog["require"], re.I) if prog.get("require") else None
        got = [a for a in got if not req or req.search(a["title"])]  # drop headlines that don't mention the topic
        for a in sorted(got, key=lambda a: a["ts"], reverse=True)[: per * 3]:
            k = key(a["title"])
            if k in items:
                if prog["name"] not in items[k]["programs"]:
                    items[k]["programs"].append(prog["name"])
            elif sum(prog["name"] in i["programs"] for i in items.values()) < per:
                items[k] = {**a, "programs": [prog["name"]]}
    for e in errors:
        print("  !", e)
    if not items:
        raise RuntimeError("no news fetched")
    out = sorted(items.values(), key=lambda a: a["ts"], reverse=True)
    for a in out:
        a.pop("ts", None)
    write_json("news", {"source": "Google News search feeds, Federal Register", "programs": [p["name"] for p in cfg["programs"]],
                        "items": out})


if __name__ == "__main__":
    main()
