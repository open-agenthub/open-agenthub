"""scripts/check-image-findings.py against a stand-in `gh`: python3 tests/ImageFindingsCheck/test_check.py"""
import datetime
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

SCRIPTS = pathlib.Path(__file__).resolve().parents[2] / "scripts"
SHA = "a" * 40
TODAY = datetime.datetime.now(datetime.timezone.utc).date()
GH = """#!{python}
import json, pathlib, sys
answers = json.loads(pathlib.Path(__file__).with_name("answers.json").read_text())
path, _, page = sys.argv[2].split("repos/example/app/", 1)[1].partition("&per_page=100&page=")
if path not in answers:
    sys.exit("HTTP 404: " + path)
answer = answers[path]
if page:
    cut = lambda entries: entries[100 * (int(page) - 1):100 * int(page)]
    answer = cut(answer) if isinstance(answer, list) else {{k: cut(v) if isinstance(v, list) else v for k, v in answer.items()}}
print(json.dumps(answer))
"""


def day(days):
    return (TODAY + datetime.timedelta(days=days)).isoformat()


def build(image, platform="amd64"):
    return {"name": f"build ({platform}, ubuntu-latest, {image}, ., ./{image}/Docker...", "started_at": "2026-01-01T10:00:00Z"}


def merge(image):
    return {"name": f"merge ({image})", "started_at": "2026-01-01T10:05:00Z"}


def sarif(*found):
    return {"runs": [{"tool": {"driver": {"rules": [
        {"id": i, "properties": {"tags": ["security", tag], "security-severity": score}} for i, _, tag, score in found]}},
        "results": [{"ruleId": i, "message": {"text": f"Package: {package}\nInstalled Version: 1"},
                     "locations": [{"physicalLocation": {"artifactLocation": {"uri": f"lib/{package}/package.json"}}}]}
                    for i, package, _, _ in found]}]}


