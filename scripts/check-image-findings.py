#!/usr/bin/env python3
"""Stops a release whose images carry a high or critical finding nobody has looked at.

    scripts/check-image-findings.py v1.40.0
    scripts/check-image-findings.py v1.40.0 --continue-anyway "why this release cannot wait"

Reads the Trivy results the image build uploaded for exactly this tag (or branch) through `gh`, and
compares them with accepted-image-findings.json. Exit code 0: release, 1: do not.
Decision and alternatives: docs/image-os-packages.md.
"""
import argparse
import datetime
import json
import os
import pathlib
import re
import subprocess
import sys

REPO = os.environ.get("REPO", "open-agenthub/open-agenthub")
ACCEPTED = pathlib.Path(__file__).with_name("accepted-image-findings.json")
WORKFLOW = "build-images.yml"
# "Look again" in three months at the latest: a date far away would turn the list into a dismissal.
LONGEST = datetime.timedelta(days=92)


class CannotTell(Exception):
    pass


def gh(path, *headers):
    args = ["gh", "api", f"repos/{REPO}/{path}"]
    for header in headers:
        args += ["-H", header]
    done = subprocess.run(args, capture_output=True, text=True)
    if done.returncode:
        raise CannotTell(f"gh api {path}: {done.stderr.strip()[:300]}")
    return json.loads(done.stdout)


def every(path, key=None):
    """All pages of a list. What a page left out would otherwise count as not there."""
    entries, page = [], 1
    while True:
        answer = gh(f"{path}&per_page=100&page={page}")
        batch = answer[key] if key else answer
        entries += batch
        if len(batch) < 100:
            break
        page += 1
    if key and answer["total_count"] != len(entries):
        raise CannotTell(f"gh api {path}: read {len(entries)} of {answer['total_count']} {key}")
    return entries


def time(text):
    return datetime.datetime.fromisoformat(text.replace("Z", "+00:00"))


def published_images(ref, sha):
    """The images the newest build of this ref published, each with the start of the job that did."""
    runs = [r for r in every(f"actions/workflows/{WORKFLOW}/runs?head_sha={sha}&event=push", "workflow_runs")
            if r["head_branch"] == ref]
    if not runs:
        raise CannotTell(f"no image build for {ref} at {sha[:8]}")
    run = max(runs, key=lambda r: r["created_at"])
    if run["status"] != "completed" or run["conclusion"] != "success":
        raise CannotTell(f"the image build of {ref} is {run['conclusion'] or run['status']}")
    images, built = {}, set()
    for job in every(f"actions/runs/{run['id']}/jobs?filter=latest", "jobs"):
        if match := re.fullmatch(r"merge \((.+)\)", job["name"]):
            images[match[1]] = time(job["started_at"])
        elif job["name"].startswith("build ("):
            # build (platform, runner, image, context, Dockerfile); GitHub cuts long names at the end.
            match = re.match(r"build \([^,]+, [^,]+, ([^,]+), ", job["name"])
            if not match:
                raise CannotTell(f"no image in the name of the job {job['name']}")
            built.add(match[1])
    # From the build and not from a list here: a new image would otherwise go unscanned unnoticed.
    if not images:
        raise CannotTell(f"the image build of {ref} published nothing")
    if built != set(images):
        raise CannotTell(f"built and published images differ: {', '.join(sorted(built ^ set(images)))}")
    return images


def findings(image, scan):
    runs = gh(f"code-scanning/analyses/{scan['id']}", "Accept: application/sarif+json")["runs"]
    if not runs:
        raise CannotTell(f"the scan of {image} holds no run")
    for run in runs:
        rules = {rule["id"]: rule for rule in run["tool"]["driver"].get("rules", [])}
        for result in run.get("results", []):
            properties = rules[result["ruleId"]]["properties"]
            # Trivy's own word and the score GitHub goes by can differ: either one counts.
            if not {"HIGH", "CRITICAL"} & set(properties.get("tags", [])) and float(properties.get("security-severity", 0)) < 7:
                continue
            package = re.search(r"^Package: (.+)$", result["message"]["text"], re.M)
            path = result["locations"][0]["physicalLocation"]["artifactLocation"]["uri"]
            yield result["ruleId"], package[1].strip() if package else "?", image, path


def read_accepted(today):
    accepted, problems = {}, []
    for entry in json.loads(ACCEPTED.read_text(encoding="utf-8")):
        name = f"{entry['package']} ({entry['path']})"
        if not entry["reason"].strip():
            problems.append(f"accepted without a reason: {name}")
        review = datetime.date.fromisoformat(entry["review"])
        if review > today + LONGEST:
            problems.append(f"accepted for longer than three months: {name}, until {review}")
        for advisory in entry["advisories"]:
            for image in entry["images"]:
                accepted[advisory, entry["package"], image, entry["path"]] = review
    return accepted, problems


def check(ref, today):
    accepted, problems = read_accepted(today)
    sha = gh(f"commits/{ref}")["sha"]
    kind = "tags" if re.match(r"v\d", ref) else "heads"
    scans = every(f"code-scanning/analyses?ref=refs/{kind}/{ref}&tool_name=Trivy")
    seen = set()
    for image, published in sorted(published_images(ref, sha).items()):
        mine = [s for s in scans if s["category"] == f"trivy-{image}" and s["commit_sha"] == sha]
        scan = max(mine, key=lambda s: s["created_at"], default=None)
        if scan is None:
            problems.append(f"no scan of {image} at {sha[:8]}")
        elif scan["error"]:
            problems.append(f"the scan of {image} was not processed: {scan['error']}")
        elif time(scan["created_at"]) < published:
            problems.append(f"the scan of {image} is older than the image")
        else:
            seen.update(findings(image, scan))
    for finding in sorted(seen):
        text = "{} in {}, image {} ({})".format(*finding)
        if finding not in accepted:
            problems.append(f"new: {text}")
        elif accepted[finding] < today:
            problems.append(f"look again, accepted until {accepted[finding]}: {text}")
    gone = sorted(set(accepted) - seen)
    print(f"{ref} at {sha[:8]}: {len(seen)} high or critical findings, {len(seen & set(accepted))} of them on the list")
    if gone and not problems:
        print(f"{len(gone)} entries of the list no longer occur and can go:")
        for finding in gone:
            print("  {} in {}, image {} ({})".format(*finding))
    return problems


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("ref", help="the release tag, or a branch to look ahead")
    parser.add_argument("--continue-anyway", metavar="REASON", help="release in spite of what is found; the reason is printed")
    options = parser.parse_args()
    if options.continue_anyway is not None and not options.continue_anyway.strip():
        parser.error("--continue-anyway needs a reason")
    try:
        problems = check(options.ref, datetime.datetime.now(datetime.timezone.utc).date())
    except (CannotTell, OSError, KeyError, ValueError) as error:
        # Not knowing is a reason to stop as well.
        problems = [f"could not check: {type(error).__name__}: {error}"]
    for problem in problems:
        print(f"  {problem}")
    if not problems:
        print("OK")
        return 0
    if options.continue_anyway:
        print(f"CONTINUING ANYWAY with {len(problems)} open: {options.continue_anyway.strip()}")
        return 0
    print(f"STOP: {len(problems)} open. Fix them, or accept them in scripts/{ACCEPTED.name} with a reason and a date.")
    return 1


if __name__ == "__main__":
    sys.exit(main())
