"""Pure version planning for immutable workflow releases. No I/O.

A record is {'source', 'digest', 'definitions': {name: [version]}, 'triggers'}.
'source' is '<basename>.ts' or 'releases/<64hex>/<basename>.ts'. Extra keys are
kept and count as part of the record's identity. All functions raise ValueError
on invalid input, never mutate arguments and return independent copies.
"""

import re
from copy import deepcopy

_HEX = re.compile(r"[0-9a-f]{64}")
_FILE = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]*\.ts")
_SOURCE = re.compile(rf"(?:releases/[0-9a-f]{{64}}/)?{_FILE.pattern}")
_NAME = re.compile(r"[^@\s\x00-\x1f\x7f-\x9f]+")


def _matches(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def _registrations(record):
    return {f"{name}@{v[0]}" for name, v in record["definitions"].items()}


def _check_record(record):
    if not isinstance(record, dict) or not {"source", "digest", "definitions", "triggers"} <= record.keys():
        raise ValueError("record must have source, digest, definitions and triggers")
    if not _matches(_SOURCE, record["source"]):
        raise ValueError(f"unsafe source path: {record['source']!r}")
    if not _matches(_HEX, record["digest"]):
        raise ValueError(f"invalid digest for {record['source']}")
    definitions = record["definitions"]
    if not isinstance(definitions, dict) or not definitions:
        raise ValueError(f"no definitions in {record['source']}")
    for name, versions in definitions.items():
        if not _matches(_NAME, name):
            raise ValueError(f"invalid workflow name: {name!r}")
        if not (isinstance(versions, list) and len(versions) == 1
                and type(versions[0]) is int and versions[0] > 0):
            raise ValueError(f"{name!r} needs exactly one positive integer version")
    triggers = record["triggers"]
    if not (isinstance(triggers, list) and all(isinstance(t, str) for t in triggers)
            and len(set(triggers)) == len(triggers) and set(triggers) <= _registrations(record)):
        raise ValueError(f"triggers must be unique registrations of {record['source']}")


def _check_entries(entries):
    """Validate a release: keyed by basename, one definition per name."""
    if not isinstance(entries, dict):
        raise ValueError("entries must be a dict")
    names, files = set(), set()
    for key, record in entries.items():
        if not _matches(_FILE, key) or key.casefold() in files:
            raise ValueError(f"invalid or colliding basename: {key!r}")
        files.add(key.casefold())
        _check_record(record)
        if record["source"].rsplit("/", 1)[-1] != key:
            raise ValueError(f"source of {key!r} must have the same basename")
        if duplicate := names & record["definitions"].keys():
            raise ValueError(f"names defined twice: {sorted(duplicate)}")
        names |= record["definitions"].keys()


def _check_state(current, retained):
    """Validate current plus retained; return (registrations, casefolded sources)."""
    _check_entries(current)
    if not isinstance(retained, list):
        raise ValueError("retained must be a list")
    for record in retained:
        _check_record(record)
    registrations, sources = set(), set()
    for record in [*current.values(), *retained]:
        # Case-folded: the live filesystem may be case-insensitive.
        source = record["source"].casefold()
        if source in sources:
            raise ValueError(f"duplicate source: {record['source']}")
        if duplicate := registrations & _registrations(record):
            raise ValueError(f"duplicate registrations: {sorted(duplicate)}")
        sources.add(source)
        registrations |= _registrations(record)
    for record in [*current.values(), *retained]:
        needs = record.get("requires", [])
        if not isinstance(needs, list) or not all(isinstance(s, str) and s in registrations for s in needs):
            raise ValueError(f"unavailable pinned workflow in {record['source']}")
    return registrations, sources


def _identity(record):
    return {k: sorted(v) if k == "triggers" else v for k, v in record.items() if k != "source"}


def highest(records) -> dict[str, int]:
    """The highest known version of each workflow name."""
    known = {}
    for record in records:
        for name, (version,) in record["definitions"].items():
            known[name] = max(version, known.get(name, 0))
    return known


def advance(current: dict, candidate: dict, retained: list[dict], retired=frozenset(),
            past: dict[str, int] | None = None) -> tuple[dict, list[dict]]:
    """Plan activation of candidate, returning (new_current, new_retained).

    A file unchanged apart from its source keeps its current record. Any other
    file needs a fresh source and, for each existing name, a version above all
    known ones. Superseded current records are appended to retained.

    Only names in retired may be missing. Every version of a missing name is
    dropped, because T3 would go on offering the newest one it has. past holds
    the last numbers of names dropped earlier, which must not be used again.
    """
    _, sources = _check_state(current, retained)
    _check_entries(candidate)
    installed = highest([*current.values(), *retained])
    known = {name: max(installed.get(name, 0), (past or {}).get(name, 0)) for name in installed.keys() | (past or {}).keys()}
    present = {n for r in current.values() for n in r["definitions"]}
    offered = {n for r in candidate.values() for n in r["definitions"]}
    if back := offered & set(retired):
        raise ValueError(f"still on the list of retired workflows: {sorted(back)}")
    missing = installed.keys() - offered
    if unlisted := missing - set(retired):
        raise ValueError(f"missing and not on the list of retired workflows: {sorted(unlisted)}")
    if orphans := installed.keys() - present:
        raise ValueError(f"retained names missing from current: {sorted(orphans)}")
    for record in [*current.values(), *retained]:
        names = record["definitions"].keys()
        if names & missing and names - missing:
            raise ValueError(f"{record['source']} also has workflows that stay: {sorted(names - missing)}")

    planned, reused = {}, set()
    for key, record in candidate.items():
        old = current.get(key)
        if old is not None and _identity(old) == _identity(record):
            planned[key] = old
            reused.add(key)
            continue
        if record["source"].casefold() in sources:
            raise ValueError(f"source path already in use: {record['source']}")
        for name, (version,) in record["definitions"].items():
            if version <= known.get(name, 0):
                raise ValueError(f"{name!r} changed and needs a version above {known[name]}")
        planned[key] = record

    superseded = [record for key, record in current.items() if key not in reused]
    kept = [record for record in [*retained, *superseded] if not record["definitions"].keys() & missing]
    _check_state(planned, kept)
    return deepcopy(planned), deepcopy(kept)


def _cohort(record):
    return record["source"].rpartition("/")[0]


def prune(current: dict, retained: list[dict], needed: set[str]) -> tuple[list[dict], list[dict]]:
    """Split retained into (kept, removed), given 'name@version' still in use.

    Whole cohorts (source parent directory) are kept if they hold a current
    record or a needed registration, since a live parent may pin a sibling.
    """
    registrations, _ = _check_state(current, retained)
    if not isinstance(needed, (set, frozenset)):
        raise ValueError("needed must be a set")
    if unknown := needed - registrations:
        raise ValueError(f"unknown required registrations: {sorted(map(repr, unknown))}")
    live = {_cohort(r) for r in current.values()}
    live |= {_cohort(r) for r in retained if _registrations(r) & needed}
    # A parent and its pinned child can have been last changed in different
    # releases. Follow these links even if the child has no open runs yet.
    records = [*current.values(), *retained]
    owners = {key: _cohort(record) for record in records for key in _registrations(record)}
    while True:
        pins = {owners[pin] for r in records if _cohort(r) in live for pin in r.get("requires", [])}
        if pins <= live:
            break
        live |= pins
    kept = [r for r in retained if _cohort(r) in live]
    removed = [r for r in retained if _cohort(r) not in live]
    return deepcopy(kept), deepcopy(removed)
