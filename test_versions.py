import unittest
from copy import deepcopy

from versions import advance, prune


def digest(char):
    return char * 64


def record(source, content, triggers=(), **definitions):
    return {"source": source, "digest": digest(content),
            "definitions": {n: [v] for n, v in definitions.items()},
            "triggers": list(triggers)}


def release(char, key, content, **definitions):
    return record(f"releases/{digest(char)}/{key}", content, **definitions)


def stock():
    return {"parent.ts": record("parent.ts", "a", ["parent@1"], parent=1),
            "child.ts": record("child.ts", "b", child=1)}


def generation(char, content, version):
    return {"parent.ts": release(char, "parent.ts", content, parent=version),
            "child.ts": release(char, "child.ts", content, child=version)}


class AdvanceTest(unittest.TestCase):
    def test_initial(self):
        current, retained = advance({}, stock(), [])
        self.assertEqual((current, retained), (stock(), []))
        self.assertEqual(advance({}, {}, []), ({}, []))

    def test_multiple_generations_keep_everything(self):
        first, retained = advance({}, stock(), [])
        second, retained = advance(first, generation("1", "c", 2), retained)
        third, retained = advance(second, generation("2", "d", 3), retained)
        self.assertEqual(third, generation("2", "d", 3))
        self.assertEqual(retained, [*stock().values(), *generation("1", "c", 2).values()])

    def test_unchanged_file_reuses_current_record(self):
        candidate = {"parent.ts": release("1", "parent.ts", "a", parent=1),
                     "child.ts": release("1", "child.ts", "c", child=2),
                     "extra.ts": release("1", "extra.ts", "d", extra=1)}
        candidate["parent.ts"]["triggers"] = ["parent@1"]
        current, retained = advance(stock(), candidate, [])
        self.assertEqual(current["parent.ts"], stock()["parent.ts"])
        self.assertEqual(current["child.ts"], candidate["child.ts"])
        self.assertIn("extra.ts", current)
        self.assertEqual(retained, [stock()["child.ts"]])

    def test_changes_need_higher_version(self):
        changes = {
            "unbumped source": release("1", "child.ts", "c", child=1),
            "unbumped triggers": record(f"releases/{digest('1')}/child.ts", "b", ["child@1"], child=1),
            "unbumped flags": release("1", "child.ts", "b", child=1) | {"flags": ["x"]},
        }
        for label, changed in changes.items():
            with self.subTest(label), self.assertRaises(ValueError):
                advance(stock(), stock() | {"child.ts": changed}, [])

    def test_downgrade(self):
        first = generation("1", "c", 3)
        current, retained = advance(first, generation("2", "d", 5), [])
        for version in (2, 3, 4, 5):
            with self.subTest(version), self.assertRaises(ValueError):
                advance(current, generation("3", "e", version), retained)

    def test_mixed_file_requires_every_name_to_bump(self):
        current = {"pair.ts": record("pair.ts", "a", one=1, two=1)}
        for one, two in ((2, 1), (1, 2)):
            with self.assertRaises(ValueError):
                advance(current, {"pair.ts": release("1", "pair.ts", "b", one=one, two=two)}, [])
        advance(current, {"pair.ts": release("1", "pair.ts", "b", one=2, two=2, new=1)}, [])

    def test_name_may_move_files_with_bump(self):
        moved = {"parent.ts": stock()["parent.ts"],
                 "other.ts": release("1", "other.ts", "b", child=2)}
        current, retained = advance(stock(), moved, [])
        self.assertEqual(current, moved)
        self.assertEqual(retained, [stock()["child.ts"]])

    def test_removal_and_rename(self):
        for candidate in ({"parent.ts": stock()["parent.ts"]},
                          stock() | {"child.ts": release("1", "child.ts", "c", renamed=2)}):
            with self.assertRaises(ValueError):
                advance(stock(), candidate, [])

    def test_a_listed_workflow_is_dropped_with_all_its_versions(self):
        stays = {"parent.ts": stock()["parent.ts"]}
        current = stays | {"child.ts": release("1", "child.ts", "d", child=2)}
        old = [stock()["child.ts"]]
        self.assertEqual(advance(current, stays, old, {"child", "never-installed"}), (stays, []))
        with self.assertRaisesRegex(ValueError, "not on the list.*parent"):
            advance(current, {}, old, {"child"})
        with self.assertRaisesRegex(ValueError, "still on the list.*child"):
            advance(current, current, old, {"child"})

    def test_a_dropped_workflow_comes_back_only_with_a_higher_number(self):
        installed = {"parent.ts": stock()["parent.ts"]}
        for number in (1, 4):
            back = installed | {"child.ts": release("1", "child.ts", "c", child=number)}
            with self.subTest(number=number), self.assertRaisesRegex(ValueError, "above 4"):
                advance(installed, back, [], past={"child": 4})
        back = installed | {"child.ts": release("1", "child.ts", "c", child=5)}
        self.assertEqual(advance(installed, back, [], past={"child": 4}), (back, []))

    def test_a_workflow_that_shares_its_file_or_is_pinned_cannot_be_dropped_alone(self):
        pair = {"pair.ts": release("1", "pair.ts", "a", one=1, two=1)}
        with self.assertRaisesRegex(ValueError, "workflows that stay.*two"):
            advance(pair, {"pair.ts": release("2", "pair.ts", "b", two=2)}, [], {"one"})
        pinned = {**stock(), "parent.ts": {**stock()["parent.ts"], "requires": ["child@1"]}}
        with self.assertRaisesRegex(ValueError, "unavailable pinned"):
            advance(pinned, {"parent.ts": pinned["parent.ts"]}, [], {"child"})

    def test_source_reuse(self):
        with self.assertRaises(ValueError):  # overwrite of a live flat file
            advance(stock(), stock() | {"child.ts": record("child.ts", "c", child=2)}, [])
        current, retained = advance(stock(), generation("1", "c", 2), [])
        with self.assertRaises(ValueError):  # overwrite of a current release file
            advance(current, generation("1", "d", 3), retained)
        third, retained = advance(current, generation("2", "d", 3), retained)
        with self.assertRaises(ValueError):  # overwrite of a retained release file
            advance(third, generation("1", "e", 4), retained)

    def test_invalid_identities(self):
        good = release("1", "child.ts", "c", child=2)
        bad = [
            good | {"source": source} for source in (
                "/child.ts", "../child.ts", "releases/../child.ts", "releases/abc/child.ts",
                f"releases/{digest('A')}/child.ts", f"releases/{digest('1')}/x/child.ts",
                f"releases/{digest('1')}/other.ts", "child.js", "child.ts\n", 1)
        ] + [
            good | {"digest": value} for value in ("c" * 63, "C" * 64, None)
        ] + [
            good | {"definitions": value} for value in (
                {}, {"child": []}, {"child": [2, 3]}, {"child": [0]}, {"child": [True]},
                {"child": ["2"]}, {"child": [2.0]}, {"child@x": [2]}, {"": [2]},
                {"child": [2], "parent": [9]})
        ] + [
            good | {"triggers": value} for value in (
                ["child@1"], ["child@2", "child@2"], "child@2", [2])
        ] + [{"source": good["source"]}, None]
        for value in bad:
            with self.subTest(value=value), self.assertRaises(ValueError):
                advance(stock(), stock() | {"child.ts": value}, [])

    def test_invalid_containers_and_state(self):
        old = release("1", "child.ts", "c", child=1)
        for args in (
            ({}, {"../a.ts": record("a.ts", "a", a=1)}, []),
            ({}, {"a.ts": record("a.ts", "a", a=1), "A.ts": record("A.ts", "b", b=1)}, []),
            ([], {}, []),
            ({}, {}, {}),
            (stock(), stock(), [old]),  # duplicate registration
            (stock(), stock(), [record("child.ts", "b", child=7)]),  # duplicate source
            (stock(), stock(), [release("1", "gone.ts", "c", gone=1)]),  # orphan
        ):
            with self.subTest(args=args), self.assertRaises(ValueError):
                advance(*args)

    def test_no_mutation_or_aliasing(self):
        current = stock()
        retained = [release("9", "child.ts", "d", child=7)]
        candidate = generation("1", "c", 8)
        before = deepcopy((current, candidate, retained))
        new, old = advance(current, candidate, retained)
        for item in [*new.values(), *old]:
            item["triggers"].append("changed")
            item["definitions"].clear()
        self.assertEqual((current, candidate, retained), before)


