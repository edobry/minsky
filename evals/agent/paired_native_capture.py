"""Read private native streams retained outside a single worker.

The owner supplies receipts from its own completed captures, independently of
the bytes. No command line, provider, login or path is resolved here. This
produces the event fields for collect(), never a submission or a launch grant.
"""

from copy import deepcopy
from dataclasses import dataclass
import hashlib
import json
import math

from agent import paired_comparison as comparison
from agent import paired_native_attempt as attempt
from agent.paired_gemini_identity import read_gemini_identity
from agent.paired_native_identity import read_native_identity


@dataclass(frozen=True)
class StreamReceipt:
    blind_id: str
    sandbox: str
    client: str
    provider: str
    source: str
    size: int
    sha256: str


def _unique(items):
    result = dict(items)
    if len(result) != len(items):
        raise ValueError("duplicate native event field")
    return result


def _finite(token):
    value = float(token)
    if not math.isfinite(value):
        raise ValueError("non-finite native event field")
    return value


def _decode(raw, tag):
    # A JSONDecodeError can retain the entire raw stream. Do not chain it to
    # the error returned to the operator. Keep the original bytes in custody.
    try:
        records = []
        for line in raw.removesuffix(b"\n").split(b"\n"):
            row = json.loads(line.decode("utf-8", "strict"), object_pairs_hook=_unique,
                             parse_constant=_finite, parse_float=_finite)
            if type(row) is not dict or type(row.get(tag)) is not str or not row[tag].strip():
                return None
            records.append(row)
        return records
    except (ValueError, RecursionError, OverflowError):
        return None


def _read(bundle, provider, exit_record, source):
    if type(bundle) is not tuple or len(bundle) != 2:
        raise ValueError("missing owner stream")
    receipt, raw = bundle
    if type(raw) is not bytes or not raw or type(receipt) is not StreamReceipt:
        raise ValueError("incomplete owner stream")
    expected = StreamReceipt(exit_record.blind_id, exit_record.sandbox, exit_record.client,
                             provider, source, len(raw), hashlib.sha256(raw).hexdigest())
    if type(receipt.size) is not int or receipt != expected:
        raise ValueError("native stream does not match owner receipt")
    decoded = _decode(raw, "event" if provider == "gemini" else "type")
    if not decoded:
        raise ValueError("invalid native event stream")
    return decoded


def capture_events(entry, exit_record, *, stdout, trace=None, generations=None):
    """Bind a successful native exit and its recorded streams to the approved entry.

    Retain failed captures separately. The ordinary attempt verifier still checks
    the archive, revocation, counts, treatment, timing and final disposition.
    """
    if type(entry) is not dict:
        raise ValueError("missing scheduled entry")
    key, provider = entry.get("blindId"), entry.get("provider")
    if (not comparison.is_digest(key, 32) or not attempt._completed(exit_record, key)
            or provider not in ("codex", "claude", "gemini")):
        raise ValueError("unsuccessful or unidentified native client")
    if (provider != "codex" and trace is not None) or (provider != "gemini" and generations is not None):
        raise ValueError("unexpected cross-client stream")

    output = _read(stdout, provider, exit_record, "stdout")
    if provider == "gemini":
        observed = deepcopy(generations)
        identity = read_gemini_identity(key, output, observed=observed)
        result = dict(events=output, generations=observed)
    else:
        if provider == "codex":
            if output[-1]["type"] != "turn.completed":
                raise ValueError("missing final Codex completion")
            result = dict(events=_read(trace, provider, exit_record, "trace"), stdout=output)
        else:
            terminal = next((event for event in reversed(output) if event["type"] == "result"), None)
            if terminal is None or terminal.get("is_error") is not False:
                raise ValueError("missing successful Claude result")
            result = dict(events=output)
        if not attempt._finished(provider, result):
            raise ValueError("incomplete native outcome")
        identity = read_native_identity(key, provider, result["events"])

    if (identity["status"] != "observed" or identity["blindId"] != key or identity["provider"] != provider
            or identity["runtime"] != entry.get("runtime") or identity["model"] != entry.get("modelCandidate")
            or identity["effort"] != entry.get("effort")):
        raise ValueError("unverified native profile")
    return result


@dataclass(frozen=True)
class Retained:
    """External owner's records. No decoded client fields come from evidence."""
    evidence: dict
    stdout: tuple[StreamReceipt, bytes] | None = None
    trace: tuple[StreamReceipt, bytes] | None = None
    generations: dict | None = None


def run_retained(plan, blind_id, *, execute, read, **inputs):
    """Join the same supervised process exit to the records retained through cleanup.

    execute must have finished saving the archive and streams before returning
    success. read runs outside the sandbox after the cutoff attempt. It must
    still return the meter and receiver IDs on an incomplete transfer.
    """
    if not callable(execute) or not callable(read):
        raise ValueError("missing supervised client or retained evidence")
    proposal = deepcopy(plan)
    entry = next((row for row in proposal["schedule"] if row["blindId"] == blind_id), None)
    if entry is None:
        raise ValueError("unrecognized native attempt")
    exit_record = None

    def start(key, deadline_ns):
        nonlocal exit_record
        exit_record = execute(key, deadline_ns)
        return exit_record

    def collect(key):
        saved = read(key)
        if type(saved) is not Retained or type(saved.evidence) is not dict:
            return None
        data = deepcopy(saved.evidence)
        if data.get("blindId") != key:
            return None
        # Keep request IDs available to closed-round duplicate detection, even
        # when the stream is missing or the client did not successfully exit.
        partial = {k: data.get(k) for k in ("blindId", "accounting", "received")}
        if {"events", "stdout", "trace", "generations", "patch"}.intersection(data):
            return partial
        try:
            records = capture_events(entry, exit_record, stdout=saved.stdout,
                                     trace=saved.trace, generations=saved.generations)
        except ValueError:
            return partial
        return data | records

    return attempt.run_attempt(proposal, blind_id, execute=start, collect=collect, **inputs)
