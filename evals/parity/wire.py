"""Write Python values as JSON that keeps their types apart, and read them back.

Plain JSON cannot tell `1` from `1.0`, a tuple from a list, or a dictionary with integer keys from
one with string keys, and a JavaScript reader reorders keys that look like integers. Every value
that JSON would blur is therefore written as an object with exactly one key naming its type:

    None, True, False   null, true, false
    str                 a JSON string
    list                a JSON array
    int                 {"i": "<decimal digits>"}
    float               {"f": "<repr>"}        repr round-trips exactly; nan, inf and -inf included
    bytes               {"b": "<hex>"}
    tuple               {"t": [items]}
    dict                {"d": [[key, value], ...]}   in iteration order, keys of any type
    set                 {"s": [items]}         sorted by each item's canonical text
    frozenset           {"z": [items]}

A JSON object on the wire is always one of these tags and never a Python dictionary, and no bare
number appears, so the reader on the TypeScript side needs nothing but a standard JSON parser.

Only the exact built-in types are written. A subclass (an OrderedDict, a named tuple, an enum, a
Path) raises `Unencodable`: the caller must decide what such a value means for the comparison
before it can cross.
"""

import json

TAGS = ("i", "f", "b", "t", "d", "s", "z")


class Unencodable(TypeError):
    """A value whose type has no place in the wire format."""


def canonical(encoded):
    """The text an encoded value sorts by. ASCII only, so both sides order it the same way."""
    return json.dumps(encoded, ensure_ascii=True, separators=(",", ":"))


def encode(value):
    kind = type(value)
    if value is None or kind is bool or kind is str:
        return value
    if kind is int:
        return {"i": str(value)}
    if kind is float:
        return {"f": repr(value)}
    if kind is bytes:
        return {"b": value.hex()}
    if kind is list:
        return [encode(item) for item in value]
    if kind is tuple:
        return {"t": [encode(item) for item in value]}
    if kind is dict:
        return {"d": [[encode(key), encode(item)] for key, item in value.items()]}
    if kind is set or kind is frozenset:
        items = sorted((encode(item) for item in value), key=canonical)
        return {"s" if kind is set else "z": items}
    raise Unencodable(f"{kind.__module__}.{kind.__qualname__}")


def decode(encoded):
    if encoded is None or isinstance(encoded, (bool, str)):
        return encoded
    if isinstance(encoded, list):
        return [decode(item) for item in encoded]
    if not isinstance(encoded, dict) or len(encoded) != 1:
        raise ValueError(f"not a wire value: {encoded!r}")
    ((tag, body),) = encoded.items()
    if tag == "i":
        return int(body)
    if tag == "f":
        return float(body)
    if tag == "b":
        return bytes.fromhex(body)
    if tag == "t":
        return tuple(decode(item) for item in body)
    if tag == "d":
        return {decode(key): decode(item) for key, item in body}
    if tag == "s":
        return {decode(item) for item in body}
    if tag == "z":
        return frozenset(decode(item) for item in body)
    raise ValueError(f"unknown wire tag {tag!r}")
