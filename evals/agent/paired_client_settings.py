"""The reviewed settings of the container backend: paired_client/settings.json, and the check of a staging record.

`agentSeconds` is the time one client run gets: the frozen plan's, and the same for both arms. paired_client_limits.py
derives every other limit from it. `trusted` describes the one image that holds the harness and the clients. `cases`
holds, per case: the pins of the public archive, prompt and tree; the image ids; `pin_differences`, entries that git
stores differently from the checked-out archive; `image_files`, files the project's install left in the image's
/testbed, named one by one because an install can also leave copies of the removed code; `byproducts`, files the
project's own tests write; and `check`, a one-line change that makes a public test fail. A case without image ids
cannot run and `confirm` says what is still open.
"""
from dataclasses import dataclass
import json
from pathlib import Path
import re

from paired_client_boundary import require

FILE = Path(__file__).with_name("paired_client") / "settings.json"
CASE_FIELDS = {"id", "source_image", "project_image", "agent_image", "archive", "prompt", "tree", "package", "imports", "readme",
               "check", "pin_differences", "image_files", "byproducts", "confirm"}


@dataclass(frozen=True)
class Approved:
    key: str
    case: dict
    trusted: dict
    agent_seconds: int


def load(path=FILE):
    settings = json.loads(Path(path).read_text())
    require(set(settings) == {"agentSeconds", "trusted", "cases"} and set(settings["trusted"]) == {
        "image", "harness", "versions", "hooks", "protectedFiles"}, "malformed container settings")
    require(type(settings["agentSeconds"]) is int and settings["agentSeconds"] > 0, "agentSeconds must be a whole number of seconds")
    for key, case in settings["cases"].items():
        require(set(case) == CASE_FIELDS, f"malformed container settings for {key}")
        for name in ("project_image", "agent_image"):
            require(case[name] is None or re.fullmatch("sha256:[0-9a-f]{64}", case[name]),
                    f"{key}: {name} must be a content id")
        require(bool(case["agent_image"] and case["project_image"]) != bool(case["confirm"]),
                f"{key}: a case has images, or says what is still open")
    return settings


def digests(key, settings):
    """What a staging record of this case must name. Refuses a case that is not ready."""
    case, trusted = settings["cases"].get(key), settings["trusted"]
    require(case, f"no reviewed container settings for {key}")
    require(not case["confirm"], f"{key} cannot run in a container yet. Still open: " + "; ".join(case["confirm"]))
    return dict(workerImageDigest=case["agent_image"], trustedImageDigest=trusted["image"],
                protectedFilesDigest=trusted["protectedFiles"])


def for_plan(plan, key):
    """The digests to add to the case's record from the frozen `plan`, whose time limit must be the reviewed one."""
    settings = load()
    require(plan["agentSeconds"] == settings["agentSeconds"], "the reviewed agentSeconds is not the frozen plan's")
    return digests(key, settings)


def approved(record, settings=None):
    """The settings for one validated staging record. Refuses a case that is not ready, and a record that names
    another image or another protected file set than the reviewed ones."""
    settings = settings or load()
    key = record.get("task")
    for field, want in digests(key, settings).items():
        require(record.get(field) == want, f"{field} is not the reviewed one")
    return Approved(key, settings["cases"][key], settings["trusted"], settings["agentSeconds"])
