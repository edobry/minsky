"""Sanitize a probe report for committing: no home directory, no temporary paths, no synthetic secrets.

The report already carries no real credential (none is ever read). What it does carry is machine-specific paths;
those become `~`, `<tmp>` or `<lease>` so the committed summary shows where things ran without saying on which
machine. A synthetic token that ever reached the report would be replaced too, and `leaks()` reports it.
"""
from __future__ import annotations
from pathlib import Path
import re
from feasibility import host_exec as hx
from .clis import FAKE_API_KEY

TMP = re.compile(r'/(?:private/)?var/folders/[^/\s"]+/[^/\s"]+/T/[^/\s"]+')
SECRETS = (hx.FAKE_TOKEN, FAKE_API_KEY)


def _clean(s: str) -> str:
    s = TMP.sub('<tmp>', s)
    s = s.replace('<tmp>/trial/lease', '<lease>')
    s = s.replace(str(Path.home()), '~')
    for secret in SECRETS:s = s.replace(secret, '<synthetic-secret>')
    return s


def sanitize(obj):
    if isinstance(obj, dict):return {k: sanitize(v) for k, v in obj.items()}
    if isinstance(obj, list):return [sanitize(v) for v in obj]
    if isinstance(obj, str):return _clean(obj)
    return obj


def leaks(text: str) -> list:
    """What a committed summary must not contain."""
    found = [s for s in SECRETS if s in text]
    if str(Path.home()) in text:found.append('home directory')
    if TMP.search(text):found.append('temporary path')
    return found