class PruneTest(unittest.TestCase):
    def test_parent_needs_a_child_from_an_earlier_release(self):
        helpers = release("1", "task.ts", "1", task=1)
        child = release("2", "child.ts", "2", child=1)
        child["requires"] = ["task@1"]
        parent = release("3", "parent.ts", "3", parent=1)
        parent["requires"] = ["child@1"]
        current = {"task.ts": release("4", "task.ts", "4", task=2),
                   "parent.ts": release("4", "parent.ts", "4", parent=2),
                   "child.ts": release("4", "child.ts", "4", child=2)}
        old = [parent, helpers, child]
        self.assertEqual(prune(current, old, {"parent@1"}), (old, []))
        self.assertEqual(prune(current, old, set()), ([], old))
        with self.assertRaisesRegex(ValueError, "unavailable pinned"):
            prune(current, [parent, child], {"parent@1"})

    def setUp(self):
        self.current, self.retained = stock(), []
        for char, content, version in (("1", "c", 2), ("2", "d", 3), ("3", "e", 4)):
            self.current, self.retained = advance(
                self.current, generation(char, content, version), self.retained)

    def sources(self, records):
        return {r["source"] for r in records}

    def cohort(self, char):
        return {r["source"] for r in generation(char, "0", 1).values()}

    def test_old_parent_keeps_its_cohort_for_child(self):
        kept, removed = prune(self.current, self.retained, {"parent@2"})
        self.assertEqual(self.sources(kept), self.cohort("1"))
        self.assertEqual(self.sources(removed), {"parent.ts", "child.ts"} | self.cohort("2"))

    def test_original_flat_cohort(self):
        kept, _ = prune(self.current, self.retained, {"child@1"})
        self.assertEqual(self.sources(kept), {"parent.ts", "child.ts"})

    def test_nothing_needed_then_everything_needed(self):
        self.assertEqual(prune(self.current, self.retained, set()), ([], self.retained))
        needed = {"parent@1", "parent@2", "child@3", "child@4"}
        self.assertEqual(prune(self.current, self.retained, needed), (self.retained, []))

    def test_cohort_shared_with_current_is_not_pruned(self):
        current, retained = advance({}, generation("1", "a", 1), [])
        candidate = {"parent.ts": release("2", "parent.ts", "a", parent=1),
                     "child.ts": release("2", "child.ts", "b", child=2)}
        current, retained = advance(current, candidate, retained)
        self.assertEqual(current["parent.ts"]["source"], f"releases/{digest('1')}/parent.ts")
        self.assertEqual(prune(current, retained, set()), (retained, []))

    def test_unknown_or_malformed_needed(self):
        for needed in ({"parent@9"}, {"other@1"}, {"parent"}, {"parent@02"}, {1}, ["parent@1"]):
            with self.subTest(needed=needed), self.assertRaises(ValueError):
                prune(self.current, self.retained, needed)

    def test_no_mutation_or_aliasing(self):
        needed = {"parent@2"}
        before = deepcopy((self.current, self.retained, needed))
        for part in prune(self.current, self.retained, needed):
            for item in part:
                item["definitions"].clear()
        self.assertEqual((self.current, self.retained, needed), before)


if __name__ == "__main__":
    unittest.main()