class Check(unittest.TestCase):
    def setUp(self):
        self.dir = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir)
        shutil.copy(SCRIPTS / "check-image-findings.py", self.dir)
        (self.dir / "gh").write_text(GH.format(python=sys.executable))
        (self.dir / "gh").chmod(0o755)
        self.accepted = [{"package": "tar", "path": "lib/tar/package.json", "images": ["app"], "advisories": ["CVE-1"],
                          "review": day(30), "reason": "no fix yet"}]
        self.run_ = {"id": 7, "head_branch": "v1.0.0", "created_at": "2026-01-01T10:00:00Z", "status": "completed", "conclusion": "success"}
        self.jobs = [build("app"), build("app", "arm64"), merge("app")]
        self.missing = 0
        self.scan = {"id": 1, "category": "trivy-app", "commit_sha": SHA, "created_at": "2026-01-01T10:06:00Z", "error": ""}
        self.scans = [self.scan]
        self.sarif = sarif(("CVE-1", "tar", "HIGH", "7.5"), ("CVE-9", "tar", "MEDIUM", "5.0"))

    def check(self, *more):
        (self.dir / "accepted-image-findings.json").write_text(json.dumps(self.accepted))
        (self.dir / "answers.json").write_text(json.dumps({
            "commits/v1.0.0": {"sha": SHA},
            "code-scanning/analyses?ref=refs/tags/v1.0.0&tool_name=Trivy": self.scans,
            f"actions/workflows/build-images.yml/runs?head_sha={SHA}&event=push": {"total_count": 1, "workflow_runs": [self.run_]},
            "actions/runs/7/jobs?filter=latest": {"total_count": len(self.jobs) + self.missing, "jobs": self.jobs},
            "code-scanning/analyses/1": self.sarif}))
        done = subprocess.run([sys.executable, self.dir / "check-image-findings.py", "v1.0.0", *more], capture_output=True, text=True,
                              env={**os.environ, "PATH": f"{self.dir}{os.pathsep}{os.environ['PATH']}", "REPO": "example/app"})
        return done.returncode, done.stdout + done.stderr

    def stops(self, text):
        code, output = self.check()
        self.assertEqual(code, 1, output)
        self.assertIn(text, output)
        self.assertIn("STOP", output)

    def test_accepted_findings_and_lower_ones_let_the_release_through(self):
        code, output = self.check()
        self.assertEqual(code, 0, output)
        self.assertIn("1 high or critical findings, 1 of them on the list", output)

    def test_a_new_finding_stops(self):
        self.sarif = sarif(("CVE-1", "tar", "HIGH", "7.5"), ("CVE-2", "tar", "CRITICAL", "9.8"))
        self.stops("new: CVE-2 in tar, image app")

    def test_a_score_of_seven_counts_whatever_the_word_says(self):
        self.sarif = sarif(("CVE-3", "tar", "MEDIUM", "7.0"))
        self.stops("new: CVE-3")

    def test_an_accepted_advisory_in_another_package_or_image_is_new(self):
        self.sarif = sarif(("CVE-1", "other", "HIGH", "7.5"))
        self.stops("new: CVE-1 in other")
        self.sarif = sarif(("CVE-1", "tar", "HIGH", "7.5"))
        self.accepted[0]["images"] = ["another"]
        self.stops("new: CVE-1 in tar, image app")

    def test_the_date_counts_from_the_day_after(self):
        self.accepted[0]["review"] = day(0)
        self.assertEqual(self.check()[0], 0)
        self.accepted[0]["review"] = day(-1)
        self.stops("look again")

    def test_an_entry_needs_a_reason_and_a_near_date(self):
        self.accepted[0]["review"] = day(200)
        self.stops("longer than three months")
        self.accepted[0].update(review=day(30), reason=" ")
        self.stops("without a reason")

    def test_a_scan_that_is_missing_failed_foreign_or_old_stops(self):
        self.scans = []
        self.stops("no scan of app")
        self.scans = [{**self.scan, "commit_sha": "b" * 40}]
        self.stops("no scan of app")
        self.scans = [{**self.scan, "error": "Unknown Error"}]
        self.stops("not processed")
        self.scans = [{**self.scan, "created_at": "2026-01-01T10:04:00Z"}]
        self.stops("older than the image")

    def test_an_image_without_a_scan_stops(self):
        self.jobs += [build("new-image"), merge("new-image")]
        self.stops("no scan of new-image")

    def test_an_image_on_a_later_page_counts(self):
        self.jobs += [{"name": f"other {i}", "started_at": "2026-01-01T10:00:00Z"} for i in range(100)] + [build("late"), merge("late")]
        self.stops("no scan of late")

    def test_a_scan_on_a_later_page_counts(self):
        self.scans = [{**self.scan, "id": 2, "created_at": "2026-01-01T09:00:00Z"}] * 100 + [self.scan]
        self.assertEqual(self.check()[0], 0)

    def test_a_list_shorter_than_its_total_stops(self):
        self.missing = 1
        self.stops("read 3 of 4 jobs")

    def test_an_image_built_but_not_published_stops(self):
        self.jobs.append(build("forgotten"))
        self.stops("built and published images differ: forgotten")
        self.jobs[-1] = {"name": "build (forgotten)", "started_at": "2026-01-01T10:00:00Z"}
        self.stops("no image in the name")

    def test_every_run_of_a_scan_counts(self):
        self.sarif["runs"] += sarif(("CVE-2", "tar", "CRITICAL", "9.8"))["runs"]
        self.stops("new: CVE-2 in tar")
        self.sarif["runs"] = []
        self.stops("holds no run")

    def test_a_build_that_is_missing_or_not_done_stops(self):
        self.run_["conclusion"] = "failure"
        self.stops("the image build of v1.0.0 is failure")
        self.run_.update(status="in_progress", conclusion=None)
        self.stops("in_progress")
        self.run_["head_branch"] = "main"
        self.stops("no image build for v1.0.0")

    def test_an_unreadable_answer_stops(self):
        self.scan["id"] = 404
        self.stops("could not check")
        self.scan["id"] = 1
        self.sarif = {"runs": [{}]}
        self.stops("could not check")

    def test_going_on_anyway_needs_a_reason_and_prints_it(self):
        self.scans = []
        code, output = self.check("--continue-anyway", "urgent fix for sign-in")
        self.assertEqual(code, 0, output)
        self.assertIn("no scan of app", output)
        self.assertIn("urgent fix for sign-in", output)
        self.assertEqual(self.check("--continue-anyway", " ")[0], 2)

    def test_entries_that_no_longer_occur_are_named(self):
        self.sarif = sarif()
        code, output = self.check()
        self.assertEqual(code, 0, output)
        self.assertIn("1 entries of the list no longer occur", output)

    def test_the_list_in_the_repository_is_complete(self):
        for entry in json.loads((SCRIPTS / "accepted-image-findings.json").read_text(encoding="utf-8")):
            self.assertTrue(entry["reason"].strip() and entry["advisories"] and entry["images"] and entry["package"] and entry["path"])
            datetime.date.fromisoformat(entry["review"])


if __name__ == "__main__":
    unittest.main()
