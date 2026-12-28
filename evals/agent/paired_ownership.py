"""Authenticate a private image receipt against the parent's own expected image and inventory."""
from copy import deepcopy
import re

from agent import paired_image as image
from agent import paired_supervisor as wire
from agent.paired_parent import Binding


def _require(value):
    if not value:
        raise ValueError("unexpected exercise inventory or receipt")


def _same(a, b):
    # JSON normalizes the tuple-valued inventory without treating True or 1.0 as 1.
    return image._encoded(a) == image._encoded(b)


class Ownership:
    """Check journal history as well as what is actually present under both locks.

    The trusted image reader accounts separately for the named active trial at
    native launch. No baseline reference or unclassified resource may be hidden.
    """

    def __init__(self, run, before, pin, layers):
        _require(type(run) is Binding and len(before) == 2)
        engine, images = before
        _require(type(engine) is str and engine and type(images) is dict and images)
        _require(all(image._sha(key) for key in images))
        _require(type(pin) is dict and pin.keys() == {"id", "repo", "manifest"})
        _require(image._sha(pin["id"]) and image._sha(pin["manifest"]) and pin["id"] not in images)
        _require(type(pin["repo"]) is str and pin["repo"].endswith("@" + pin["manifest"]))
        _require(layers and all(image._sha(layer) for layer in layers))
        self.run = run
        self.pin = pin.copy()
        self.before = deepcopy(before)
        self.layers = tuple(layers)
        self._history = []
        self._graded = 0

    def _plan(self, record):
        tag = record.get("tag")
        _require(type(tag) is str and re.fullmatch(r"mt5653-[a-f0-9]{16}:probe", tag))
        engine, images = self.before
        _require(all(tag not in row[0] for row in images.values()))
        expected = ((tag,), (), "amd64", self.layers, ())
        plan = [self.before, self.pin | dict(tag=tag), expected]
        _require(len(image._encoded(plan)) <= image.PLAN_LIMIT)
        asset = image.digest(plan)
        _require(self.run.asset is None or self.run.asset == asset)
        fields = dict(asset=asset, overlap=self.run.overlap, id=self.pin["id"], tag=tag,
                      retirementVerified=False)
        _require(_same(record, fields | dict(state="planned", plan=plan)))
        return fields, (engine, images | {self.pin["id"]: expected})

    def _advance(self, journal, fields):
        state = "planned"
        trials, active = {}, None
        for row in journal[2:]:
            step = row.get("state")
            if state == "planned":
                _require(step == "started")
            elif state == "started":
                _require(step == "exited" and type(row.get("loaderExit")) is int)
                _require(wire._integer(row.get("outputBytes")))
                fields.update(loaderExit=row["loaderExit"], outputBytes=row["outputBytes"])
            elif state == "exited" and step == "verified":
                _require(fields["loaderExit"] == 0)
            elif state in ("verified", "trial_retired") and step == "trial_started":
                _require(self.run.clients and len(trials) < 4 and type(row.get("trials")) is dict)
                keys = set(row["trials"]) - trials.keys()
                _require(len(keys) == 1)
                active, = keys
                _require(wire._hex(active, 32))
                trials[active] = None
                fields["trials"] = trials
            elif state == "trial_started":
                _require(step == "trial_retired")
                trials[active] = True
                active = None
            else:
                _require(state in ("verified", "trial_retired", "exited") and step == "retirement_verified")
                fields["retirementVerified"] = True
            _require(_same(row, fields | dict(state=step)))
            state = step
        return state, {k: "removed" if v else "active" for k, v in trials.items()}

    def check(self, phase, journal, inventory, resources):
        _require(phase in wire.PHASES and type(resources) is dict and type(journal) is list)
        _require(len(journal) <= 14 and all(type(row) is dict for row in journal))
        history = [image.digest(row) for row in journal]
        _require(history[:len(self._history)] == self._history)
        run = self.run
        if phase == "preflight":
            _require(not journal and not resources and _same(inventory, self.before))
            return None
        first = dict(state="bound", task=run.task, run=run.run, owner=run.owner, pins=run.pins,
                     revision=dict(commit=run.commit, evalsTree=run.tree))
        _require(journal and _same(journal[0], first))
        if phase == "capacity":
            _require(len(journal) == 1 and not resources and _same(inventory, self.before))
            self._history = history
            return None
        _require(len(journal) >= 2)
        fields, after = self._plan(journal[1])
        state, trials = self._advance(journal, fields)
        _require(_same(resources, trials))
        _require(_same(inventory, self.before if phase in ("load", "handback") else after))
        if phase == "load":
            _require(state == "planned")
        elif phase == "post_load":
            _require(state == "exited" and fields["loaderExit"] == 0)
        elif phase == "cleanup":
            _require(state in ("exited", "verified", "trial_retired"))
        elif phase == "handback":
            _require(state in ("planned", "exited", "retirement_verified"))
        elif phase == "native":
            _require(run.clients and state == "trial_started" and len(trials) == self._graded + 1)
        elif phase == "grade":
            _require(run.clients and state == "trial_retired" and len(trials) == self._graded + 1)
            self._graded += 1
        else:
            _require(phase not in wire.CLIENT_PHASES or run.clients)
            _require(state in ("verified", "trial_retired") and len(trials) == self._graded)
        self._history = history
        return fields["asset"] if phase in wire.ASSET_PHASES else None
